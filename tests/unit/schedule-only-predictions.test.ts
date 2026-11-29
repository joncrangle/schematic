import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopRequest,
} from "~/domain/surface/scheduledStopTimes";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeFloat,
  encodeMessage,
  encodeSignedVarintField,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_800_000_000_000;
const NOW_SEC = NOW / 1000;
const STOP = "platform-hub";

interface Call {
  /** Doubles as the route id, so each surviving trip is visible as its own line. */
  readonly trip: string;
  /** Predicted departure, seconds from now; absent publishes a delay-only event. */
  readonly predicted?: number;
  /** Static departure, seconds from now; absent leaves the trip out of the timetable. */
  readonly scheduled?: number;
  readonly delay?: number;
  /** `StopTimeEvent.scheduled_time`, seconds from now. */
  readonly published?: number;
}

const CALLS: readonly Call[] = [
  { trip: "tracked", predicted: 120, scheduled: 120, delay: 0 },
  { trip: "echo", predicted: 240, scheduled: 240, delay: 0 },
  { trip: "silent", predicted: 360, scheduled: 360 },
  { trip: "near", predicted: 500, scheduled: 480, delay: 0 },
  { trip: "late", predicted: 600, scheduled: 600, delay: 90 },
  { trip: "early", predicted: 720, scheduled: 720, delay: -60 },
  { trip: "moved", predicted: 900, scheduled: 840, delay: 0 },
  { trip: "unlisted", predicted: 960 },
];
const ALL = CALLS.map((call) => call.trip);
const LIVE = ["early", "late", "moved", "tracked", "unlisted"];
const UNTRACKED_LIVE = ["early", "late", "moved", "unlisted"];

function tripFeed(calls: readonly Call[]): Uint8Array {
  return encodeFeed(
    NOW_SEC,
    calls.map(({ trip, predicted, delay, published }) => {
      const event = concatBuffers(
        ...(delay === undefined ? [] : [encodeSignedVarintField(1, delay)]),
        ...(predicted === undefined ? [] : [encodeVarintField(2, NOW_SEC + predicted)]),
        ...(published === undefined ? [] : [encodeVarintField(4, NOW_SEC + published)]),
      );
      const update = concatBuffers(
        encodeMessage(1, concatBuffers(encodeString(1, trip), encodeString(5, trip))),
        encodeMessage(
          2,
          concatBuffers(encodeVarintField(1, 1), encodeMessage(3, event), encodeString(4, STOP)),
        ),
      );
      return encodeMessage(2, concatBuffers(encodeString(1, trip), encodeMessage(3, update)));
    }),
  );
}

function vehicleFeed(trip: string, ageSeconds: number): Uint8Array {
  const vehicle = concatBuffers(
    encodeMessage(1, concatBuffers(encodeString(1, trip), encodeString(5, trip))),
    encodeMessage(2, concatBuffers(encodeFloat(1, 43.5), encodeFloat(2, -79.5))),
    encodeVarintField(5, NOW_SEC - ageSeconds),
    encodeMessage(8, encodeString(1, "bus-1")),
  );
  return encodeFeed(NOW_SEC, [
    encodeMessage(2, concatBuffers(encodeString(1, "v1"), encodeMessage(4, vehicle))),
  ]);
}

function timetable(calls: readonly Call[]): ScheduledStopLookup {
  return (requests: readonly ScheduledStopRequest[]) =>
    Effect.succeed(
      new Map(
        requests.flatMap((request) => {
          const scheduled = calls.find((call) => call.trip === request.tripId)?.scheduled;
          return scheduled === undefined
            ? []
            : [
                [
                  scheduledStopKey(request),
                  { stopId: STOP, departureTime: NOW + scheduled * 1000 },
                ] as const,
              ];
        }),
      ),
    );
}

interface Scenario {
  readonly calls?: readonly Call[];
  readonly optIn?: boolean;
  readonly vehicles?: "fresh" | "stale" | "unavailable";
  readonly lookup?: ScheduledStopLookup | "absent";
  readonly staticWithDelay?: true;
}

function setup(scenario: Scenario) {
  const calls = scenario.calls ?? CALLS;
  const requested: string[] = [];
  const feeds: readonly RealtimeFeedConfig[] = [
    { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
    {
      kind: "trip_updates",
      url: "https://example.test/trips",
      format: "protobuf",
      ...(scenario.optIn === false ? {} : { scheduleOnlyPredictions: "drop" as const }),
      ...(scenario.staticWithDelay ? { predictionTimeSource: "static-with-delay" as const } : {}),
    },
  ];
  const fetch = (async (url: string) => {
    requested.push(url);
    if (url.endsWith("/trips")) return new Response(new Uint8Array(tripFeed(calls)));
    if (scenario.vehicles === "unavailable") return new Response("down", { status: 503 });
    return new Response(
      new Uint8Array(vehicleFeed("tracked", scenario.vehicles === "stale" ? 600 : 20)),
    );
  }) as typeof globalThis.fetch;
  return {
    requested,
    options: {
      agencyId: "sample",
      feeds,
      fetch,
      now: () => NOW,
      ...(scenario.lookup === "absent"
        ? {}
        : { getScheduledStopTimes: scenario.lookup ?? timetable(calls) }),
    },
  };
}

const paths = {
  "station departures": async (scenario: Scenario) => {
    const { options, requested } = setup(scenario);
    const [station] = makeStationSchematic(["Hub"]).stationIndex!;
    const source = createGenericStationsSource({
      ...options,
      stations: [{ ...station!, lines: ALL }],
      splitByLine: true,
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const trips = cards.filter((card) => card.arrivals.length > 0).flatMap((card) => card.lineIds);
    return { trips: trips.sort(), requested };
  },
  "interchange departures": async (scenario: Scenario) => {
    const { options, requested } = setup(scenario);
    const cards = await Effect.runPromise(
      fetchFeedStationDepartures(
        { agencyId: "sample", stationId: "hub", stationName: "Hub", stopIds: [STOP] },
        {
          ...options,
          provider: makeTestProvider({ realtime: { feeds: [...options.feeds] } }),
          store: buildDataStoreService({
            stops: [{ id: STOP, name: "Hub", lat: 43.5, lon: -79.5, wheelchair: 1, routes: ALL }],
            routes: ALL.map((id) => ({
              id,
              shortName: id,
              longName: id,
              routeType: "bus" as const,
              color: "123456",
              textColor: "FFFFFF",
            })),
            shapes: [],
            routeStops: [],
          }),
          identities: {
            hasTripIdentities: false,
            getRoutesForTrips: () => Effect.succeed(new Map()),
          },
        },
      ),
    );
    const trips = cards.filter((card) => card.arrivals.length > 0).flatMap((card) => card.lineIds);
    return { trips: trips.sort(), requested };
  },
  "nearby route departures": async (scenario: Scenario) => {
    const { options, requested } = setup(scenario);
    const source = createGenericGtfsRealtimeSource(options);
    const snapshot = await Effect.runPromise(
      source.fetchRealtime(
        { agencyId: "sample", generatedAt: NOW, routes: [] },
        { stopIds: new Set([STOP]), routeIds: new Set(ALL) },
      ),
    );
    return { trips: snapshot.arrivals.map((arrival) => arrival.tripId).sort(), requested };
  },
};

describe.each(Object.entries(paths))("schedule-only predictions in %s", (_path, departures) => {
  it("drops delay-free timetable repeats only on trips no vehicle is tracking", async () => {
    expect((await departures({})).trips).toEqual(LIVE);
  });

  it.each(["unavailable", "stale"] as const)(
    "treats every trip as untracked when the vehicle feed is %s",
    async (vehicles) => {
      expect((await departures({ vehicles })).trips).toEqual(UNTRACKED_LIVE);
    },
  );

  it("keeps every prediction on a feed that has not opted in", async () => {
    expect((await departures({ optIn: false })).trips).toEqual([...ALL].sort());
  });

  it("compares against the scheduled time the feed publishes without a timetable", async () => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 240, published: 240 },
      { trip: "moved", predicted: 900, published: 840, delay: 0 },
    ];
    expect((await departures({ calls, lookup: "absent" })).trips).toEqual(["moved"]);
  });

  it("drops a zero-delay event without a time on an untracked trip", async () => {
    const calls: readonly Call[] = [
      { trip: "tracked", scheduled: 120, delay: 0 },
      { trip: "echo", scheduled: 240, delay: 0 },
      { trip: "late", scheduled: 600, delay: 90 },
    ];
    expect((await departures({ calls, staticWithDelay: true })).trips).toEqual(["late", "tracked"]);
  });
});
