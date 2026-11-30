import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import contract from "../fixtures/current-advisory-accordion/contract.json";
import { makeTestProvider } from "../helpers/agency-fixtures";

const { now, source, notice: shared } = contract;
const decode = (html: string) => decodeCurrentAdvisoryAccordion(html, source, now);

describe("current advisory accordion", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial, alerts: feed.alerts }).toEqual({
      partial: true,
      alerts: entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: shared.category },
        updatedAt: now,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

it("never reports the board as a live read", async () => {
  await expect(
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [{ type: "web", parser: "current-advisory-accordion", url: source }],
        fetch: (async () => new Response(contract.cases[0]!.html)) as typeof fetch,
        now: () => now,
        timeZone: "UTC",
      }),
    ),
  ).resolves.toMatchObject({ freshness: "stale" });
});

const rated = makeTestProvider({
  alertInterpretation: {
    lineIds: ["5"],
    rules: [
      {
        match: { sourceField: "category", sourceValue: shared.category },
        result: { kind: "suspension", severity: "severe" },
      },
    ],
  },
}).manifest;

it.each([
  "Route 5 stop temporarily relocated",
  "Jan. 10, 2020 detour has ended",
  "Effective May 3, 2031: Pier Street notice",
])("rates a notice severe, systemwide and active under a category rule: %s", (title) => {
  const html = `<html><body><div class="accordion"><h2 class="widget-title">Sample Advisories</h2><div class="card"><div class="card-header"><button> </button></div><div class="card-body"><h3>${title}</h3></div></div></div></body></html>`;
  const snapshot = interpretSnapshot(decode(html), { agencyId: "sample", manifest: rated, now });

  expect(snapshot.alerts).toMatchObject([
    { scope: "network", severity: "severe", lifecycle: "active" },
  ]);
});
