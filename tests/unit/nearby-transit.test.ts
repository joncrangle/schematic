import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer, Option } from "effect";
import {
  NearbyTransit,
  NearbyTransitLive,
  ALERT_GRACE_MS,
  NearbySnapshotSource,
  SurfaceAgencyDefaults,
  createRealtimeCacheLayer,
  type AgencyOperationalDefaults,
  type ProximateStopItem,
} from "~/services/surface/NearbyTransit";
import { SurfaceDataStore } from "~/infrastructure/storage/SurfaceDataStore";
import { NearbyRealtimeState } from "~/services/surface/NearbyTransit";
import type {
  ArrivalPrediction,
  LiveVehiclePosition,
  RouteDetails,
  SurfaceRoute,
  SurfaceStop,
} from "~/domain/surface/types";
import type {
  RealtimeSnapshot,
  RealtimeFetchOptions,
  RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { AgencySnapshot } from "~/agencies/types";
import type { RequestScopedEffectCache } from "~/domain/requestScopedEffectCache";
import { routeArrivalEqual } from "~/domain/nearbyStability";
import { filterNearbyStops } from "~/domain/surface/revalidation";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import type { UiLocale } from "~/domain/locale";
import { makeAgencyAlert } from "../helpers/fixtures";

/**
 * NearbyTransit deep module seam — pinned coverage for selection→fetch→fuse→stale.
 * Ports the former arrival-assembly contract (grouping, 60s windowing,
 * shouldReplace anchoring, ETA fallback, arrivalsStale three sources) plus
 * service-level proximity, saved-transit, and tracking paths onto the single
 * NearbyTransit interface (C1). No silent skips — every test invokes production
 * code.
 */

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const makeStop = (
  id: string,
  lat: number,
  routes: readonly string[],
  name?: string,
): SurfaceStop => ({
  id,
  code: `${id}-code`,
  name: name ?? `Stop ${id}`,
  lat,
  lon: -79.3857,
  wheelchair: 1,
  routes,
});

const route97: SurfaceRoute = {
  id: "97",
  shortName: "97",
  longName: "Yonge",
  routeType: "bus",
  color: "#DA251D",
  textColor: "#FFFFFF",
};

const makeDetails = (
  directionId: number,
  stops: readonly SurfaceStop[],
  route: SurfaceRoute = route97,
): RouteDetails => ({
  route,
  shape: {
    id: `${route.id}_${directionId}_live`,
    routeId: route.id,
    directionId,
    headsign: directionId === 0 ? "North - 97 Yonge to Steeles Ave" : "South - 97 Yonge to South",
    polyline: "",
    minLat: 43.6,
    maxLat: 43.8,
    minLon: -79.5,
    maxLon: -79.3,
    pointCount: stops.length,
  },
  stops,
});

const makePrediction = (
  stopId: string,
  directionId: number,
  predictedTime: number,
  tripId?: string,
  headsign?: string,
  routeId = "97",
  stopSequence = 12,
): ArrivalPrediction => ({
  tripId: tripId ?? `trip_${stopId}_${directionId}_${predictedTime}`,
  routeId,
  directionId,
  vehicleId: "v1",
  stopSequence,
  stopId,
  predictedTime,
  delaySeconds: 0,
  scheduleRelationship: "SCHEDULED",
  isRealtime: true,
  ...(headsign === undefined ? {} : { headsign }),
});

interface StubOverrides {
  agencyId?: string;
  routes?: Map<string, SurfaceRoute>;
  tripDirections?: ReadonlyMap<string, number>;
  tripTerminals?: ReadonlyMap<string, import("~/domain/surface/boarding").TripTerminal>;
  /** Arrivals are narrowed to the request stop allowlist. */
  feedArrivals?: readonly ArrivalPrediction[];
  details?: Map<string, Option.Option<RouteDetails>>;
  arrivals?: Map<string, readonly ArrivalPrediction[]>;
  vehicles?: Map<string, readonly LiveVehiclePosition[]>;
  vehiclesError?: unknown;
  arrivalsStale?: boolean;
  arrivalsError?: unknown;
  snapshotFails?: boolean;
  snapshot?: AgencySnapshot;
  snapshotGetter?: (
    locale?: UiLocale,
    requestCache?: RequestScopedEffectCache,
  ) => Effect.Effect<AgencySnapshot, unknown>;
  nearbyStops?: readonly ProximateStopItem[];
  stopsForRoutes?: readonly SurfaceStop[];
  routeMetadataError?: unknown;
  realtimeSource?: RealtimeSource;
  topology?: StaticSnapshot;
  realtimeMaxSubrequestsWhenAlertsFetch?: number;
  timetable?: AgencyOperationalDefaults["timetable"];
}

const emptySnapshot: AgencySnapshot = {
  agencyId: "ttc",
  generatedAt: 0,
  freshness: "live",
  alerts: [],
};

const realtimeSnapshot = (
  agencyId: string,
  arrivals: readonly ArrivalPrediction[] = [],
): RealtimeSnapshot => ({
  agencyId,
  updatedAt: NOW,
  vehicles: [],
  arrivals,
});

const emptyRealtimeSnapshot = (agencyId = "ttc"): RealtimeSnapshot => realtimeSnapshot(agencyId);

const ttcDefaultsValue = {
  agencyId: "ttc",
  locale: "en-CA" as const,
  focus: { lat: 43.6532, lon: -79.3832 },
  fallbackBounds: { minLat: 43.58, maxLat: 43.86, minLon: -79.64, maxLon: -79.11 },
};
const ttcDefaults = Layer.succeed(SurfaceAgencyDefaults, ttcDefaultsValue);

function makeLayers(overrides: StubOverrides = {}) {
  const agencyId = overrides.agencyId ?? "ttc";
  const storeLayer = Layer.succeed(
    SurfaceDataStore,
    SurfaceDataStore.of({
      getTripTerminals: () => Effect.succeed(overrides.tripTerminals ?? new Map()),
      getDirectionsForTrips: () => Effect.succeed(overrides.tripDirections ?? new Map()),
      getRouteDirectionIds: (routeId) =>
        Effect.succeed(
          [...(overrides.details?.keys() ?? [])]
            .filter((key) => key.startsWith(`${routeId}:`))
            .map((key) => Number(key.slice(routeId.length + 1)))
            .filter((directionId) => Number.isInteger(directionId))
            .sort((a, b) => a - b),
        ),
      getRouteDetails: (routeId, directionId) =>
        overrides.routeMetadataError !== undefined
          ? Effect.fail(overrides.routeMetadataError)
          : Effect.succeed(overrides.details?.get(`${routeId}:${directionId}`) ?? Option.none()),
      getRoute: (routeId) =>
        overrides.routeMetadataError !== undefined
          ? Effect.fail(overrides.routeMetadataError)
          : Effect.succeed(
              overrides.routes?.has(routeId)
                ? Option.some(overrides.routes.get(routeId)!)
                : Option.none(),
            ),
      getAllRoutes: () => Effect.succeed([]),
      getStopsForRoutes: () => Effect.succeed(overrides.stopsForRoutes ?? []),
      getStopsByIds: () => Effect.succeed([]),
      findNearbyStops: () => Effect.succeed(overrides.nearbyStops ?? []),
    }),
  );

  const repoLayer = overrides.realtimeSource
    ? createRealtimeCacheLayer(
        {},
        {
          realtimeByAgencyId: new Map([[agencyId, overrides.realtimeSource]]),
          ...(overrides.topology
            ? { topologyByAgencyId: new Map([[agencyId, overrides.topology]]) }
            : {}),
        },
      )
    : Layer.succeed(
        NearbyRealtimeState,
        NearbyRealtimeState.of({
          getState: Effect.succeed({
            generatedAt: NOW,
            feedTimestamp: NOW,
            stopArrivals: new Map(),
            activeTripCount: 0,
            etags: {},
          }),
          isArrivalsStale: Effect.succeed(overrides.arrivalsStale ?? false),
          getRealtimeSnapshot: (agencyId: string, options?: RealtimeFetchOptions) =>
            Effect.succeed(
              realtimeSnapshot(
                agencyId,
                (overrides.feedArrivals ?? []).filter(
                  (prediction) => !options?.stopIds || options.stopIds.has(prediction.stopId ?? ""),
                ),
              ),
            ),
          getStopArrivals: (input: { stopId: string }) =>
            overrides.arrivalsError !== undefined
              ? Effect.fail(overrides.arrivalsError)
              : // Filter by stop id the way the repository does. A stub that
                // ignores it hands the code data the real seam never sees, which
                // is how an unsatisfiable comparison passed review.
                Effect.succeed(
                  (overrides.arrivals?.get(input.stopId) ?? []).filter(
                    (prediction) => prediction.stopId === input.stopId,
                  ),
                ),
          getRouteVehicles: (input: { routeId: string }) =>
            overrides.vehiclesError !== undefined
              ? Effect.fail(overrides.vehiclesError)
              : Effect.succeed(overrides.vehicles?.get(`${input.routeId}`) ?? []),
          getUnassignedVehicles: () => Effect.succeed([]),
          refreshOnce: Effect.void,
        }),
      );

  const snapshotLayer = Layer.succeed(
    NearbySnapshotSource,
    NearbySnapshotSource.of({
      getSnapshot: (locale, requestCache) =>
        overrides.snapshotGetter?.(locale, requestCache) ??
        (overrides.snapshotFails
          ? (Effect.fail(new Error("snapshot outage")) as unknown as Effect.Effect<AgencySnapshot>)
          : Effect.succeed(overrides.snapshot ?? emptySnapshot)),
    }),
  );

  const defaultsLayer = Layer.succeed(SurfaceAgencyDefaults, {
    ...ttcDefaultsValue,
    agencyId,
    timetable: overrides.timetable,
    ...(overrides.realtimeMaxSubrequestsWhenAlertsFetch === undefined
      ? {}
      : { realtimeMaxSubrequestsWhenAlertsFetch: overrides.realtimeMaxSubrequestsWhenAlertsFetch }),
  });

  return Layer.mergeAll(storeLayer, repoLayer, snapshotLayer, defaultsLayer);
}

async function getNearby(nearbyStops: readonly ProximateStopItem[], overrides?: StubOverrides) {
  const program = Effect.gen(function* () {
    const svc = yield* NearbyTransit;
    return yield* svc.getNearbyTransit({
      agencyId: overrides?.agencyId ?? "ttc",
      lat: 43.6709,
      lon: -79.3857,
      radius: 500,
    });
  }).pipe(
    Effect.provide(Layer.provide(NearbyTransitLive, makeLayers({ ...overrides, nearbyStops }))),
  );
  return Effect.runPromise(program);
}

async function getSaved(
  input: { favouriteRoutes: readonly string[]; lat?: number; lon?: number },
  overrides?: StubOverrides,
) {
  const program = Effect.gen(function* () {
    const svc = yield* NearbyTransit;
    return yield* svc.getSavedTransit({ agencyId: "ttc", ...input });
  }).pipe(Effect.provide(Layer.provide(NearbyTransitLive, makeLayers(overrides))));
  return Effect.runPromise(program);
}

async function getTracking(
  routeId: string,
  directionId: number,
  overrides?: StubOverrides,
  locale?: UiLocale,
) {
  const program = Effect.gen(function* () {
    const svc = yield* NearbyTransit;
    return yield* svc.getRouteTracking({ agencyId: "ttc", routeId, directionId, locale });
  }).pipe(Effect.provide(Layer.provide(NearbyTransitLive, makeLayers(overrides))));
  return Effect.runPromise(program);
}

const item = (stop: SurfaceStop, distanceMeters: number): ProximateStopItem => ({
  stop,
  distanceMeters,
  walkingMinutes: Math.max(1, Math.ceil(distanceMeters / 80)),
});

describe("NearbyTransit grouping (ported from the former arrival-assembly service)", () => {
  it("names each direction by its own departures, not the route's soonest", async () => {
    const stop = makeStop("hub", 43.6709, ["97"]);
    const [route] = await getNearby([item(stop, 10)], {
      arrivals: new Map([
        [
          "hub",
          [
            makePrediction("hub", 1, NOW + 20 * 60_000, undefined, "Baltimore"),
            makePrediction("hub", 0, NOW + 130 * 60_000, undefined, "New York"),
          ],
        ],
      ]),
    });

    expect(route?.directions?.map(({ headsign }) => headsign)).toEqual(["New York", "Baltimore"]);
  });

  it("names no place for a departure whose direction nothing states", async () => {
    const stop = makeStop("hub", 43.6709, ["97"]);
    const [route] = await getNearby([item(stop, 10)], {
      details: new Map([["97:0", Option.some(makeDetails(0, [stop]))]]),
      arrivals: new Map([
        [
          "hub",
          [
            {
              ...makePrediction("hub", 0, NOW + 60_000),
              directionInferred: true,
              directionUnknown: true,
            },
          ],
        ],
      ]),
    });

    expect(route!.directions![0]).toMatchObject({ headsign: "", label: "", destination: "" });
  });

  it("keeps a bus whose direction number nothing explains, apart and unnamed", async () => {
    const stop = makeStop("hub", 43.6709, ["97"]);
    const [route] = await getNearby([item(stop, 10)], {
      details: new Map([["97:0", Option.some(makeDetails(0, [stop]))]]),
      arrivals: new Map([["hub", [makePrediction("hub", 14, NOW + 60_000)]]]),
    });

    expect(route!.directions!.find((row) => row.arrivals.length > 0)).toMatchObject({
      arrivals: [NOW + 60_000],
      headsign: "",
      label: "",
      destination: "",
    });
  });

  it("tells timetable times from live ones without moving either", async () => {
    const stop = makeStop("hub", 43.6709, ["97"]);
    const at = (minutes: number) => NOW + minutes * 60_000;
    const read = async (timetabled: readonly number[]) => {
      const [route] = await getNearby([item(stop, 10)], {
        arrivals: new Map([
          [
            "hub",
            [
              { ...makePrediction("hub", 0, at(0), undefined, "Elm Falls"), isDelayed: true },
              ...[10, 31, 45].map((minutes) => ({
                ...makePrediction(
                  "hub",
                  0,
                  at(minutes),
                  undefined,
                  minutes === 31 ? "Steeles Ave" : "Elm Falls",
                ),
                ...(timetabled.includes(minutes) ? { isTimetabled: true } : {}),
                ...(minutes === 45 ? { isRealtime: false } : {}),
              })),
            ],
          ],
        ]),
      });
      return route!;
    };

    // The source says 45 isn't live, without calling it a timetable time.
    const before = await read([31]);
    const [direction] = before.directions!;
    expect(direction).toMatchObject({
      arrivals: [at(10), at(31), at(45)],
      timetabledTimes: [at(31), at(45)],
      hasDelayed: true,
      destinations: [
        {
          destination: "Elm Falls",
          arrivals: [at(10), at(45)],
          timetabledTimes: [at(45)],
          hasDelayed: true,
        },
        { destination: "Steeles Ave", arrivals: [at(31)], timetabledTimes: [at(31)] },
      ],
    });

    const after = await read([]);
    expect(after.directions![0]!.arrivals).toEqual(direction!.arrivals);
    expect(routeArrivalEqual(before, after)).toBe(false);
  });

  it.each<[string, readonly (string | undefined)[], readonly [string, number][] | undefined]>([
    [
      "two places",
      ["Elm Falls", "Steeles Ave", "Elm Falls"],
      [
        ["Elm Falls", 2],
        ["Steeles Ave", 1],
      ],
    ],
    ["one place that isn't the direction's", ["Elm Falls"], [["Elm Falls", 1]]],
    ["the direction's place beside an unsigned departure", ["Steeles Ave", undefined], undefined],
    ["a longer name of the direction's place", ["Steeles Ave Loop"], undefined],
    ["nowhere, because there are none", [], undefined],
  ])("groups one direction's departures signed for %s", async (_, signs, expected) => {
    const stop = makeStop("hub", 43.6709, ["97"]);
    const [route] = await getNearby([item(stop, 10)], {
      details: new Map([["97:0", Option.some(makeDetails(0, [stop]))]]),
      arrivals: new Map([
        [
          "hub",
          signs.map((sign, index) =>
            makePrediction("hub", 0, NOW + (index + 1) * 20 * 60_000, undefined, sign),
          ),
        ],
      ]),
    });

    const [direction] = route!.directions!;
    expect(
      direction?.destinations?.map(({ destination, arrivals }) => [destination, arrivals.length]),
    ).toEqual(expected);
    expect(direction?.arrivals).toHaveLength(signs.length);
  });

  it("drops a bus route's terminating direction while keeping the turnaround departure", async () => {
    const terminal = makeStop("terminal", 43.6709, ["97"]);
    const adjacent = makeStop("adjacent", 43.6719, ["97"]);
    const details = new Map([
      ["97:0", Option.some(makeDetails(0, [adjacent, terminal]))],
      ["97:1", Option.some(makeDetails(1, [terminal, adjacent]))],
    ]);
    const terminatingArrival = makePrediction(terminal.id, 0, NOW + 60_000);
    const turnaroundDeparture = makePrediction(terminal.id, 1, NOW + 120_000);

    const results = await getNearby([item(terminal, 100)], {
      details,
      tripTerminals: new Map([
        [terminatingArrival.tripId, { stopId: terminal.id, stopSequence: 12 }],
        [turnaroundDeparture.tripId, { stopId: adjacent.id, stopSequence: 20 }],
      ]),
      arrivals: new Map([[terminal.id, [terminatingArrival, turnaroundDeparture]]]),
      vehicles: new Map([
        [
          "97",
          [
            {
              vehicleId: "bus-terminating",
              routeId: "97",
              directionId: 0,
              latitude: adjacent.lat,
              longitude: adjacent.lon,
              currentStopSequence: 1,
              timestamp: NOW,
            },
          ],
        ],
      ]),
    });

    expect(results[0]?.directions?.map((direction) => direction.directionId)).toEqual([1]);
    expect(results[0]?.directions?.[0]?.arrivals).toEqual([turnaroundDeparture.predictedTime]);
  });

  it("keeps an unsigned loop at its hub when no departure is due, without a guessed time", async () => {
    const hub = makeStop("hub", 43.6709, ["97"]);
    const far = makeStop("far", 43.6809, ["97"]);
    const details = makeDetails(0, [hub, far, hub]);
    const parked = {
      vehicleId: "bus",
      routeId: "97",
      directionId: 0,
      latitude: hub.lat,
      longitude: hub.lon,
      timestamp: NOW,
    };

    const results = await getNearby([item(hub, 100)], {
      details: new Map([
        ["97:0", Option.some({ ...details, shape: { ...details.shape, headsign: "" } })],
      ]),
      vehicles: new Map([["97", [parked]]]),
    });

    expect(results[0]?.directions).toEqual([
      expect.objectContaining({ label: "Loop", generatedLabel: "loop", arrivals: [] }),
    ]);
  });

  it("drops a detoured trip's renumbered copy of its final call", async () => {
    const start = makeStop("start", 43.67, ["97"]);
    const mid = makeStop("mid", 43.6709, ["97"]);
    const end = makeStop("end", 43.68, ["97"]);
    const copies = [62, 61].map((sequence) =>
      makePrediction(mid.id, 0, NOW + 120_000, "trip", undefined, "97", sequence),
    );
    const [result] = await getNearby([item(mid, 100)], {
      details: new Map([["97:0", Option.some(makeDetails(0, [start, mid, end]))]]),
      arrivals: new Map([[mid.id, copies]]),
      tripTerminals: new Map([["trip", { stopId: mid.id, stopSequence: 62 }]]),
    });
    expect(result?.directions?.flatMap((direction) => direction.arrivals) ?? []).toEqual([]);
  });

  it.each(["single", "unattributed"] as const)(
    "keeps unknown inferred trips in a $0 feed",
    async (mode) => {
      const stop = makeStop("mid", 43.6709, ["97"]);
      const prediction = {
        ...makePrediction(stop.id, 0, NOW + 60_000, "unknown"),
        directionInferred: true as const,
      };
      const secondPrediction = {
        ...prediction,
        tripId: "known",
        predictedTime: NOW + 120_000,
        directionId: 1,
      };
      const [result] = await getNearby([item(stop, 100)], {
        details: new Map([["97:0", Option.some(makeDetails(0, [stop]))]]),
        arrivals: new Map([
          [stop.id, mode !== "single" ? [prediction, secondPrediction] : [prediction]],
        ]),
        tripDirections: new Map(),
        tripTerminals: new Map(),
      });
      expect(result.directions?.flatMap(({ arrivals }) => arrivals)).toEqual(
        mode !== "single"
          ? [prediction.predictedTime, secondPrediction.predictedTime]
          : [prediction.predictedTime],
      );
    },
  );

  it("merges stops served by the same route into one result anchored at the closest stop", async () => {
    const near = makeStop("s-near", 43.6709, ["97"]);
    const far = makeStop("s-far", 43.672, ["97"]);
    const results = await getNearby([item(near, 100), item(far, 250)], {
      routes: new Map([["97", route97]]),
    });
    expect(results.length).toBe(1);
    expect(results[0].routeId).toBe("97");
    expect(results[0].stopId).toBe("s-near");
    expect(results[0].directions?.map((d) => d.directionId)).toEqual([0, 1]);
  });

  it("reads the gate with a departure coming up, and the nearest when the timetable fails", async () => {
    const gates = ["g1", "g2", "g3", "g4"].map((id) => makeStop(id, 43.6709, ["97"]));
    const due = NOW + 600_000;
    const late = NOW - 2 * 3_600_000;
    const call = (stopId: string, time: number) => ({
      tripId: stopId,
      routeId: "97",
      stopId,
      stopSequence: 1,
      time,
      first: true,
      boardable: true,
    });
    const read = async (
      callsAt: NonNullable<AgencyOperationalDefaults["timetable"]>["callsAt"],
      isSaved = false,
    ) => {
      const asked: RealtimeFetchOptions[] = [];
      const overrides: StubOverrides = {
        routes: new Map([["97", route97]]),
        timetable: { callsAt },
        realtimeSource: {
          fetchRealtime: (_topology, options) => {
            asked.push(options!);
            return Effect.succeed(realtimeSnapshot("ttc", [makePrediction("g4", 0, due)]));
          },
        },
      };
      const across = makeStop("across-town", 43.7, ["97"]);
      const [card] = isSaved
        ? await getSaved(
            { favouriteRoutes: ["97"], lat: 43.6709, lon: -79.3857 },
            { ...overrides, stopsForRoutes: [across, ...gates] },
          )
        : await getNearby(
            gates.map((gate, index) => item(gate, 100 + index)),
            overrides,
          );
      return { stops: [...asked[0]!.stopIdsByRoute!.get("97")!], card };
    };

    const chosen = await read(() => Effect.succeed([call("g3", late), call("g4", due)]));
    expect(chosen.stops).toEqual(["g1", "g3", "g4"]);
    expect(chosen.card).toMatchObject({ stopId: "g4", arrivals: [due] });
    const saved = await read(() => Effect.succeed([call("g4", due)]), true);
    expect(saved.stops).toEqual(["g1", "g4"]);
    expect(saved.card).toMatchObject({ stopId: "g4", arrivals: [due] });
    const elsewhere = await read(() => Effect.succeed([call("across-town", due)]), true);
    expect(elsewhere.stops).toEqual(["g1", "g2"]);
    const unknown = await read(() => Effect.fail(new Error("no timetable")));
    expect(unknown.stops).toEqual(["g1", "g2", "g3"]);
  });

  it("keeps ignoring a stale membership whose only prediction is for another route", async () => {
    const stale = makeStop("stale", 43.6709, ["97"]);
    const actual = makeStop("actual", 43.672, ["97"]);
    const details = new Map([
      ["97:0", Option.some(makeDetails(0, [actual]))],
      ["97:1", Option.some(makeDetails(1, [actual]))],
    ]);

    const results = await getNearby([item(stale, 100), item(actual, 250)], {
      details,
      arrivals: new Map([
        [stale.id, [makePrediction(stale.id, 0, NOW + 120_000, "other-trip", undefined, "10")]],
      ]),
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.stopId).toBe(actual.id);
  });

  it("keeps the route card when live vehicle fallback fails", async () => {
    const near = makeStop("s-near", 43.6709, ["97"]);
    const details = new Map([
      ["97:0", Option.some(makeDetails(0, [near]))],
      ["97:1", Option.some(makeDetails(1, [near]))],
    ]);

    const results = await getNearby([item(near, 100)], {
      routes: new Map([["97", route97]]),
      details,
      vehiclesError: new Error("vehicle feed unavailable"),
    });

    expect(results).toHaveLength(1);
    expect(results[0].directions?.map((direction) => direction.arrivals)).toEqual([[], []]);
    expect(results[0].arrivalsStale).toBe(true);
  });
});

describe("NearbyTransit freshness windowing", () => {
  const stop = makeStop("s-near", 43.6709, ["97"]);
  const nearItem = item(stop, 100);

  it("keeps a held departure past the window until the train leaves the stop", async () => {
    const held = (currentStopSequence: number, latitude: number) => ({
      ...makePrediction("s-near", 0, NOW - 240_000),
      stopSequence: 5,
      departureHold: {
        graceMs: 300_000,
        fix: { currentStopSequence, latitude, longitude: stop.lon, timestamp: NOW },
      },
    });
    for (const [prediction, expected] of [
      [held(5, stop.lat + 0.05), [NOW - 240_000]],
      [held(6, stop.lat + 0.05), []],
    ] as const) {
      const results = await getNearby([nearItem], {
        arrivals: new Map([["s-near", [prediction]]]),
      });
      const dir0 = results[0].directions?.find((d) => d.directionId === 0);
      expect(dir0?.arrivals).toEqual(expected);
    }
  });
});

describe("NearbyTransit shouldReplace anchoring", () => {
  it("a closer stop with predictions displaces a farther stop's entry", async () => {
    const far = makeStop("s-far", 43.672, ["97"]);
    const near = makeStop("s-near", 43.6709, ["97"]);
    const results = await getNearby([item(far, 250), item(near, 100)], {
      arrivals: new Map([
        ["s-near", [makePrediction("s-near", 0, NOW + 120_000)]],
        ["s-far", [makePrediction("s-far", 0, NOW + 30_000)]],
      ]),
    });
    const dir0 = results[0].directions?.find((d) => d.directionId === 0);
    expect(dir0?.stopId).toBe("s-near");
  });

  it("a farther stop WITH predictions replaces a closer stop's empty entry", async () => {
    const far = makeStop("s-far", 43.672, ["97"]);
    const near = makeStop("s-near", 43.6709, ["97"]);
    const results = await getNearby([item(near, 100), item(far, 250)], {
      arrivals: new Map([["s-far", [makePrediction("s-far", 0, NOW + 10_000)]]]),
    });
    const dir0 = results[0].directions?.find((d) => d.directionId === 0);
    expect(dir0?.stopId).toBe("s-far");
    expect(dir0?.arrivals).toEqual([NOW + 10_000]);
  });
});

describe("NearbyTransit feed-degradation threading (single arrivalsStale fold)", () => {
  const near = makeStop("s-near", 43.6709, ["97"]);

  it("stamps arrivalsStale onto cards while the protobuf feed is degraded", async () => {
    const results = await getNearby([item(near, 100)], {
      routes: new Map([["97", route97]]),
      arrivalsStale: true,
    });
    expect(results.length).toBe(1);
    expect(results[0].arrivalsStale).toBe(true);
  });

  it("leaves arrivalsStale unset when the feed is healthy", async () => {
    const results = await getNearby([item(near, 100)], {
      routes: new Map([["97", route97]]),
    });
    expect(results[0].arrivalsStale).toBeUndefined();
  });

  it("marks cards stale when a live realtime snapshot reports a partial feed set", async () => {
    const sampleId = "fictional-transit";
    const partialSource: RealtimeSource = {
      fetchRealtime: () =>
        Effect.succeed({
          agencyId: sampleId,
          updatedAt: NOW,
          vehicles: [],
          arrivals: [],
          partial: true,
        }),
    };
    const results = await getNearby([item(near, 100)], {
      agencyId: sampleId,
      routes: new Map([["97", route97]]),
      realtimeSource: partialSource,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.arrivalsStale).toBe(true);
  });

  it("stamps arrivalsStale and retains topology when snapshot service fails", async () => {
    const results = await getNearby([item(near, 100)], {
      routes: new Map([["97", route97]]),
      snapshotFails: true,
    });
    expect(results.length).toBe(1);
    expect(results[0].routeId).toBe("97");
    expect(results[0].arrivalsStale).toBe(true);
    expect(results[0].alerts).toEqual([]);
  });
});

describe("NearbyTransit with a slow alert read", () => {
  it("shows departures as unread for alerts, then the alerts once the same read ends", async () => {
    const stop = makeStop("s-near", 43.6709, ["97"]);
    let finish!: (snapshot: AgencySnapshot) => void;
    const slow = new Promise<AgencySnapshot>((resolve) => {
      finish = resolve;
    });
    const snapshotGetter = vi.fn(() => Effect.promise(() => slow));
    const layer = Layer.provide(
      NearbyTransitLive,
      makeLayers({
        routes: new Map([["97", route97]]),
        nearbyStops: [item(stop, 100)],
        snapshotGetter,
      }),
    );
    const reads = Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* NearbyTransit;
        const read = service.getNearbyTransit({ agencyId: "ttc", lat: 43.6709, lon: -79.3857 });
        const beforeAlerts = yield* read;
        finish({
          ...emptySnapshot,
          alerts: [makeAgencyAlert({ id: "closed", title: "97 Yonge" })],
        });
        yield* Effect.sleep(1);
        return [beforeAlerts, yield* read] as const;
      }).pipe(Effect.provide(layer)),
    );
    await vi.advanceTimersByTimeAsync(ALERT_GRACE_MS + 1);
    const [first, second] = await reads;

    expect(first[0]).toMatchObject({ routeId: "97", alerts: [], arrivalsStale: true });
    expect(second[0]?.alerts).toHaveLength(1);
    expect(second[0]?.arrivalsStale).toBeUndefined();
    expect(snapshotGetter).toHaveBeenCalledTimes(1);
  });
});

describe("NearbyTransit failure handling", () => {
  it("retains the route card and marks it stale when a realtime stop lookup fails", async () => {
    const stop = makeStop("s-near", 43.6709, ["97"]);

    const results = await getNearby([item(stop, 100)], {
      routes: new Map([["97", route97]]),
      arrivalsError: new Error("realtime outage"),
    });

    expect(results).toHaveLength(1);
    expect(results[0].routeId).toBe("97");
    expect(results[0].arrivals).toEqual([]);
    expect(results[0].arrivalsStale).toBe(true);
  });
});

describe("NearbyRealtimeState realtime snapshot reuse", () => {
  it("reuses one resolved feed read across stop and vehicle lookups", async () => {
    const snapshot: RealtimeSnapshot = {
      agencyId: "ttc",
      updatedAt: NOW,
      vehicles: [],
      arrivals: [makePrediction("stop-a", 0, NOW + 60_000)],
    };
    const fetchRealtime = vi.fn(() => Effect.succeed(snapshot));
    const source = { fetchRealtime };
    const layer = createRealtimeCacheLayer(
      {},
      {
        realtimeByAgencyId: new Map([["ttc", source]]),
      },
    );

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* NearbyRealtimeState;
        return yield* Effect.all(
          [
            repository.getStopArrivals({ agencyId: "ttc", stopId: "stop-a", routeId: "97" }),
            repository.getStopArrivals({ agencyId: "ttc", stopId: "stop-b", routeId: "97" }),
            repository.getRouteVehicles({ agencyId: "ttc", routeId: "97" }),
          ],
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(fetchRealtime).toHaveBeenCalledTimes(1);
    expect(results[0]).toHaveLength(1);
    expect(results[1]).toEqual([]);
    expect(results[2]).toEqual([]);
  });
});

describe("NearbyTransit selection→fetch→fuse→stale integration (bbox fuse)", () => {
  it("rejects when the storage data store fails — DB failure propagates", async () => {
    const failingStoreLayer = Layer.succeed(
      SurfaceDataStore,
      SurfaceDataStore.of({
        findNearbyStops: () => Effect.fail(new Error("db down")),
        getTripTerminals: () => Effect.succeed(new Map()),
        getDirectionsForTrips: () => Effect.succeed(new Map<string, number>()),
        getRouteDirectionIds: () => Effect.fail(new Error("db down")),
        getRouteDetails: () => Effect.fail(new Error("db down")),
        getRoute: () => Effect.fail(new Error("db down")),
        getAllRoutes: () => Effect.fail(new Error("db down")),
        getStopsForRoutes: () => Effect.fail(new Error("db down")),
        getStopsByIds: () => Effect.fail(new Error("db down")),
      }),
    );
    const program = Effect.gen(function* () {
      const svc = yield* NearbyTransit;
      return yield* svc.getNearbyTransit({ agencyId: "ttc", lat: 43.67, lon: -79.38, radius: 500 });
    }).pipe(
      Effect.provide(
        Layer.provide(
          NearbyTransitLive,
          Layer.mergeAll(
            failingStoreLayer,
            Layer.succeed(
              NearbyRealtimeState,
              NearbyRealtimeState.of({
                getState: Effect.succeed({
                  generatedAt: NOW,
                  feedTimestamp: NOW,
                  stopArrivals: new Map(),
                  activeTripCount: 0,
                  etags: {},
                }),
                isArrivalsStale: Effect.succeed(false),
                getRealtimeSnapshot: (agencyId: string) =>
                  Effect.succeed(emptyRealtimeSnapshot(agencyId)),
                getStopArrivals: () => Effect.succeed([]),
                getRouteVehicles: () => Effect.succeed([]),
                getUnassignedVehicles: () => Effect.succeed([]),
                refreshOnce: Effect.void,
              }),
            ),
            Layer.succeed(
              NearbySnapshotSource,
              NearbySnapshotSource.of({ getSnapshot: Effect.succeed(emptySnapshot) }),
            ),
            ttcDefaults,
          ),
        ),
      ),
    );
    await expect(Effect.runPromise(program)).rejects.toThrow("db down");
  });
});

describe("NearbyTransit route alert and fallback paths", () => {
  it("keeps route stop scopes on the reversed-direction and raw-stop fallback paths", async () => {
    const requested: (RealtimeFetchOptions | undefined)[] = [];
    const source: RealtimeSource = {
      fetchRealtime: (_topology, options) => {
        requested.push(options);
        return Effect.succeed(emptyRealtimeSnapshot("ttc"));
      },
    };
    const oppositeDirection = makeDetails(
      1,
      ["c", "b", "a"].map((id) => makeStop(id, 43.67, ["97"])),
    );
    await getTracking("97", 0, {
      realtimeSource: source,
      routes: new Map([["97", route97]]),
      details: new Map([["97:1", Option.some(oppositeDirection)]]),
    });
    await getTracking("97", 0, {
      realtimeSource: source,
      routes: new Map([["97", route97]]),
      stopsForRoutes: [makeStop("raw-1", 43.67, ["97"]), makeStop("raw-2", 43.68, ["97"])],
    });

    expect(requested).toHaveLength(2);
    expect([...(requested[0]?.stopIdsByRoute?.get("97") ?? [])].sort()).toEqual(["a", "b", "c"]);
    expect([...(requested[1]?.stopIdsByRoute?.get("97") ?? [])].sort()).toEqual(["raw-1", "raw-2"]);
  });

  const serverAlert = makeAgencyAlert({
    id: "alert_97_closed",
    title: "97 Yonge: Service suspended",
    mergedAlertIds: ["alert_97_copy"],
    severeCopies: [{ kind: "suspension", scope: "route", title: "97 Yonge: Service suspended" }],
  });
  const surfaceOptions: StubOverrides = {
    routes: new Map([["97", route97]]),
    snapshot: { ...emptySnapshot, alerts: [serverAlert] },
  };
  const surfaceStops = [item(makeStop("s-97", 43.6709, ["97"]), 100)];

  it.each([
    ["nearby", () => getNearby(surfaceStops, surfaceOptions)],
    [
      "saved",
      () =>
        getSaved(
          { favouriteRoutes: ["97"], lat: 43.6709, lon: -79.3857 },
          { ...surfaceOptions, stopsForRoutes: surfaceStops.map(({ stop }) => stop) },
        ),
    ],
  ])("keeps server-only alert fields off the %s result", async (_, read) => {
    const payload = JSON.stringify(await read());

    expect(payload).toContain("alert_97_closed");
    expect(payload).not.toContain("severeCopies");
    expect(payload).not.toContain("mergedAlertIds");
  });

  it("resolves route tracking with empty alerts when the snapshot fails", async () => {
    const result = await getTracking("97", 0, {
      routes: new Map([["97", route97]]),
      snapshotFails: true,
    });

    expect(Option.isSome(result)).toBe(true);
    const tracking = Option.getOrThrow(result);
    expect(tracking.route.id).toBe("97");
    expect(tracking.alerts).toEqual([]);
  });
});

describe("NearbyTransit getRouteTracking direction-label delegation (single resolve site)", () => {
  const stubDetails = (directionId: number): RouteDetails => ({
    route: {
      id: "97",
      shortName: "97",
      longName: "Yonge",
      routeType: "bus",
      color: "#DA251D",
      textColor: "#FFFFFF",
    },
    shape: {
      id: `97_${directionId}_stub`,
      routeId: "97",
      directionId,
      headsign:
        directionId === 0 ? "North — 97 Yonge to Steeles Ave" : "South — 97 Yonge to Queens Quay",
      polyline: "",
      minLat: 43.64,
      maxLat: 43.795,
      minLon: -79.42,
      maxLon: -79.37,
      pointCount: 2,
    },
    stops: [],
  });

  it("returns static tracking data when the vehicle feed is unavailable", async () => {
    const result = await getTracking("97", 0, {
      details: new Map([["97:0", Option.some(stubDetails(0))]]),
      vehiclesError: new Error("GO API key unavailable"),
    });

    expect(Option.isSome(result)).toBe(true);
    const tracking = Option.getOrThrow(result);
    expect(tracking.stops).toEqual([]);
    expect(tracking.vehicles).toEqual([]);
  });

  it("returns Option.none for unknown route", async () => {
    const result = await getTracking("does-not-exist", 0);
    expect(Option.isNone(result)).toBe(true);
  });
});

describe("NearbyTransit agency-scoped isolation", () => {
  const makeAgencyIsolationLayer = (agencyId: string, predictedTime: number) => {
    const stop = makeStop("shared", 43.67, ["1"]);
    const route: SurfaceRoute = {
      id: "1",
      shortName: "1",
      longName: "One",
      routeType: "bus",
      color: "#000",
      textColor: "#fff",
    };
    const arrival = { ...makePrediction("shared", 0, predictedTime), routeId: "1" };

    const storeLayer = Layer.succeed(
      SurfaceDataStore,
      SurfaceDataStore.of({
        getRoute: (routeId) => Effect.succeed(routeId === "1" ? Option.some(route) : Option.none()),
        getTripTerminals: () => Effect.succeed(new Map()),
        getDirectionsForTrips: () => Effect.succeed(new Map<string, number>()),
        getRouteDirectionIds: () => Effect.succeed([0]),
        getRouteDetails: () => Effect.succeed(Option.none()),
        getAllRoutes: () => Effect.succeed([route]),
        getStopsForRoutes: () => Effect.succeed([stop]),
        getStopsByIds: () => Effect.succeed([]),
        findNearbyStops: () => Effect.succeed([item(stop, 50)]),
      }),
    );

    const repositoryLayer = Layer.succeed(
      NearbyRealtimeState,
      NearbyRealtimeState.of({
        getState: Effect.succeed({
          generatedAt: NOW,
          feedTimestamp: NOW,
          stopArrivals: new Map([["shared", [arrival]]]),
          activeTripCount: 1,
          etags: {},
        }),
        isArrivalsStale: Effect.succeed(false),
        getRealtimeSnapshot: (requestedAgencyId: string) =>
          Effect.succeed(emptyRealtimeSnapshot(requestedAgencyId)),
        getStopArrivals: (input: { agencyId: string; stopId: string }) =>
          input.agencyId === agencyId
            ? Effect.succeed(input.stopId === "shared" ? [arrival] : [])
            : Effect.fail(new Error(`wrong repository for ${input.agencyId}`)),
        getRouteVehicles: () => Effect.succeed([]),
        getUnassignedVehicles: () => Effect.succeed([]),
        refreshOnce: Effect.void,
      }),
    );

    const snapshotLayer = Layer.succeed(
      NearbySnapshotSource,
      NearbySnapshotSource.of({
        getSnapshot: Effect.succeed({ ...emptySnapshot, agencyId }),
      }),
    );
    const defaultsLayer = Layer.succeed(SurfaceAgencyDefaults, {
      agencyId,
      focus: { lat: 43.67, lon: -79.3857 },
      fallbackBounds: { minLat: 43.5, maxLat: 44, minLon: -80, maxLon: -79 },
    });

    return Layer.provide(
      NearbyTransitLive,
      Layer.mergeAll(storeLayer, repositoryLayer, snapshotLayer, defaultsLayer),
    );
  };

  const getAgencyArrivals = (agencyId: string, predictedTime: number) => {
    const program = Effect.gen(function* () {
      const service = yield* NearbyTransit;
      return yield* service.getNearbyTransit({
        agencyId,
        lat: 43.67,
        lon: -79.3857,
        radius: 500,
      });
    }).pipe(Effect.provide(makeAgencyIsolationLayer(agencyId, predictedTime)));
    return Effect.runPromise(program);
  };

  it("keeps arrivals isolated when two agencies use separate request, layer, and repository paths", async () => {
    const ttcResults = await getAgencyArrivals("ttc", NOW + 60_000);
    const goResults = await getAgencyArrivals("go", NOW + 120_000);

    expect(ttcResults).toHaveLength(1);
    expect(ttcResults[0].agencyId).toBe("ttc");
    expect(ttcResults[0].arrivals).toEqual([NOW + 60_000]);
    expect(goResults).toHaveLength(1);
    expect(goResults[0].agencyId).toBe("go");
    expect(goResults[0].arrivals).toEqual([NOW + 120_000]);
  });
});

it("selects the stops within the radius, nearest first, with the walk to each", () => {
  const stops = [43.66, 43.655, 43.651].map((lat) => makeStop(String(lat), lat, []));

  const nearby = filterNearbyStops(stops, 43.65, makeStop("rider", 43.65, []).lon, 700);

  expect(nearby).toMatchObject([
    { stop: { id: "43.651" }, walkingMinutes: 2 },
    { stop: { id: "43.655" }, walkingMinutes: 7 },
  ]);
});
