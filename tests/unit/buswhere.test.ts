import { describe, expect, it } from "vitest";
import { decodeBusWhereRoute } from "~/infrastructure/realtime/buswhere/buswhereSource";

describe("BusWhere", () => {
  const now = Date.parse("2026-12-23T22:00:00Z");
  const route = { routeId: "14", slug: "interline", stops: { "1": "s1", "2": "s2" } };
  const device = (device_id: number, age: number) => ({
    device_id,
    position: { lat: 37, lon: -77 },
    updated_at: now / 1000 - age,
    gps_valid: true,
    gps_stale: false,
  });

  it("lists each of the route's own buses and calls no time live", () => {
    const result = decodeBusWhereRoute(
      route,
      {
        devices: [device(7, 10), device(8, 900)],
        stop_eta: { "1": 60, "2": "arrived", "3": 90 },
        other_routes_stop_eta: {
          "1": [
            { eta: 60, device_id: 7 },
            { eta: 600, device_id: 8 },
            { eta: 30, device_id: 99 },
          ],
        },
      },
      now,
      // The answer is 30 seconds old.
      now - 30_000,
    );
    expect(
      result.arrivals.map((a) => [a.stopId, (a.predictedTime - now) / 1000 + 30, a.isRealtime]),
    ).toEqual([
      ["s1", 60, false],
      ["s1", 600, false],
      ["s2", 0, false],
    ]);
    expect(result.vehicles.map((v) => v.vehicleId)).toEqual(["7"]);
    // Stop 3 is not in the map.
    expect(result.partial).toBe(true);
  });
});
