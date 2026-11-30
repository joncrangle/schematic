import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import contract from "../fixtures/current-advisory-accordion/contract.json";

const { now, source, timeZone, maxAgeMinutes } = contract;
const decode = (html: string) =>
  decodeCurrentAdvisoryAccordion(html, source, now, timeZone, maxAgeMinutes);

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
