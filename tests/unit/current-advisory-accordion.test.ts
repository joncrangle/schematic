import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import contract from "../fixtures/current-advisory-accordion/contract.json";

const { now, source, timeZone, maxAgeMinutes, routeNames } = contract;
const decode = (html: string) =>
  decodeCurrentAdvisoryAccordion(html, source, now, timeZone, maxAgeMinutes, routeNames);

describe("current advisory accordion", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

const snapshot = (name: string) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "web", parser: "current-advisory-accordion", url: source, maxAgeMinutes }],
      fetch: (async () =>
        new Response(contract.cases.find((entry) => entry.name === name)!.html)) as typeof fetch,
      now: () => now,
      timeZone,
    }),
  );

it.each([
  { name: "reads dated and undated current notices and skips the archive", freshness: "live" },
  { name: "marks a board with only aged notices partial", freshness: "stale" },
])("reports $freshness when the source $name", async ({ name, freshness }) => {
  await expect(snapshot(name)).resolves.toMatchObject({ freshness });
});

const page = (...lines: string[]) =>
  `<html><body><div class="accordion"><h2 class="widget-title">Advisories</h2><div class="card"><div class="card-header"><button> </button></div><div class="card-body">${lines.join("")}</div></div></div></body></html>`;
const closures = (...lines: string[]) => decode(page(...lines));
const rules = [
  { match: { textIncludes: ["closed"] }, result: { kind: "suspension", severity: "severe" } },
] as const;
const interpret = (feed: ReturnType<typeof decode>) =>
  interpretSnapshot(feed, { agencyId: "sample", rules, now }).alerts;

it("widens a closure naming a road to the network and keeps it severe", () => {
  const feed = decodeCurrentAdvisoryAccordion(
    page("<h3>Stops on Route 7 are closed</h3>"),
    source,
    now,
    timeZone,
    maxAgeMinutes,
    { "4": ["4"] },
  );
  expect(interpret(feed)).toMatchObject([{ scope: "network", severity: "severe" }]);
});

it.each([
  { age: "past", date: "Jan. 10, 2020", severity: "degraded" },
  { age: "within", date: "Nov. 25, 2026", severity: "severe" },
])("rates a closure $age the age limit $severity", ({ date, severity }) => {
  expect(interpret(closures("<h3>Pier stop closed</h3>", `<p>${date}</p>`))).toMatchObject([
    { severity },
  ]);
});

it("keeps full severity when a current copy matches an aged notice", () => {
  const feed = closures("<h3>Pier stop closed</h3>", "<p>Jan. 10, 2020</p>");
  const current = { ...feed.alerts[0]!, agedNotice: undefined };
  expect(interpret({ ...feed, alerts: [...feed.alerts, current] })).toMatchObject([
    { severity: "severe" },
  ]);
});

it("caps an aged notice relayed as JSON", async () => {
  const feed = await Effect.runPromise(
    decodeGenericJsonAlertFeed(
      [{ id: "pier", title: "Pier stop closed", effect: "UNKNOWN_EFFECT", agedNotice: true }],
      now,
    ),
  );
  expect(interpret(feed)).toMatchObject([{ severity: "degraded" }]);
});
