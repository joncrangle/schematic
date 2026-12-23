vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { describe, expect, it, vi } from "vitest";
import {
  formatCountdown,
  calculateSecondsRemaining,
  formatDistance,
  agencyBadgeStyle,
  routeBadgeStyle,
} from "~/components/nearby/nearbyHelpers";
import { englishMessageFormatter } from "~/i18n/translate";

describe("Nearby Transit UI Helpers (Seam 1: Countdowns & Route Badges)", () => {
  const now = 1700000000000; // Fixed epoch ms

  it("clamps expired countdowns to 'Due' and never displays negative numbers", () => {
    const pastArrivalTime = now - 30 * 1000; // 30s in past
    const remaining = calculateSecondsRemaining(pastArrivalTime, now);
    expect(remaining).toBe(0);
    expect(formatCountdown(pastArrivalTime, now)).toBe("Due");
  });

  it("formats distance in meters under 1000m and kilometers at/above 1000m", () => {
    expect(formatDistance(110)).toBe("110m away");
    expect(formatDistance(45)).toBe("45m away");
    expect(formatDistance(850)).toBe("850m away");
    expect(formatDistance(1200)).toBe("1.2 km away");
    expect(formatDistance(123456)).toBe("123.5 km away");
  });

  it.each([
    ["regional", { "background-color": "#ffffff", color: "#000000", "border-color": "#ffffff" }],
    ["unknown", { "background-color": "#4b5563", color: "#ffffff", "border-color": "#4b5563" }],
  ])("uses declared branding or fallback for %s", (agencyId, style) => {
    expect(agencyBadgeStyle(agencyId)).toEqual(style);
  });
  it.each([[{ agencyId: "regional" }, { "background-color": "#ffffff", color: "#000000" }]])(
    "resolves explicit route colors before branding and mode defaults: %o",
    (params, style) => {
      expect(routeBadgeStyle(params)).toEqual(style);
    },
  );

  it("isNumericLineId correctly identifies short numeric line numbers and rejects named/overflow lines", async () => {
    const { isNumericLineId } = await import("~/components/nearby/LineBadgeCircle");
    expect(isNumericLineId("1")).toBe(true);
    expect(isNumericLineId("2")).toBe(true);
    expect(isNumericLineId("4")).toBe(true);
    expect(isNumericLineId("5")).toBe(true);
    expect(isNumericLineId("504")).toBe(false);
    expect(isNumericLineId("blue")).toBe(false);
    expect(isNumericLineId("purple")).toBe(false);
    expect(isNumericLineId("orange")).toBe(false);
    expect(isNumericLineId("yellow")).toBe(false);
    expect(isNumericLineId("")).toBe(false);
  });
});

it.each([
  [160, "520 ft away"],
  [1200, "0.7 mi away"],
])("formats %s metres in imperial units", (meters, expected) => {
  expect(formatDistance(meters, { ...englishMessageFormatter, unitSystem: () => "imperial" })).toBe(
    expected,
  );
});
