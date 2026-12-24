import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { StaticSnapshot } from "~/domain/surface/topologySource";

const now = Date.now();
const topology: StaticSnapshot = {
  agencyId: "sample",
  generatedAt: now,
  routes: [
    {
      routeId: "r1",
      shortName: "Route A",
      longName: "Airport",
      color: "#000000",
      textColor: "#FFFFFF",
      routeType: "bus",
      polyline: "",
      directionId: 0,
      headsign: "Airport",
      stops: [{ id: "s1", name: "Hub", lat: 45, lon: -63 }],
    },
  ],
};
const prediction = { time: now / 1000 + 120, vehicleId: "12", tripId: "t1", departure: true };
function setup(
  rows: readonly unknown[] = [prediction],
  otherStops: readonly { id: string; code?: number }[] = [],
  feedOptions: { readonly originEstimates?: "timetable" } = {},
) {
  const feed: RealtimeFeedConfig = {
    kind: "swiftly",
    url: `https://vendor.example/real-time/${crypto.randomUUID()}`,
    format: "json",
    pollIntervalSeconds: 10,
    ...feedOptions,
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = String(input);
    const data = url.includes("/info/")
      ? {
          routes: [
            {
              id: "r1",
              shortName: "Route A",
              directions: [{ id: "0", stops: [{ id: "s1", code: 123 }, ...otherStops] }],
            },
          ],
        }
      : url.includes("/vehicles")
        ? {
            vehicles: [
              {
                id: "12",
                routeId: "r1",
                tripId: "t1",
                directionId: "0",
                loc: { lat: 45, lon: -63, time: now / 1000 },
              },
            ],
          }
        : {
            predictionsData: [
              {
                routeId: "r1",
                stopId: "s1",
                destinations: [{ directionId: "0", headsign: "Airport", predictions: rows }],
              },
            ],
          };
    return Response.json({ success: true, data });
  });
  const options = { agencyId: "sample", feeds: [feed], fetch, now: () => now };
  return { fetch, options, source: createGenericGtfsRealtimeSource(options) };
}

describe("Swiftly JSON through Core ports", () => {
  afterEach(() => vi.useRealTimers());
  it("uses stop codes, keeps live estimates, and shares polls", async () => {
    const { source, fetch } = setup();
    const result = await Effect.runPromise(source.fetchRealtime(topology));
    expect(result.arrivals).toEqual([
      expect.objectContaining({
        routeId: "r1",
        stopId: "s1",
        predictedTime: prediction.time * 1000,
        isRealtime: true,
      }),
    ]);
    expect(result.vehicles).toHaveLength(1);
    expect(
      fetch.mock.calls
        .map(([url]) => String(url))
        .some((url) => url.includes("predictions?stop=123")),
    ).toBe(true);
    await Effect.runPromise(source.fetchRealtime(topology));
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("numbers directions as the schedule does when the feed reverses them", async () => {
    const { options } = setup();
    const feeds = options.feeds.map((feed) => ({ ...feed, directionsReversed: true as const }));
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({ ...options, feeds }).fetchRealtime(topology),
    );
    expect(result).toMatchObject({
      arrivals: [{ directionId: 1, headsign: "Airport" }],
      vehicles: [{ directionId: 1 }],
    });
  });
  it("reads every stop of a hub in one request, and each alone once one is refused", async () => {
    const { source, fetch } = setup([prediction], [{ id: "s2" }, { id: "s3" }]);
    const respond = fetch.getMockImplementation()!;
    const asked: (string | null)[] = [];
    let refusedStop = "";
    fetch.mockImplementation(async (input, init) => {
      const stop = new URL(String(input)).searchParams.get("stop");
      if (stop === null) return respond(input, init);
      asked.push(stop);
      return stop.split(",").includes(refusedStop)
        ? new Response(null, { status: 400 })
        : respond(input, init);
    });
    const read = () =>
      Effect.runPromise(source.fetchRealtime(topology, { stopIds: new Set(["s1", "s2", "s3"]) }));
    expect(await read()).toMatchObject({ arrivals: [{ stopId: "s1" }], partial: false });
    expect(asked).toEqual(["123,s2,s3"]);

    refusedStop = "s3";
    vi.setSystemTime(now + 11_000);
    expect(await read()).toMatchObject({ partial: true });
    expect((await read()).arrivals.map((arrival) => arrival.stopId)).toContain("s1");
  });
  it("reads a route the directory leaves out, at the stops it lists for other routes", async () => {
    const { options, fetch } = setup();
    const vendor = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input) => {
      const response = await vendor(input);
      if (!String(input).includes("predictions")) return response;
      const body = await response.json();
      body.data.predictionsData.push({ ...body.data.predictionsData[0], routeId: "r2" });
      return Response.json(body);
    });
    const [route] = topology.routes;
    const unlisted = {
      ...route!,
      routeId: "r2",
      stops: [...route!.stops, { id: "s9", name: "Unknown", lat: 45, lon: -63 }],
    };
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource(options).fetchRealtime({
        ...topology,
        routes: [route!, unlisted],
      }),
    );
    expect(result.arrivals.map(({ routeId, stopId }) => [routeId, stopId])).toEqual([
      ["r1", "s1"],
      ["r2", "s1"],
    ]);
    expect(
      fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("stop=")),
    ).toEqual([expect.stringMatching(/stop=123$/)]);
  });
  it("excludes schedule-only and final arrival calls", async () => {
    const { source } = setup([
      { ...prediction, scheduleBased: true },
      { ...prediction, atEndOfTrip: true, departure: undefined },
    ]);
    expect((await Effect.runPromise(source.fetchRealtime(topology))).arrivals).toEqual([]);
  });
  it("rejects malformed successful responses rather than claiming an empty fleet", async () => {
    const { source, fetch } = setup();
    fetch.mockResolvedValue(Response.json({ success: true, data: {} }));
    await expect(Effect.runPromise(source.fetchRealtime(topology))).rejects.toThrow();
  });
  it("keeps a confirmed loop departure at a known terminal platform", async () => {
    const { options } = setup();
    const source = createGenericStationsSource({
      ...options,
      routeType: "bus",
      getTripTerminals: () => Effect.succeed(new Map([["t1", { stopId: "s1", stopSequence: 55 }]])),
      stations: [
        {
          id: "hub",
          schematicId: "hub",
          name: "Hub",
          lat: 45,
          lon: -63,
          lines: ["r1"],
          platformIds: ["s1"],
          departureRouteIds: ["r1"],
        },
      ],
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    expect(cards[0].arrivals.flatMap((arrival) => arrival.times)).toContain(prediction.time * 1000);
  });

  it("marks an origin time scheduled where the vendor repeats the timetable, and no other", async () => {
    const enRoute = { ...prediction, time: prediction.time + 60, tripId: "t2", departure: undefined };
    const { options } = setup([prediction, enRoute], [], { originEstimates: "timetable" });
    const source = createGenericStationsSource({
      ...options,
      routeType: "bus",
      stations: [
        {
          id: "hub",
          name: "Hub",
          lat: 45,
          lon: -63,
          lines: ["r1"],
          platformIds: ["s1"],
          departureRouteIds: ["r1"],
        },
      ],
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const [row] = cards[0].arrivals;
    expect(row.times).toEqual([prediction.time * 1000, enRoute.time * 1000]);
    expect(row.timetabledTimes).toEqual([prediction.time * 1000]);
  });

  it("respects a subrequest budget of 0", async () => {
    const maxSubrequests = 0;

    const { source, fetch } = setup();
    const result = await Effect.runPromise(source.fetchRealtime(topology, { maxSubrequests }));
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(maxSubrequests);
    expect(result.partial).toBe(true);
  });
});
