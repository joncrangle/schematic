import { describe, expect, it } from "vitest";
import type { AgencyAlert } from "~/agencies/types";
import { foldRouteCopies } from "~/domain/alerts/routeCopies";

const NOW = Date.parse("2026-03-03T12:00:00Z");
const copy = (id: string, routeId: string, overrides: Partial<AgencyAlert> = {}): AgencyAlert => ({
  id,
  title: "Routes 8 and 9 are on detour.",
  kind: "delay",
  severity: "degraded",
  lifecycle: "active",
  scope: "route",
  startsAt: NOW,
  endsAt: NOW + 3_600_000,
  affectedRouteIds: [routeId],
  targets: [{ routeId }],
  updatedAt: NOW,
  ...overrides,
});
const station = { stationName: "Main St" };

describe("folding a notice repeated per route", () => {
  it("lists every route once, drawn or not", () => {
    const drawn = copy("2", "9", { scope: "line", affectedLineIds: ["9"] });
    expect(foldRouteCopies([copy("1", "8"), drawn, drawn])).toMatchObject([
      {
        scope: "line",
        affectedLineIds: ["9"],
        affectedRouteIds: ["8", "9"],
        targets: [{ routeId: "8" }, { routeId: "9" }],
      },
    ]);
  });

  it("keeps the ID while routes join or leave and the window moves", () => {
    const [both] = foldRouteCopies([copy("1", "8"), copy("2", "9")]);
    const [one] = foldRouteCopies([copy("3", "9", { endsAt: NOW + 7_200_000 })]);
    expect(one!.id).toBe(both!.id);
  });

  it("keeps the same words at other times apart", () => {
    const folded = foldRouteCopies([copy("1", "8"), copy("2", "9", { startsAt: NOW + 60_000 })]);
    expect(folded.map(({ affectedRouteIds }) => affectedRouteIds)).toEqual([["8"], ["9"]]);
    expect(new Set(folded.map(({ id }) => id)).size).toBe(2);
  });

  it("folds an elevator notice at a station, keeping each route's target there", () => {
    const elevator = (id: string, routeId: string): AgencyAlert =>
      copy(id, routeId, {
        title: "The elevator at Main St is out of service.",
        kind: "accessibility",
        severity: "normal",
        scope: "station",
        affectedStations: [station],
        targets: [{ routeId }, { routeId, station }],
        equipmentOutages: [
          { id, type: "elevator", equipment: "elevator", location: "Main St", rawText: "Out" },
        ],
      });
    expect(foldRouteCopies([elevator("1", "8"), elevator("2", "9")])).toMatchObject([
      {
        scope: "station",
        affectedRouteIds: ["8", "9"],
        affectedStations: [station],
        targets: [
          { routeId: "8" },
          { routeId: "8", station },
          { routeId: "9" },
          { routeId: "9", station },
        ],
      },
    ]);
  });

  it.each<[string, Partial<AgencyAlert>]>([
    ["other words", { title: "Route 9 is suspended." }],
    ["another severity", { severity: "severe" }],
    ["a stop", { targets: [{ routeId: "9", station }], affectedStations: [station] }],
    ["a stretch", { scope: "segment", copyStationScopes: [{ station, routeIds: ["9"] }] }],
    ["a direction", { targets: [{ routeId: "9", directionId: 1 }] }],
    ["trips", { scope: "trip" }],
    ["the whole network", { scope: "network" }],
  ])("keeps a copy with %s apart", (_, overrides) => {
    const folded = foldRouteCopies([copy("1", "8"), copy("2", "9", overrides)]);
    expect(folded.map(({ affectedRouteIds }) => affectedRouteIds)).toEqual([["8"], ["9"]]);
  });
});
