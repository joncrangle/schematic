import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopRequest,
} from "~/domain/surface/scheduledStopTimes";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import {
  createGenericStationsSource,
  STATION_FEED_CACHE_TTL_MS,
} from "~/infrastructure/realtime/genericStationsSource";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeAlertEntity,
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
  /** `TripDescriptor.schedule_relationship` for the whole trip. */
  readonly withdrawn?: "canceled" | "deleted";
  /** Publishes the stop call as `SKIPPED`. */
  readonly skipped?: true;
  /** An arrival event published alongside the departure. */
  readonly arrival?: Pick<Call, "predicted" | "delay" | "published">;
  /** Predicted departure of a later visit by the same trip to the same stop. */
  readonly revisit?: number;
  /** A later call at a stop that no board asks for. */
  readonly later?: Pick<Call, "predicted" | "scheduled" | "delay" | "published">;
  /** First static departure of the trip, seconds from now, when it is not this call. */
  readonly begins?: number;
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

function stopTimeEvent({
  predicted,
  delay,
  published,
}: Pick<Call, "predicted" | "delay" | "published">): Uint8Array {
  return concatBuffers(
    ...(delay === undefined ? [] : [encodeSignedVarintField(1, delay)]),
    ...(predicted === undefined ? [] : [encodeVarintField(2, NOW_SEC + predicted)]),
    ...(published === undefined ? [] : [encodeVarintField(4, NOW_SEC + published)]),
  );
}

function tripFeed(calls: readonly Call[]): Uint8Array {
  return encodeFeed(
    NOW_SEC,
    calls.map((call) => {
      const { trip, arrival, revisit, later } = call;
      const withdrawn = call.withdrawn && { canceled: 3, deleted: 7 }[call.withdrawn];
      const update = concatBuffers(
        encodeMessage(
          1,
          concatBuffers(
            encodeString(1, trip),
            encodeString(5, trip),
            ...(withdrawn ? [encodeVarintField(4, withdrawn)] : []),
          ),
        ),
        encodeMessage(
          2,
          concatBuffers(
            encodeVarintField(1, 1),
            ...(arrival ? [encodeMessage(2, stopTimeEvent(arrival))] : []),
            encodeMessage(3, stopTimeEvent(call)),
            encodeString(4, STOP),
            ...(call.skipped ? [encodeVarintField(5, 1)] : []),
          ),
        ),
        ...(later === undefined
          ? []
          : [
              encodeMessage(
                2,
                concatBuffers(
                  encodeVarintField(1, 12),
                  encodeMessage(3, stopTimeEvent(later)),
                  encodeString(4, "platform-downline"),
                ),
              ),
            ]),
        ...(revisit === undefined
          ? []
          : [
              encodeMessage(
                2,
                concatBuffers(
                  encodeVarintField(1, 9),
                  encodeMessage(3, stopTimeEvent({ ...call, predicted: revisit })),
                  encodeString(4, STOP),
                ),
              ),
            ]),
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
          const call = calls.find((candidate) => candidate.trip === request.tripId);
          const scheduled = request.stopSequence === 12 ? call?.later?.scheduled : call?.scheduled;
          if (scheduled === undefined) return [];
          return [
            [
              scheduledStopKey(request),
              {
                stopId: request.stopId!,
                departureTime: NOW + scheduled * 1000,
                tripStartTime: NOW + (call!.begins ?? call!.scheduled ?? scheduled) * 1000,
              },
            ] as const,
          ];
        }),
      ),
    );
}

interface Scenario {
  readonly calls?: readonly Call[];
  readonly optIn?: boolean;
  readonly mode?: "drop" | "drop-untracked" | "drop-undelayed-trips";
  readonly dropOutsideScheduleDates?: true;
  readonly scheduleEchoLateSeconds?: number;
  readonly maxScheduleDeviationSeconds?: number;
  readonly vehicles?: "fresh" | "stale" | "unavailable" | "flaky";
  /** Age of the vehicle fix, when a test needs one between the thresholds. */
  readonly fixAgeSeconds?: number;
  readonly lookup?: ScheduledStopLookup | "absent";
  readonly staticWithDelay?: true;
  /** Trips a current `NO_SERVICE` alert names. */
  readonly alertCancelled?: readonly string[];
  /** A second trip feed that answers or fails. */
  readonly otherTrips?: "unavailable";
}

function setup(scenario: Scenario) {
  // Read per request, so a test can change what the feed says between reads.
  const calls = () => scenario.calls ?? CALLS;
  const requested: string[] = [];
  const feeds: readonly RealtimeFeedConfig[] = [
    { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
    {
      kind: "trip_updates",
      url: "https://example.test/trips",
      format: "protobuf",
      ...(scenario.optIn === false
        ? {}
        : { scheduleOnlyPredictions: scenario.mode ?? ("drop" as const) }),
      ...(scenario.staticWithDelay ? { predictionTimeSource: "static-with-delay" as const } : {}),
      ...(scenario.dropOutsideScheduleDates ? { dropOutsideScheduleDates: true as const } : {}),
      ...(scenario.scheduleEchoLateSeconds
        ? { scheduleEchoLateSeconds: scenario.scheduleEchoLateSeconds }
        : {}),
      ...(scenario.maxScheduleDeviationSeconds
        ? { maxScheduleDeviationSeconds: scenario.maxScheduleDeviationSeconds }
        : {}),
      cancelledTripsFrom: "https://example.test/alerts",
    },
    ...(scenario.otherTrips
      ? [
          {
            kind: "trip_updates" as const,
            url: "https://example.test/other-trips",
            format: "protobuf" as const,
          },
        ]
      : []),
  ];
  const fetch = (async (url: string) => {
    requested.push(url);
    if (url.endsWith("/trips")) return new Response(new Uint8Array(tripFeed(calls())));
    if (url.endsWith("/other-trips")) return new Response("down", { status: 503 });
    if (url.endsWith("/alerts")) {
      const alerts = (scenario.alertCancelled ?? []).map((tripId) =>
        encodeAlertEntity({ id: tripId, selectors: [{ tripId }], effect: 1 }),
      );
      return new Response(new Uint8Array(encodeFeed(NOW_SEC, alerts)));
    }
    const firstVehicleRead = requested.filter((seen) => seen === url).length === 1;
    if (scenario.vehicles === "unavailable" || (scenario.vehicles === "flaky" && firstVehicleRead))
      return new Response("down", { status: 503 });
    return new Response(
      new Uint8Array(
        vehicleFeed(
          "tracked",
          scenario.fixAgeSeconds ?? (scenario.vehicles === "stale" ? 600 : 20),
        ),
      ),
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
        : { getScheduledStopTimes: scenario.lookup ?? timetable(calls()) }),
    },
  };
}

function stationSource(options: ReturnType<typeof setup>["options"]) {
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  return createGenericStationsSource({
    ...options,
    stations: [{ ...station!, lines: ALL }],
    splitByLine: true,
  });
}

const paths = {
  "station departures": async (scenario: Scenario) => {
    const { options, requested } = setup(scenario);
    const source = stationSource(options);
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const trips = cards.filter((card) => card.arrivals.length > 0).flatMap((card) => card.lineIds);
    const stale = cards.some((card) => card.arrivalsStale === true);
    return { trips: trips.sort(), stale, requested };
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
    const stale = cards.some((card) => card.arrivalsStale === true);
    return { trips: trips.sort(), stale, requested };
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
    const trips = snapshot.arrivals.map((arrival) => arrival.tripId).sort();
    return { trips, stale: snapshot.partial === true, requested };
  },
};

describe.each(Object.entries(paths))("schedule-only predictions in %s", (path, departures) => {
  it("drops delay-free timetable repeats only on trips no vehicle is tracking", async () => {
    expect((await departures({})).trips).toEqual(LIVE);
  });

  it.each([
    { vehicles: "unavailable", marked: true },
    { vehicles: "stale", marked: false },
  ] as const)(
    "treats every trip as untracked when the vehicle feed is $vehicles",
    async ({ vehicles, marked }) => {
      const result = await departures({ vehicles });
      expect(result.trips).toEqual(UNTRACKED_LIVE);
      expect(result.stale).toBe(marked);
    },
  );

  it.each([
    {
      evidence: "states an arrival delay",
      arrival: { predicted: 240, delay: 90 },
    },
    {
      evidence: "arrives off its published scheduled time",
      arrival: { predicted: 240, published: 40 },
    },
  ])("keeps an on-time departure that $evidence", async ({ arrival }) => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 360, scheduled: 360, delay: 0 },
      { trip: "late", predicted: 300, scheduled: 300, delay: 0, arrival },
    ];
    expect((await departures({ calls })).trips).toEqual(["late"]);
  });

  it.each([
    { fault: "resolver is missing", lookup: "absent" },
    { fault: "asset is unreadable", lookup: () => Effect.fail(new Error("unreadable asset")) },
  ] as const)("fails the trip feed when the schedule $fault", async ({ lookup }) => {
    // No trip feed survives, so each path reports its own failure instead of unchecked rows.
    const outcome = await departures({ lookup }).then(
      ({ trips, stale }) => ({ trips, stale }),
      (error: unknown) => String(error),
    );
    const tripFeedError: unknown = expect.stringMatching(
      /schedule resolver unavailable|unreadable asset/,
    );
    expect(outcome).toEqual(
      path === "nearby route departures" ? tripFeedError : { trips: [], stale: true },
    );
  });

  it("counts a fix over five minutes old as untracked", async () => {
    expect((await departures({ fixAgeSeconds: 7 * 60 })).trips).toEqual(UNTRACKED_LIVE);
  });

  it("keeps every prediction on a feed that has not opted in", async () => {
    expect((await departures({ optIn: false })).trips).toEqual([...ALL].sort());
  });

  // A lapsed board matches no call and covers no date.
  const lapsed: ScheduledStopLookup = Object.assign(timetable([]), {
    coversServiceDate: () => false,
  });

  it.each([
    { feed: "has not declared the expiry rule", rule: undefined, kept: [...ALL].sort() },
    { feed: "declares it", rule: true as const, kept: ["early", "late", "tracked"] },
  ])("judges calls on a lapsed board when the feed $feed", async ({ rule, kept }) => {
    const result = await departures({ lookup: lapsed, dropOutsideScheduleDates: rule });
    expect(result.trips).toEqual(kept);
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

describe.each(Object.entries(paths))("whole trips in %s", (_path, departures) => {
  const repeat: Call = { trip: "echo", predicted: 240, scheduled: 240, delay: 0 };
  const onTime: Call = { trip: "moved", predicted: 360, scheduled: 360, delay: 0 };

  it.each([
    {
      evidence: "runs off the timetable",
      mode: "drop",
      later: { predicted: 960, scheduled: 840, delay: 0 },
    },
    {
      evidence: "states a delay",
      mode: "drop",
      later: { predicted: 960, scheduled: 960, delay: 90 },
    },
    { evidence: "states a delay", mode: "drop-untracked", later: { predicted: 960, delay: 90 } },
    {
      evidence: "misses its published scheduled time",
      mode: "drop-untracked",
      later: { predicted: 960, published: 840 },
    },
  ] as const)(
    "keeps an on-time call under $mode when a later call of the trip $evidence",
    async ({ mode, later }) => {
      const calls: readonly Call[] = [
        { ...repeat, later: { predicted: 900, scheduled: 900, delay: 0 } },
        { ...onTime, later },
      ];
      expect((await departures({ calls, mode })).trips).toEqual(["moved"]);
    },
  );

  it("drops an unmatched call with a trip whose other calls repeat the timetable", async () => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 240, later: { predicted: 900, scheduled: 900 } },
      { trip: "unlisted", predicted: 360 },
    ];
    expect((await departures({ calls })).trips).toEqual(["unlisted"]);
  });

  it.each([
    { padding: undefined, trips: ["echo", "moved"] },
    { padding: 60, trips: ["moved"] },
  ])(
    "judges a departure padded past the timetable with $padding seconds declared",
    async ({ padding, trips }) => {
      const later = { predicted: 900, scheduled: 900 };
      const calls: readonly Call[] = [
        { trip: "echo", predicted: 300, scheduled: 240, later },
        { trip: "moved", predicted: 421, scheduled: 360, later },
      ];
      const result = await departures({ calls, scheduleEchoLateSeconds: padding });
      expect(result.trips).toEqual(trips);
    },
  );

  it.each([
    {
      call: "far behind the timetable",
      trip: "tracked",
      predicted: 1560,
      scheduled: 360,
      kept: false,
    },
    {
      call: "far ahead of the timetable",
      trip: "tracked",
      predicted: 360,
      scheduled: 1560,
      kept: false,
    },
    { call: "within the limit", trip: "tracked", predicted: 1200, scheduled: 360, kept: true },
    {
      call: "far off with a stated delay",
      trip: "late",
      predicted: 1560,
      scheduled: 360,
      delay: 1200,
      kept: false,
    },
    {
      call: "far off but already made",
      trip: "tracked",
      predicted: -60,
      scheduled: -1560,
      kept: true,
    },
  ])("judges a trip with a call $call against the deviation limit", async (row) => {
    const { trip, predicted, scheduled, delay, kept } = row;
    const calls: readonly Call[] = [
      // The board's own call is on time, so only the later call can drop the trip.
      {
        trip,
        predicted: 300,
        scheduled: 300,
        ...(delay ? { delay: 60 } : {}),
        later: { predicted, scheduled, delay },
      },
    ];
    const result = await departures({ calls, maxScheduleDeviationSeconds: 900 });
    expect(result.trips).toEqual(kept ? [trip] : []);
  });

  describe.each(["drop", "drop-untracked"] as const)("under %s", (mode) => {
    it.each([
      { departs: "has departed", at: -60, trips: [] },
      { departs: "is still due", at: 60, trips: ["late"] },
    ])("judges an arrival delay on a call that $departs", async ({ at, trips }) => {
      const calls: readonly Call[] = [
        {
          trip: "late",
          predicted: at,
          scheduled: at,
          delay: 0,
          arrival: { predicted: -900, delay: -800 },
          later: { predicted: 900, scheduled: 900, delay: 0 },
        },
      ];
      // Boards at the first stop show nothing once it departs, so judge by the whole read.
      expect((await departures({ calls, mode })).trips).toEqual(trips);
    });
  });

  it("treats a timetable time cut to the whole minute as a repeat", async () => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 240, scheduled: 290 },
      // Just as far early, but not on a whole minute.
      { trip: "moved", predicted: 270, scheduled: 320 },
    ];
    expect((await departures({ calls })).trips).toEqual(["moved"]);
  });
});

describe.each(Object.entries(paths))("vehicles assigned early in %s", (_path, departures) => {
  const call = (minutes: number): Call => ({
    trip: "tracked",
    predicted: minutes * 60,
    scheduled: minutes * 60,
    published: minutes * 60,
    delay: 0,
  });

  describe.each(["drop", "drop-untracked"] as const)("under %s", (mode) => {
    it.each([
      { start: "45 minutes out", calls: [call(45)], trips: [] },
      { start: "20 minutes out", calls: [call(20)], trips: ["tracked"] },
      {
        start: "45 minutes out with a stated delay",
        calls: [{ ...call(45), delay: 90 }],
        trips: ["tracked"],
      },
    ])("judges a vehicle on a trip starting $start", async ({ calls, trips }) => {
      expect((await departures({ calls, mode })).trips).toEqual(trips);
    });
  });

  it.each([
    { feed: "publishes no scheduled time", published: undefined },
    { feed: "publishes its own scheduled time", published: 45 * 60 },
  ])("tracks a started trip with a far next call when the feed $feed", async ({ published }) => {
    const calls: readonly Call[] = [{ ...call(45), published, begins: -600 }];
    expect((await departures({ calls })).trips).toEqual(["tracked"]);
  });
});

describe.each(Object.entries(paths))("undelayed trips in %s", (_path, departures) => {
  // Each trip doubles as a route the board serves, so the ids are the shared fixture's.
  const calls: readonly Call[] = [
    { trip: "echo", predicted: 240, delay: 0 },
    { trip: "silent", predicted: 360 },
    { trip: "near", predicted: 480, delay: 0, arrival: { predicted: 470, delay: 45 } },
    { trip: "early", predicted: 600, delay: -60 },
    { trip: "late", predicted: 720, delay: 90 },
    { trip: "moved", predicted: 840, delay: 0, later: { predicted: 1440, delay: 30 } },
    { trip: "unlisted", predicted: 960, delay: 0, later: { predicted: 1560, delay: 0 } },
  ];

  it("keeps only trips stating a delay on some call, without a timetable", async () => {
    const result = await departures({ calls, mode: "drop-undelayed-trips", lookup: "absent" });
    expect(result.trips).toEqual(["early", "late", "moved", "near"]);
    expect(result.stale).toBe(false);
  });
});

describe.each(Object.entries(paths))("untracked calls in %s", (_path, departures) => {
  const mode = "drop-untracked" as const;

  it("drops delay-free calls on trips no vehicle tracks, without a timetable", async () => {
    const result = await departures({ mode, lookup: "absent" });
    // "moved" is off its timetable, which this mode never reads.
    expect(result.trips).toEqual(["early", "late", "tracked"]);
    expect(result.stale).toBe(false);
  });

  it.each([
    { vehicles: "unavailable", marked: true },
    { vehicles: "stale", marked: false },
  ] as const)("tracks nothing when the vehicle feed is $vehicles", async ({ vehicles, marked }) => {
    const result = await departures({ mode, vehicles, lookup: "absent" });
    expect(result.trips).toEqual(["early", "late"]);
    expect(result.stale).toBe(marked);
  });

  it.each([
    { age: 7 * 60, trips: ["early", "late", "tracked"] },
    { age: 9 * 60, trips: ["early", "late"] },
  ])("tracks a fix $age seconds old through a slow republish", async ({ age, trips }) => {
    const result = await departures({ mode, fixAgeSeconds: age, lookup: "absent" });
    expect(result.trips).toEqual(trips);
  });

  it("keeps an untracked call off its own published scheduled time", async () => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 240, published: 240 },
      { trip: "moved", predicted: 900, published: 840 },
    ];
    expect((await departures({ calls, mode, lookup: "absent" })).trips).toEqual(["moved"]);
  });
});

describe("a failed vehicle read on station boards", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["station departures", "interchange departures"] as const)(
    "is retried before %s treat trips as untracked",
    async (path) => {
      const result = await paths[path]({ vehicles: "flaky" });
      expect(result.trips).toEqual(LIVE);
      expect(result.stale).toBe(false);
    },
  );

  it.each([
    { vehicles: "unavailable", writes: 0 },
    { vehicles: "stale", writes: 1 },
  ] as const)(
    "writes the edge cache $writes times when the vehicle feed is $vehicles",
    async ({ vehicles, writes }) => {
      const put = vi.fn(async () => undefined);
      vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
      await paths["station departures"]({ vehicles });
      expect(put).toHaveBeenCalledTimes(writes);
    },
  );

  /** One healthy read, then a read without vehicles against whatever `outage` changes. */
  async function readThroughOutage(outage: Scenario, healthy: Scenario = {}) {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const scenario: Scenario = { vehicles: "fresh", ...healthy };
    const source = stationSource(setup(scenario).options);
    const read = () => Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    await read();

    Object.assign(scenario, { vehicles: "unavailable" }, outage);
    vi.setSystemTime(NOW + STATION_FEED_CACHE_TTL_MS + 1);
    const cards = await read();
    return {
      trips: cards.flatMap((card) => (card.arrivals.length ? card.lineIds : [])),
      times: cards.flatMap((card) => card.arrivals.flatMap((arrival) => arrival.times)),
      stale: cards.every((card) => card.arrivalsStale),
    };
  }

  const changeTracked = (change: Partial<Call>) =>
    CALLS.map((call) => (call.trip === "tracked" ? { ...call, ...change } : call));

  it("keeps the last good tracked departure", async () => {
    const result = await readThroughOutage({});
    expect(result.trips).toContain("tracked");
    expect(result.stale).toBe(true);
  });

  it("keeps two visits of one trip to a stop, each at its current estimate", async () => {
    const visits = (predicted: number, revisit: number): readonly Call[] => [
      { trip: "tracked", predicted, revisit, delay: 90 },
    ];
    const result = await readThroughOutage(
      { calls: visits(150, 960) },
      { calls: visits(120, 900) },
    );
    expect(result.times).toEqual([NOW + 150_000, NOW + 960_000]);
  });

  it.each([
    { change: "cancels the trip", outage: { calls: changeTracked({ withdrawn: "canceled" }) } },
    { change: "deletes the trip", outage: { calls: changeTracked({ withdrawn: "deleted" }) } },
    { change: "skips the call", outage: { calls: changeTracked({ skipped: true }) } },
    { change: "no longer lists the trip", outage: { calls: CALLS.slice(1) } },
    { change: "has an alert cancelling the trip", outage: { alertCancelled: ["tracked"] } },
  ] satisfies readonly { change: string; outage: Scenario }[])(
    "does not restore a departure once the current read $change",
    async ({ outage }) => {
      const result = await readThroughOutage(outage);
      expect(result.trips).not.toContain("tracked");
      expect(result.trips).toContain("late");
    },
  );

  describe.each([
    { feed: "a schedule-only opt-in", optIn: true },
    { feed: "no schedule-only opt-in", optIn: false },
  ])("while another trip feed is down, with $feed", ({ optIn }) => {
    it.each([
      { change: "is not listed by the readable trip feed", calls: CALLS.slice(1), kept: true },
      {
        change: "is cancelled by the readable trip feed",
        calls: changeTracked({ withdrawn: "canceled" }),
        kept: false,
      },
      {
        change: "is deleted by the readable trip feed",
        // No time, so only an earlier read could put the trip on the board.
        calls: changeTracked({ withdrawn: "deleted", predicted: undefined, delay: undefined }),
        kept: false,
      },
      {
        change: "is skipped by the readable trip feed",
        calls: changeTracked({ skipped: true }),
        kept: false,
      },
      {
        change: "has an alert cancelling it",
        alertCancelled: ["tracked"],
        kept: false,
      },
    ])("keeps a retained departure ($kept) when it $change", async ({ kept, ...outage }) => {
      const result = await readThroughOutage(
        { ...outage, otherTrips: "unavailable" },
        // Declared from the start; the trip may belong to the feed that cannot be read.
        { optIn, otherTrips: "unavailable" },
      );
      expect(result.trips.includes("tracked")).toBe(kept);
    });
  });
});
