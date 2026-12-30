import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import type { ScheduledStopLookup, ScheduledTrip } from "~/domain/surface/scheduledStopTimes";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import { readsStaticSchedules } from "~/infrastructure/gtfs/schedules/artifacts";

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
  feedOptions: {
    readonly originEstimates?: "timetable" | "timetable-trip";
    readonly untrackedTrips?: "timetable" | "timetable-unnamed";
    readonly untrackedTripRouteIds?: readonly string[];
    readonly liveWithinMinutes?: number;
  } = {},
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
                stopCode: 123,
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
  it("knows a stop by its code when the schedule's stop ids are the vendor's codes", async () => {
    const { options } = setup();
    const feeds = options.feeds.map((feed) => ({ ...feed, stopIdSource: "code" as const }));
    const [route] = topology.routes;
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({ ...options, feeds }).fetchRealtime({
        ...topology,
        routes: [{ ...route!, stops: [{ ...route!.stops[0]!, id: "123" }] }],
      }),
    );
    expect(result.arrivals).toMatchObject([{ routeId: "r1", stopId: "123", isRealtime: true }]);
  });
  it("knows a stop whose code differs from the schedule's by its override", async () => {
    const { options } = setup();
    const feeds = options.feeds.map((feed) => ({
      ...feed,
      stopIdSource: "code" as const,
      stopIdOverrides: { s1: "900" },
    }));
    const [route] = topology.routes;
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({ ...options, feeds }).fetchRealtime({
        ...topology,
        routes: [{ ...route!, stops: [{ ...route!.stops[0]!, id: "900" }] }],
      }),
    );
    expect(result.arrivals).toMatchObject([{ routeId: "r1", stopId: "900", isRealtime: true }]);
  });
  it("knows a versioned route by the schedule's plain id", async () => {
    const { options, fetch } = setup();
    const vendor = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input) => {
      const body = await (await vendor(input)).text();
      return new Response(body.replaceAll('"r1"', '"r1-13207"'));
    });
    const feeds = options.feeds.map((feed) => ({ ...feed, stripRouteIdSuffixPattern: "-\\d{5}$" }));
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({ ...options, feeds }).fetchRealtime(topology),
    );
    expect(result).toMatchObject({ arrivals: [{ routeId: "r1" }], vehicles: [{ routeId: "r1" }] });
  });
  it("knows a route filed by short name when the feed states the timetable's raw id", async () => {
    const { options } = setup();
    const source = createGenericGtfsRealtimeSource({
      ...options,
      routeIdClaims: { r1: { "12": "20991231" } },
    });
    const { arrivals, vehicles } = await Effect.runPromise(
      source.fetchRealtime({
        ...topology,
        routes: [{ ...topology.routes[0]!, routeId: "12" }],
      }),
    );
    expect([...arrivals, ...vehicles].map(({ routeId }) => routeId)).toEqual(["12", "12"]);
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
  it("keeps a tracked vehicle listed just past its time as due now", async () => {
    const { source } = setup([
      { ...prediction, tripId: "held", time: now / 1000 - 30.5 },
      { ...prediction, tripId: "gone", time: now / 1000 - 90 },
    ]);
    const { arrivals } = await Effect.runPromise(source.fetchRealtime(topology));
    expect(arrivals.map(({ tripId, predictedTime }) => [tripId, predictedTime])).toEqual([
      ["held", now + 10_000],
    ]);
  });
  it("keeps a trip nobody tracks as a timetable time when the feed asks for it", async () => {
    const { source } = setup(
      [
        { ...prediction, scheduleBased: true, vehicleId: "t1_schedBasedVehicle" },
        { ...prediction, scheduleBased: true, atEndOfTrip: true, departure: undefined },
        { ...prediction, tripId: "t2", time: now / 1000 + 121.5 },
      ],
      [],
      { untrackedTrips: "timetable" },
    );
    const { arrivals } = await Effect.runPromise(source.fetchRealtime(topology));
    expect(
      arrivals.map(({ tripId, vehicleId, isRealtime, isTimetabled }) => [
        tripId,
        vehicleId,
        isRealtime,
        isTimetabled,
      ]),
    ).toEqual([
      ["t1", undefined, false, true],
      ["t2", "12", true, undefined],
    ]);
  });
  it("lists a trip's own timetable time past the feed's live limit", async () => {
    const at = (minutes: number) => now / 1000 + minutes * 60;
    const row = (tripId: string, minutes: number) => ({
      ...prediction,
      tripId,
      vehicleId: tripId,
      time: at(minutes),
    });
    const { options } = setup(
      [row("near", 9), row("far", 11), row("late", 12), row("unlisted", 13)],
      [],
      { liveWithinMinutes: 10 },
    );
    const call = (tripId: string, minutes: number) => ({
      tripId,
      routeId: "r1",
      stopId: "s1",
      stopSequence: 1,
      time: at(minutes) * 1000,
      first: false,
      boardable: true,
    });
    const calls = [call("near", 14), call("far", 15), call("far", 75), call("late", -1)];
    const source = createGenericGtfsRealtimeSource({
      ...options,
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: () => Effect.succeed(calls),
      }),
    });
    const { arrivals } = await Effect.runPromise(source.fetchRealtime(topology));
    expect(
      arrivals.map((arrival) => [
        arrival.tripId,
        Math.round((arrival.predictedTime - now) / 60_000),
        arrival.isRealtime,
      ]),
    ).toEqual([
      ["near", 9, true],
      ["far", 15, false],
      ["late", 12, false],
      ["unlisted", 13, false],
    ]);
  });
  describe("listing trips the vendor doesn't name", () => {
    const at = (minutes: number) => now + minutes * 60_000;
    /** A trip calling at each stop in turn, minutes from now, and ending elsewhere. */
    const trip = (tripId: string, ...calls: readonly (readonly [string, number])[]) => ({
      tripId,
      routeId: "r1",
      startsAt: now,
      serviceDate: "20261229",
      baseSeconds: 0,
      calls: [...calls, ["end", calls.at(-1)![1] + 20] as const].map(
        ([stopId, minutes], index) => ({
          sequence: index + 1,
          stopId,
          arrival: minutes * 60,
          departure: minutes * 60,
        }),
      ),
    });
    const timetable = (trips: readonly ScheduledTrip[]): ScheduledStopLookup =>
      Object.assign(() => Effect.succeed(new Map()), {
        tripsBetween: () => Effect.succeed(trips),
        callsAt: (routeIds: readonly string[], stopIds: ReadonlySet<string>) =>
          Effect.succeed(
            trips
              .filter(({ routeId }) => routeIds.includes(routeId))
              .flatMap(({ tripId, routeId, calls }) =>
                calls
                  .filter(({ stopId }) => stopIds.has(stopId))
                  .map(({ stopId, sequence, departure }) => ({
                    tripId,
                    routeId,
                    stopId,
                    stopSequence: sequence,
                    time: now + departure! * 1000,
                    first: sequence === 1,
                    boardable: sequence < calls.length,
                  })),
              ),
          ),
      });
    const row = (tripId: string, minutes: number, rest: object = {}) => ({
      ...prediction,
      tripId,
      vehicleId: `bus-${tripId}`,
      time: at(minutes) / 1000,
      ...rest,
    });
    const untracked = { scheduleBased: true };
    async function listed(
      rows: readonly unknown[],
      trips: readonly ScheduledTrip[],
      vehicle: { readonly tripId?: string; readonly nextStopId?: string } = {},
      untrackedTrips: "timetable" | "timetable-unnamed" = "timetable-unnamed",
    ) {
      const { options, fetch } = setup(rows, [{ id: "s2" }], { untrackedTrips });
      const vendor = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (input) =>
        String(input).includes("/vehicles")
          ? Response.json({
              success: true,
              data: {
                vehicles: [
                  {
                    id: "9",
                    routeId: "r1",
                    loc: { lat: 45, lon: -63, time: now / 1000 },
                    ...vehicle,
                  },
                ],
              },
            })
          : vendor(input),
      );
      const source = createGenericGtfsRealtimeSource({
        ...options,
        getScheduledStopTimes: timetable(trips),
      });
      const { arrivals, partial } = await Effect.runPromise(source.fetchRealtime(topology));
      expect(partial).toBe(false);
      return arrivals.map(({ tripId, predictedTime, isRealtime }) => [
        tripId,
        Math.round((predictedTime - now) / 60_000),
        isRealtime,
      ]);
    }

    it("lists the timetable's next departures when the vendor sends none", async () => {
      const trips = [
        trip("underway", ["s2", -14], ["s1", 6]),
        trip("gone", ["s1", -1]),
        trip("next", ["s1", 24]),
        trip("tonight", ["s1", 200]),
      ];
      expect(await listed([], trips)).toEqual([
        ["underway", 6, false],
        ["next", 24, false],
      ]);
      expect(await listed([], trips, {}, "timetable")).toEqual([]);
    });

    it("lists a named trip once, by the vendor's time", async () => {
      expect(
        await listed(
          [row("live", 9), row("untracked", 12, untracked)],
          [trip("live", ["s1", 5]), trip("untracked", ["s1", 12]), trip("unnamed", ["s1", 40])],
        ),
      ).toEqual([
        ["live", 9, true],
        ["untracked", 12, false],
        ["unnamed", 40, false],
      ]);
    });

    it("keeps off a trip yet to start that the vendor skips for a later untracked one", async () => {
      const trips = [
        trip("underway", ["s2", -14], ["s1", 6]),
        trip("cancelled", ["s1", 10]),
        trip("later", ["s1", 30]),
        trip("unnamed", ["s1", 50]),
        // The vendor names a whole block, however far ahead its last trip is.
        trip("next in block", ["s1", 90]),
      ];
      const rows = [row("later", 30, untracked), row("next in block", 90, untracked)];
      expect(await listed(rows, trips)).toEqual([
        ["later", 30, false],
        ["next in block", 90, false],
        ["underway", 6, false],
        ["unnamed", 50, false],
      ]);
    });

    it.each([
      { nextStopId: "s1", rows: [["tracked", 6, false]] },
      { nextStopId: "s3", rows: [] },
      { nextStopId: undefined, rows: [] },
    ])(
      "lists a tracked trip's calls only from its next stop, $nextStopId",
      async ({ nextStopId, rows }) => {
        const tracked = trip("tracked", ["s2", -5], ["s1", 6], ["s3", 9]);
        expect(await listed([], [tracked], { tripId: "tracked", nextStopId })).toEqual(rows);
      },
    );

    it("lists timetable times only for the routes named", async () => {
      const board = async (routeId: string) => {
        const { options } = setup([row("live", 9), row("vendor", 20, untracked)], [], {
          untrackedTrips: "timetable-unnamed",
          untrackedTripRouteIds: [routeId],
        });
        const source = createGenericGtfsRealtimeSource({
          ...options,
          getScheduledStopTimes: timetable([trip("unnamed", ["s1", 40])]),
        });
        const { arrivals } = await Effect.runPromise(source.fetchRealtime(topology));
        return arrivals.map(({ tripId }) => tripId);
      };
      expect(await board("r1")).toEqual(["live", "vendor", "unnamed"]);
      expect(await board("other")).toEqual(["live"]);
    });

    it("lists a trip it adds in the vendor's own row for that direction", async () => {
      const { options } = setup([row("live", 9)], [], { untrackedTrips: "timetable-unnamed" });
      const [station] = makeStationSchematic(["Hub"]).stationIndex!;
      const source = createGenericStationsSource({
        ...options,
        routeType: "bus",
        stations: [{ ...station!, lines: ["r1"], platformIds: ["s1"], departureRouteIds: ["r1"] }],
        getTripTerminals: () =>
          Effect.succeed(
            new Map(
              ["live", "unnamed"].map((tripId) => [
                tripId,
                { stopId: "end", stopSequence: 9, directionId: 0, headsign: "Airport" },
              ]),
            ),
          ),
        getScheduledStopTimes: timetable([trip("unnamed", ["s1", 40])]),
      });
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: [station!.id] }));
      expect(card!.arrivals).toMatchObject([{ times: [at(9), at(40)], timetabledTimes: [at(40)] }]);
    });

    it("adds nothing at a stop whose predictions can't be read", async () => {
      const { options, fetch } = setup([], [{ id: "s2" }], { untrackedTrips: "timetable-unnamed" });
      const vendor = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (input) =>
        new URL(String(input)).searchParams.get("stop")?.includes("s2")
          ? new Response(null, { status: 400 })
          : vendor(input),
      );
      const [route] = topology.routes;
      const source = createGenericGtfsRealtimeSource({
        ...options,
        getScheduledStopTimes: timetable([trip("a", ["s1", 5]), trip("b", ["s2", 6])]),
      });
      const result = await Effect.runPromise(
        source.fetchRealtime({
          ...topology,
          routes: [{ ...route!, stops: [route!.stops[0]!, { ...route!.stops[0]!, id: "s2" }] }],
        }),
      );
      expect([result.arrivals.map(({ tripId }) => tripId), result.partial]).toEqual([["a"], true]);
    });

    it("reads the published timetable only where declared", () => {
      const [feed] = setup().options.feeds;
      expect(readsStaticSchedules({ ...feed!, untrackedTrips: "timetable" } as typeof feed)).toBe(
        false,
      );
      expect(
        readsStaticSchedules({ ...feed!, untrackedTrips: "timetable-unnamed" } as typeof feed),
      ).toBe(true);
    });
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

  it.each([
    { originEstimates: "timetable", dashed: ["waiting"] },
    { originEstimates: "timetable-trip", dashed: ["waiting", "waiting later"] },
  ] as const)(
    "dashes $dashed under $originEstimates and hides nothing",
    async ({ originEstimates, dashed }) => {
      const minute = Math.ceil(now / 60_000) * 60 + 120;
      const { options, fetch } = setup([], [{ id: "s2" }], { originEstimates });
      const vendor = fetch.getMockImplementation()!;
      const stop = (stopId: string, predictions: readonly unknown[]) => ({
        routeId: "r1",
        stopId,
        destinations: [{ directionId: "0", headsign: "Airport", predictions }],
      });
      fetch.mockImplementation(async (input) => {
        const asked = new URL(String(input)).searchParams.get("stop")?.split(",");
        if (!asked) return vendor(input);
        const rows = {
          "123": stop("s1", [
            { time: minute, vehicleId: "1", tripId: "waiting", departure: true },
            { time: minute + 61, vehicleId: "2", tripId: "held", departure: true },
          ]),
          s2: stop("s2", [
            { time: minute + 90, vehicleId: "1", tripId: "waiting" },
            { time: minute + 180, vehicleId: "2", tripId: "held" },
            { time: minute + 240, vehicleId: "3", tripId: "under way" },
          ]),
        };
        return Response.json({
          success: true,
          data: { predictionsData: asked.map((name) => rows[name as keyof typeof rows]) },
        });
      });
      const station = (id: string) => ({
        id,
        name: id,
        lat: 45,
        lon: -63,
        lines: ["r1"],
        platformIds: [id],
        departureRouteIds: ["r1"],
      });
      const source = createGenericStationsSource({
        ...options,
        routeType: "bus",
        stations: [station("s1"), station("s2")],
      });
      const read = async (id: string) =>
        (await Effect.runPromise(source.fetchByIds({ stationIds: [id] })))[0].arrivals[0];
      const [origin, later] = [await read("s1"), await read("s2")];
      expect(origin.times).toEqual([minute * 1000, (minute + 61) * 1000]);
      expect(origin.timetabledTimes).toEqual([minute * 1000]);
      expect(later.times).toEqual([90, 180, 240].map((after) => (minute + after) * 1000));
      expect(later.timetabledTimes ?? []).toEqual(
        dashed.some((name) => name === "waiting later") ? [(minute + 90) * 1000] : [],
      );
    },
  );

  it("respects a subrequest budget of 0", async () => {
    const maxSubrequests = 0;

    const { source, fetch } = setup();
    const result = await Effect.runPromise(source.fetchRealtime(topology, { maxSubrequests }));
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(maxSubrequests);
    expect(result.partial).toBe(true);
  });
});
