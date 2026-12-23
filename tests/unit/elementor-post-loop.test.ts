import { describe, expect, it } from "vitest";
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
