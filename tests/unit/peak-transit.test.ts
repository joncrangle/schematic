import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  decodePeakArrivals,
  decodePeakVehicles,
  fetchPeakTransit,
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
    expect(result.arrivals.map((a) => [a.routeId, a.isRealtime, a.isTimetabled])).toEqual([
      ["A", true, undefined],
      ["B", false, true],
    ]);
    // Route 3 is not in the map, so the board is not the whole of what Peak states.
    expect(result.partial).toBe(true);
  });

  const beyondLimit = (etas: number[], calls: number[]) => {
    const minutes = (count: number) => now + count * 60_000;
    const call = { routeId: "A", stopId: "s1", stopSequence: 1, first: false, boardable: true };
    const bodies = {
      vehicles2: {
        vehicles: [{ vehicleID: 7, routeID: 1, lat: 43, lng: -93, positionUpdated: seconds }],
      },
      route2: { routes: [{ routeID: 1, LastETACalc: seconds }] },
      eta: {
        stop: [
          { stopID: 10, routeID: 1, ETA1: seconds + etas[0]! * 60, ETA2: seconds + etas[1]! * 60 },
        ],
      },
    };
    return fetchPeakTransit(
      {
        ...feed,
        kind: "peak_transit",
        format: "json",
        url: `https://peak.example.test/limit-${etas.join("-")}?app_id=_RIDER`,
        operatorId: 1,
        liveWithinMinutes: 60,
      },
      {
        now: () => now,
        fetch: (async (input: RequestInfo | URL) => {
          const controller = new URL(String(input)).searchParams.get("controller");
          return Response.json(bodies[controller as keyof typeof bodies]);
        }) as typeof fetch,
        getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
          callsAt: () =>
            Effect.succeed(calls.map((at) => ({ ...call, tripId: `t${at}`, time: minutes(at) }))),
        }),
      },
    ).then(({ arrivals }) =>
      arrivals.map((a) => [(a.predictedTime - now) / 60_000, a.isRealtime, a.isTimetabled]),
    );
  };

  it("dashes times past the feed's limit, listing the timetable's and hiding neither", async () => {
    // The first estimate becomes its call; no call is left for the second, so it stays.
    expect(await beyondLimit([90, 150], [92])).toEqual([
      [92, false, true],
      [150, false, true],
    ]);
  });

  it("keeps a bus running late past the limit live", async () => {
    // Its only call has passed, so no later one can explain the estimate.
    expect(await beyondLimit([75, 150], [-20, 148])).toEqual([
      [75, true, undefined],
      [148, false, true],
    ]);
  });

  it("keeps a bus parked for five minutes, and its route's times live", () => {
    const vehicles = decodePeakVehicles(
      feed,
      {
        vehicles: [
          { vehicleID: 7, routeID: 1, lat: 43, lng: -93, positionUpdated: seconds - 5 * 60 },
        ],
      },
      now,
    );
    const result = decodePeakArrivals(
      feed,
      {
        etas: { stop: [{ stopID: 10, routeID: 1, ETA1: seconds + 60, ETA2: 0 }] },
        routes: { routes: [{ routeID: 1, LastETACalc: seconds }] },
      },
      new Set(vehicles.map((v) => v.routeId)),
      now,
    );
    expect(vehicles.map((v) => v.vehicleId)).toEqual(["7"]);
    expect(result.arrivals.map((a) => a.isRealtime)).toEqual([true]);
  });

  const directionOf = (course: number, routes: { polyline: string; stopLatitude: number }[]) =>
    decodePeakVehicles(
      { routes: { "1": "A" }, stopDirections: { "1": {} } },
      {
        vehicles: [
          { vehicleID: 7, routeID: 1, lat: 43, lng: -93, course, positionUpdated: seconds },
        ],
      },
      now,
      routes.map(({ polyline, stopLatitude }, directionId) => {
        // Direction 0 runs east and direction 1 west.
        const lons = directionId ? [-92.99, -93.01] : [-93.01, -92.99];
        return {
          routeId: "A",
          shortName: "A",
          longName: "A",
          color: "",
          textColor: "",
          routeType: "bus",
          polyline,
          directionId,
          headsign: "",
          stops: lons.map((lon) => ({ id: String(lon), name: "", lat: stopLatitude, lon })),
        };
      }),
    )[0]!.directionId;
  const eastShape = "_mmeGn_uvP?_|B";
  const westShape = "_mmeGnbqvP?~{B";

  // In each, the other direction's stop line is the nearer one, so only the shapes give the answer.
  it("reads a two-way route's eastbound bus from the drawn shapes", () => {
    expect(
      directionOf(90, [
        { polyline: eastShape, stopLatitude: 43.01 },
        { polyline: westShape, stopLatitude: 43 },
      ]),
    ).toBe(0);
  });

  it("reads a two-way route's westbound bus from the drawn shapes", () => {
    expect(
      directionOf(270, [
        { polyline: eastShape, stopLatitude: 43 },
        { polyline: westShape, stopLatitude: 43.01 },
      ]),
    ).toBe(1);
  });

  it("reads direction from the stop lines when a shape is missing or unreadable", () => {
    for (const polyline of ["", "!"])
      expect(
        directionOf(270, [
          { polyline: eastShape, stopLatitude: 43 },
          { polyline, stopLatitude: 43 },
        ]),
      ).toBe(1);
  });

  it("gives a two-way route a direction only where its stop decides one", () => {
    const result = decodePeakArrivals(
      {
        routes: { "1": "A" },
        stops: { "10": "one-way", "11": "shared" },
        stopDirections: { "1": { "10": 1 } },
      },
      {
        etas: {
          stop: [10, 11].map((stopID) => ({ stopID, routeID: 1, ETA1: seconds + 60, ETA2: 0 })),
        },
        routes: { routes: [{ routeID: 1, LastETACalc: seconds }] },
      },
      new Set(["A"]),
      now,
    );
    expect(result.arrivals.map((a) => [a.directionId, a.directionUnknown])).toEqual([
      [1, undefined],
      [0, true],
    ]);
  });

  it("reads notices and the banner as the daemon does", () => {
    for (const { input, output } of contract)
      expect(normalizePeakTransitNotices(input)).toEqual(output);
  });
});
