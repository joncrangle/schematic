import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import contract from "../fixtures/current-advisory-accordion/contract.json";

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
