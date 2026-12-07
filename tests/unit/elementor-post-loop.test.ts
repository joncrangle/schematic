import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeElementorPostLoop } from "~/infrastructure/realtime/elementorPostLoopParser";
import contract from "../fixtures/elementor-post-loop/contract.json";

const now = Date.parse(contract.now);
const optional = <T>(entry: object, key: string, fallback: T): T =>
  key in entry ? ((entry as Record<string, unknown>)[key] as T) : fallback;

describe("decodeElementorPostLoop", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decodeElementorPostLoop(
      entry.html,
      contract.source,
      now,
      optional<number | undefined>(entry, "maxAgeMinutes", undefined),
    );
    expect(
      feed.alerts.map(({ id, title, description, routeIds, startsAt }) => ({
        id,
        title,
        description,
        routeIds,
        startsAt,
      })),
    ).toEqual(entry.notices);
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() =>
      decodeElementorPostLoop(
        entry.html,
        contract.source,
        now,
        optional<number | undefined>(entry, "maxAgeMinutes", undefined),
      ),
    ).toThrow();
  });
});

describe("elementor-post-loop web source", () => {
  const read = (html: string, maxAgeMinutes?: number) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          { type: "web", parser: "elementor-post-loop", url: contract.source, maxAgeMinutes },
        ],
        fetch: (async () => new Response(html)) as typeof fetch,
        now: () => now,
        timeZone: "America/Denver",
      }),
    );
  const entry = (name: string) => contract.cases.find((candidate) => candidate.name === name)!;

  it("applies the source's age limit to a complete read", async () => {
    const aged = entry("drops posts older than the source's age limit");
    const snapshot = await read(
      aged.html,
      optional<number | undefined>(aged, "maxAgeMinutes", undefined),
    );

    expect([snapshot.freshness, snapshot.alerts.map((alert) => alert.title)]).toEqual([
      "live",
      ["Harbour Road closure"],
    ]);
  });

  it("fails the read for a listing it cannot read in full instead of reporting clear", async () => {
    await expect(read(entry("fails a listing with no posts").html)).rejects.toThrow();
  });
});
