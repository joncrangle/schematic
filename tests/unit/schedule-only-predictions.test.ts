import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopRequest,
} from "~/domain/surface/scheduledStopTimes";
import { closedDayCallTest } from "~/domain/surface/closedDays";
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
  /** The route, for trips that share a line. */
  readonly route?: string;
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
  /** The vehicle the trip update names. */
  readonly vehicle?: string;
  /** `stop_sequence` of this call; absent publishes 1, the trip's first. */
  readonly sequence?: number;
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
            encodeString(5, call.route ?? trip),
            ...(withdrawn ? [encodeVarintField(4, withdrawn)] : []),
          ),
        ),
        encodeMessage(
          2,
          concatBuffers(
            encodeVarintField(1, call.sequence ?? 1),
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
        ...(call.vehicle === undefined ? [] : [encodeMessage(3, encodeString(1, call.vehicle))]),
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
  readonly untrackedTrips?: "hide" | "timetable";
  readonly unstartedTrips?: "named-vehicle" | "all";
  readonly undelayedOrigins?: { readonly stopIds: [string]; readonly withinMinutes: number };
  readonly dropOutsideScheduleDates?: true;
  readonly scheduleEchoLateSeconds?: number;
  readonly vehicles?: "fresh" | "stale" | "unavailable" | "flaky";
  /** Age of the vehicle fix, when a test needs one between the thresholds. */
  readonly fixAgeSeconds?: number;
  readonly lookup?: ScheduledStopLookup | "absent";
  readonly staticWithDelay?: true;
  /** The operator says it is closed, which drops every call without live evidence. */
  readonly closed?: true;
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
      ...(scenario.untrackedTrips ? { untrackedTrips: scenario.untrackedTrips } : {}),
      ...(scenario.unstartedTrips ? { unstartedTrips: scenario.unstartedTrips } : {}),
      ...(scenario.undelayedOrigins ? { undelayedOrigins: scenario.undelayedOrigins } : {}),
      ...(scenario.dropOutsideScheduleDates ? { dropOutsideScheduleDates: true as const } : {}),
      ...(scenario.scheduleEchoLateSeconds
        ? { scheduleEchoLateSeconds: scenario.scheduleEchoLateSeconds }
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
      ...(scenario.closed
        ? {
            isClosedDayCall: closedDayCallTest(
              [
                {
                  date: new Date(NOW).toISOString().slice(0, 10),
                  text: "No service",
                  url: "https://example.com",
                },
              ],
              "Etc/UTC",
            ),
          }
        : {}),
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

type Cards = Effect.Success<ReturnType<ReturnType<typeof stationSource>["fetchByIds"]>>;

/** Lines with a time that isn't from the timetable. */
const liveLines = (cards: Cards) =>
  cards
    .filter(({ arrivals }) =>
      arrivals.some(({ times, timetabledTimes }) =>
        times.some((time) => !timetabledTimes?.includes(time)),
      ),
    )
    .flatMap((card) => card.lineIds)
    .sort();

const paths = {
  "station departures": async (scenario: Scenario) => {
    const { options, requested } = setup(scenario);
    const source = stationSource(options);
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const stale = cards.some((card) => card.arrivalsStale === true);
    return { trips: liveLines(cards), stale, requested };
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
    const stale = cards.some((card) => card.arrivalsStale === true);
    return { trips: liveLines(cards), stale, requested, cards };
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

  it("keeps the next on-time trip of a bus whose fix still names its last one", async () => {
    const next = (vehicle: string, minutes = 10): Scenario["calls"] => [
      { trip: "tracked", predicted: 120, scheduled: 120 },
      { trip: "echo", predicted: minutes * 60, scheduled: minutes * 60, vehicle },
    ];
    expect((await departures({ calls: next("bus-1") })).trips).toEqual(["echo", "tracked"]);
    // A bus with no current fix, or one named on a trip far ahead, shows nothing live.
    expect((await departures({ calls: next("bus-2") })).trips).toEqual(["tracked"]);
    expect((await departures({ calls: next("bus-1", 45) })).trips).toEqual(["tracked"]);
    expect((await departures({ calls: next("bus-1"), vehicles: "stale" })).trips).toEqual([]);
  });

  it.each([
    { unstartedTrips: "named-vehicle", trips: ["echo"] },
    { unstartedTrips: "all", trips: ["echo", "silent"] },
  ] as const)(
    "keeps a trip about to start under $unstartedTrips",
    async ({ unstartedTrips, trips }) => {
      const calls: Scenario["calls"] = [
        { trip: "echo", predicted: 600, scheduled: 600, vehicle: "bus-2" },
        { trip: "silent", predicted: 600, scheduled: 600 },
        { trip: "near", predicted: 1860, scheduled: 1860, vehicle: "bus-2" },
        { trip: "late", predicted: 600, scheduled: 600, vehicle: "bus-2", sequence: 4 },
      ];
      for (const mode of ["drop", "drop-untracked"] as const)
        expect((await departures({ calls, mode, unstartedTrips })).trips).toEqual(trips);
    },
  );

  it("counts a fix over five minutes old as untracked", async () => {
    expect((await departures({ fixAgeSeconds: 7 * 60 })).trips).toEqual(UNTRACKED_LIVE);
  });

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

describe.each(Object.entries(paths))("whole trips in %s", (_path, departures) => {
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

  describe.each(["drop", "drop-untracked"] as const)("under %s", (mode) => {
    it("judges an arrival delay on a call that is still due", async () => {
      const at = 60;
      const trips = ["late"];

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
    it("judges a vehicle on a trip starting 45 minutes out", async () => {
      expect((await departures({ calls: [call(45)], mode })).trips).toEqual([]);
    });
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

  it.each([
    { why: "about to leave a declared terminal", origin: STOP, withinMinutes: 16, kept: true },
    { why: "leaving it later than declared", origin: STOP, withinMinutes: 15, kept: false },
    { why: "first listed anywhere else", origin: "elsewhere", withinMinutes: 16, kept: false },
  ])("judges a trip $why", async ({ origin, withinMinutes, kept }) => {
    const { trips } = await departures({
      calls,
      mode: "drop-undelayed-trips",
      undelayedOrigins: { stopIds: [origin], withinMinutes },
      lookup: "absent",
    });
    expect(trips.includes("unlisted")).toBe(kept);
    // "echo" lists one call, so it ends here.
    expect(trips).not.toContain("echo");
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

  it.each([{ age: 9 * 60, trips: ["early", "late"] }])(
    "tracks a fix $age seconds old through a slow republish",
    async ({ age, trips }) => {
      const result = await departures({ mode, fixAgeSeconds: age, lookup: "absent" });
      expect(result.trips).toEqual(trips);
    },
  );

  it("keeps an untracked call off its own published scheduled time", async () => {
    const calls: readonly Call[] = [
      { trip: "echo", predicted: 240, published: 240 },
      { trip: "moved", predicted: 900, published: 840 },
    ];
    expect((await departures({ calls, mode, lookup: "absent" })).trips).toEqual(["moved"]);
  });
});

describe("timetable repeats on station boards", () => {
  /** Each listed time as seconds from now, by line, with those from the timetable marked "~". */
  async function board(scenario: Scenario) {
    const source = stationSource(setup(scenario).options);
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    return Object.fromEntries(
      cards.flatMap(({ lineIds, arrivals }) =>
        arrivals.map(({ times, timetabledTimes }) => [
          lineIds[0],
          times.map(
            (time) => `${timetabledTimes?.includes(time) ? "~" : ""}${(time - NOW) / 1000}`,
          ),
        ]),
      ),
    );
  }

  it("lists a dropped trip at its timetable time, unless it is withdrawn, past, hidden or on a closed day", async () => {
    const repeat = { route: "echo", predicted: 1500, scheduled: 1500 };
    const calls: readonly Call[] = [
      ...CALLS,
      { ...repeat, trip: "A", withdrawn: "canceled" },
      { ...repeat, trip: "B", withdrawn: "deleted" },
      { ...repeat, trip: "C", skipped: true },
      { ...repeat, trip: "D", predicted: -10, scheduled: -10 },
    ];
    expect(await board({ calls })).toEqual({
      tracked: ["120"],
      echo: ["~240"],
      silent: ["~360"],
      near: ["~480"],
      late: ["600"],
      early: ["720"],
      moved: ["900"],
      unlisted: ["960"],
    });
    for (const without of [{ untrackedTrips: "hide" }, { closed: true }] as const)
      expect(Object.keys(await board({ calls, ...without })).sort()).toEqual(LIVE);
  });

  it("lists the soonest times and never drops a live one for a sooner scheduled one", async () => {
    const repeat = (trip: string, at: number): Call => ({
      trip,
      route: "echo",
      predicted: at,
      scheduled: at,
    });
    const live = (trip: string, at: number): Call => ({ ...repeat(trip, at), delay: 90 });
    const later = [live("late", 900), live("later", 1200), live("latest", 1500)];
    expect(await board({ calls: [repeat("A", 200), ...later] })).toEqual({
      echo: ["~200", "900", "1200", "1500"],
    });
    const repeats = [repeat("A", 200), repeat("B", 400), repeat("C", 600)];
    expect(await board({ calls: [...repeats, ...later] })).toEqual({
      echo: ["~200", "~400", "~600", "900", "1200", "1500"],
    });
    // Two trips within a minute share one time, which is the live one.
    expect(await board({ calls: [repeat("A", 870), live("late", 900)] })).toEqual({
      echo: ["900"],
    });
  });
});

it("lists the trips drop-untracked hides from the timetable, but no withdrawn one", async () => {
  const calls: readonly Call[] = [
    ...CALLS,
    { trip: "A", route: "A", predicted: 300, skipped: true },
    { trip: "B", route: "B", predicted: 300, withdrawn: "deleted" },
  ];
  const callsAt = () =>
    Effect.succeed(
      calls.flatMap(({ trip, scheduled = 300 }) => [
        {
          tripId: trip,
          routeId: trip,
          stopId: STOP,
          stopSequence: 1,
          time: NOW + scheduled * 1000,
          first: true,
          boardable: true,
        },
      ]),
    );
  const { cards } = await paths["interchange departures"]({
    calls,
    mode: "drop-untracked",
    untrackedTrips: "timetable",
    lookup: Object.assign(timetable([]), { callsAt }),
  });
  const rows = cards.flatMap(({ lineIds, arrivals }) =>
    arrivals.map(({ timetabledTimes }) => [lineIds[0], timetabledTimes?.length ?? 0]),
  );
  expect(Object.fromEntries(rows)).toEqual({
    tracked: 0,
    late: 0,
    early: 0,
    echo: 1,
    silent: 1,
    near: 1,
    moved: 1,
    unlisted: 1,
  });
  expect(cards.some((card) => card.livePredictionsOnly)).toBe(false);
});

it("lists a trip the feed doesn't name on an interchange card, as on a station board", async () => {
  const call = { tripId: "unnamed", routeId: "echo", stopId: STOP, stopSequence: 1 };
  const { cards } = await paths["interchange departures"]({
    calls: [],
    optIn: false,
    untrackedTrips: "timetable",
    lookup: Object.assign(timetable([]), {
      callsAt: () =>
        Effect.succeed([{ ...call, time: NOW + 600_000, first: true, boardable: true }]),
    }),
  });
  const groups = cards.flatMap((card) => card.arrivals);
  expect(groups.map(({ times, timetabledTimes }) => [times, timetabledTimes])).toEqual([
    [[NOW + 600_000], [NOW + 600_000]],
  ]);
});

describe("a failed vehicle read on station boards", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const changeTracked = (change: Partial<Call>) =>
    CALLS.map((call) => (call.trip === "tracked" ? { ...call, ...change } : call));

  it("writes the edge cache 0 times when the vehicle feed is unavailable", async () => {
    const put = vi.fn(async () => undefined);
    vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
    await paths["station departures"]({ vehicles: "unavailable" });
    expect(put).toHaveBeenCalledTimes(0);
  });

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
      trips: liveLines(cards),
      times: cards.flatMap((card) => card.arrivals.flatMap((arrival) => arrival.times)),
      stale: cards.every((card) => card.arrivalsStale),
    };
  }

  it("keeps the live time of a trip the read without vehicles can't call tracked", async () => {
    const { trips } = await readThroughOutage({ calls: CALLS });
    expect(trips).toContain("tracked");
    expect(trips).not.toContain("echo");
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
    { change: "has an alert cancelling the trip", outage: { alertCancelled: ["tracked"] } },
  ] satisfies readonly { change: string; outage: Scenario }[])(
    "does not restore a departure once the current read $change",
    async ({ outage }) => {
      const result = await readThroughOutage(outage);
      expect(result.trips).not.toContain("tracked");
      expect(result.trips).toContain("late");
    },
  );
});
