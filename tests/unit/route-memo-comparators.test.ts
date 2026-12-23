import { describe, expect, it } from "vitest";
import { areAgencyAlertsEqual, isAgencyAlertContentEqual } from "~/lib/routeMemoComparators";
import { makeAlert } from "../helpers/fixtures";

describe("isAgencyAlertContentEqual", () => {
  it("breaks equality when kind changes", () => {
    const base = makeAlert({ id: "a1" });
    const changed = { ...base, ["kind"]: "suspension" } as typeof base;
    expect(isAgencyAlertContentEqual(base, changed)).toBe(false);
  });

  it("compares station references, targets, and outages", () => {
    const base = makeAlert({
      id: "a1",
      affectedStations: [{ stationId: "union", stationName: "Union" }],
      fromStation: { stationId: "union", stationName: "Union" },
      toStation: { stationId: "king", stationName: "King" },
      targets: [{ routeId: "1", station: { stationId: "union", stationName: "Union" } }],
    });
    expect(isAgencyAlertContentEqual(base, structuredClone(base))).toBe(true);
    expect(
      isAgencyAlertContentEqual(base, {
        ...base,
        fromStation: { stationId: "queen", stationName: "Queen" },
      }),
    ).toBe(false);
  });
});

describe("merged copy station scope", () => {
  const scope = (stationName: string, routeId?: string) => [
    { station: { stationName }, routeIds: routeId ? [routeId] : undefined },
  ];
  it("breaks equality when it moves to another station", () => {
    const before = scope("King");

    const base = makeAlert({ id: "a1", copyStationScopes: before });
    const after = { ...base, copyStationScopes: scope("Union") };
    expect(isAgencyAlertContentEqual(base, after)).toBe(false);
  });
});

describe("areAgencyAlertsEqual", () => {
  it("treats fresh-but-content-identical payloads as equal despite new stamps", () => {
    const prev = [makeAlert({ id: "a1", updatedAt: 100 }), makeAlert({ id: "a2", updatedAt: 100 })];
    const next = prev.map((alert) => ({ ...alert, updatedAt: 200 }));
    expect(areAgencyAlertsEqual(prev, next)).toBe(true);
  });
});
