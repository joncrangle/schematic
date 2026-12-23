import { describe, expect, it } from "vitest";
import { calculateStopsAway } from "~/domain/surface/corridor/index";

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
