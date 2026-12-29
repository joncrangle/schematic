import { describe, expect, it } from "vitest";
import renamedRouteIds from "~/agencies/renamed-route-ids.json";
import {
  decodeUserPreferences,
  DEFAULT_PREFERENCES,
  encodeUserPreferences,
} from "~/domain/preferences/UserPreferences";

describe("agency selection preference", () => {
  it("falls back to auto when the persisted field is missing or invalid", () => {
    const incomplete = { ...DEFAULT_PREFERENCES } as Record<string, unknown>;
    delete incomplete.agency;
    expect(decodeUserPreferences(JSON.stringify(incomplete)).agency).toBe("auto");

    const broken = { ...DEFAULT_PREFERENCES, agency: 42 };
    expect(decodeUserPreferences(broken).agency).toBe("auto");

    const empty = { ...DEFAULT_PREFERENCES, agency: "" };
    expect(decodeUserPreferences(empty).agency).toBe("auto");
  });
});

describe("interchange badge visibility preference", () => {
  it("round-trips an explicit full choice", () => {
    const preferences = { ...DEFAULT_PREFERENCES, interchangeBadgeVisibility: "full" as const };
    expect(
      decodeUserPreferences(encodeUserPreferences(preferences)).interchangeBadgeVisibility,
    ).toBe("full");
  });
});

describe("saved routes an agency has renumbered", () => {
  it("keep their place under the new ID, once, and leave other agencies alone", () => {
    const [agencyId, renamed] = Object.entries(renamedRouteIds)[0]!;
    const [[first, now], [second, next]] = Object.entries(renamed) as [
      [string, string],
      [string, string],
    ];
    const saved = [first, now, second, "unchanged"].map((id) => ({ agencyId, id }));
    const all = [...saved, { agencyId: "quarry-transit", id: first }];
    const { favouriteLines, favouriteSurfaceRoutes } = decodeUserPreferences({
      ...DEFAULT_PREFERENCES,
      favouriteLines: all.map((ref) => ({ agencyId: ref.agencyId, lineId: ref.id })),
      favouriteSurfaceRoutes: all.map((ref) => ({ agencyId: ref.agencyId, routeId: ref.id })),
    });

    const current = [now, next, "unchanged", first];
    expect(favouriteLines.map(({ lineId }) => lineId)).toEqual(current);
    expect(favouriteSurfaceRoutes.map(({ routeId }) => routeId)).toEqual(current);
  });
});

describe("UserPreferences Domain & Effect Schema", () => {
  it("falls back gracefully to DEFAULT_PREFERENCES on null, undefined, or empty string", () => {
    expect(decodeUserPreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(decodeUserPreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodeUserPreferences("")).toEqual(DEFAULT_PREFERENCES);
  });

  it("does not share mutable defaults when decoding %p", () => {
    const raw = {};

    const expected = structuredClone(DEFAULT_PREFERENCES);
    const first = decodeUserPreferences(raw);
    expect(first.commuteSchedules).not.toBe(DEFAULT_PREFERENCES.commuteSchedules);
    expect(first.commuteSchedules[0]).not.toBe(DEFAULT_PREFERENCES.commuteSchedules[0]);
    (first.commuteSchedules[0]!.days as number[]).push(6);
    first.commuteSchedules[0]!.label = "changed";
    (first.favouriteAgencies as string[]).push("sample");
    (first.favouriteSurfaceRoutes as unknown[]).push({ agencyId: "sample", routeId: "1" });
    expect(decodeUserPreferences(raw)).toEqual(expected);
    expect(DEFAULT_PREFERENCES).toEqual(expected);
  });

  it("normalizes partial objects and fills missing/invalid fields with defaults", () => {
    const partial = {
      version: 1,
      reducedMotion: "invalid_value",
      showReducedSpeedZones: "not_a_boolean",
      interchangeBadgeVisibility: "not-a-mode",
      favouriteLines: [{ agencyId: "ttc", lineId: "1" }, { agencyId: "", lineId: "2" }, null],
      favouriteStations: [{ agencyId: "ttc", stationName: "Union" }, "Union"],
    };

    const decoded = decodeUserPreferences(partial);
    expect(decoded.version).toBe(1);
    expect(decoded.reducedMotion).toBe("system");
    expect(decoded.showReducedSpeedZones).toBe(true);
    expect(decoded.interchangeBadgeVisibility).toBeNull();
    expect(decoded.favouriteLines).toEqual([{ agencyId: "ttc", lineId: "1" }]);
    expect(decoded.favouriteStations).toEqual([{ agencyId: "ttc", stationName: "Union" }]);
    expect(decoded.favouriteSurfaceRoutes).toEqual([]);
    expect(decoded.favouriteAgencies).toEqual([]);
    expect(decoded.commuteSchedules).toEqual(DEFAULT_PREFERENCES.commuteSchedules);
  });

  it("preserves valid commute schedules while filtering invalid items during normalization", () => {
    const partial = {
      version: 1,
      commuteSchedules: [
        {
          id: "valid_1",
          label: "Valid Schedule",
          enabled: true,
          days: [1, 2, 3],
          start: "07:00",
          end: "09:00",
          lineIds: ["1"],
          surfaceRouteIds: [],
        },
        {
          id: "corrupted_schedule",
          enabled: "not_bool",
        },
        {
          id: "invalid_time",
          label: "Invalid time",
          enabled: true,
          days: [1, 2, 3],
          start: "25:00",
          end: "09:00",
        },
      ],
    };

    const decoded = decodeUserPreferences(partial);
    expect(decoded.commuteSchedules.length).toBe(1);
    expect(decoded.commuteSchedules[0].id).toBe("valid_1");
    expect(
      (decoded.commuteSchedules[0] as unknown as Record<string, unknown>).lineIds,
    ).toBeUndefined();
    expect(
      (decoded.commuteSchedules[0] as unknown as Record<string, unknown>).surfaceRouteIds,
    ).toBeUndefined();
  });

  it("resets unsupported preference version 4 using the browser language", () => {
    expect(
      decodeUserPreferences({ ...DEFAULT_PREFERENCES, version: 4, locale: "en-CA" }, "fr-CA"),
    ).toEqual({ ...DEFAULT_PREFERENCES, locale: "fr-CA" });
  });
});
