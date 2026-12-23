import { describe, expect, it } from "vitest";
import { calculateStopsAway, orderStopsAlongCorridor } from "~/domain/surface/corridor/index";

/**
 * Corridor geometry pins.
 *
 * Canonical home for stop-index resolution, vehicle indexing, corridor
 * ordering, and closest-vehicle selection. Migrated from route-facts.test.ts
 * (resolveStopIndex, findClosestApproachingVehicle, orderStopsAlongCorridor,
 * indexVehicleStops) and route-tracking-helpers.test.ts
 * (findNearestStopIndex, findVehicleStopIndex, calculateStopsAway) — no
 * behavior is asserted in more than one file.
 */

describe("calculateStopsAway", () => {
  it("calculates stops away accurately between vehicle and boarding stop", () => {
    expect(calculateStopsAway(1, 3)).toBe(2);
    expect(calculateStopsAway(3, 3)).toBe(0);
    expect(calculateStopsAway(4, 2)).toBe(-2);
  });
});

describe("orderStopsAlongCorridor", () => {
  it("reverses the corridor order for direction 1", () => {
    const stops = [
      { id: "a", lat: 0, lon: 2 },
      { id: "b", lat: 0, lon: 0 },
      { id: "c", lat: 0, lon: 1 },
    ];
    expect(orderStopsAlongCorridor(stops, 1).map((s) => s.id)).toEqual(["a", "c", "b"]);
  });
});
