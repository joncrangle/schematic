import { describe, expect, it } from "vitest";
import {
  decodePeakArrivals,
  decodePeakVehicles,
} from "~/infrastructure/realtime/peakTransit/peakTransitSource";
import { normalizePeakTransitNotices } from "~/infrastructure/realtime/peakTransit/peakTransitNotices";
import contract from "../fixtures/peak-transit-notices/contract.json";

describe("Peak Transit", () => {
  const now = Date.parse("2026-12-23T22:00:00Z");
  const seconds = now / 1000;
  const feed = { routes: { "1": "A", "2": "B" }, stops: { "10": "s1" } };

  it("marks a route's estimates live only while a bus on it reports", () => {
    const vehicle = (routeID: number, age: number) => ({
      vehicleID: routeID,
      routeID,
      lat: 43,
      lng: -93,
      positionUpdated: seconds - age,
    });
    const vehicles = decodePeakVehicles(feed, { vehicles: [vehicle(1, 10), vehicle(2, 600)] }, now);
    const eta = (routeID: number, stopID = 10) => ({
      stopID,
      routeID,
      ETA1: seconds + 60,
      ETA2: 0,
    });
    const route = (routeID: number) => ({ routeID, LastETACalc: seconds - 20 });
    const result = decodePeakArrivals(
      feed,
      { etas: { stop: [eta(1), eta(2), eta(3)] }, routes: { routes: [route(1), route(2)] } },
      new Set(vehicles.map((v) => v.routeId)),
      now,
    );
    expect(result.arrivals.map((a) => [a.routeId, a.isRealtime])).toEqual([
      ["A", true],
      ["B", false],
    ]);
    // Route 3 is not in the map, so the board is not the whole of what Peak states.
    expect(result.partial).toBe(true);
  });

  it("reads notices and the banner as the daemon does", () => {
    for (const { input, output } of contract)
      expect(normalizePeakTransitNotices(input)).toEqual(output);
  });
});
