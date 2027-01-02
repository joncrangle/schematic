import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGenericStationsSource,
  STATION_FEED_CACHE_TTL_MS,
  STATION_FEED_FAILURE_TTL_MS,
  STATION_DEPARTURES_CONCURRENCY,
} from "~/infrastructure/realtime/genericStationsSource";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { logger } from "~/infrastructure/logging/logger";
import { makeStationSchematic, makeTestManifest } from "../helpers/agency-fixtures";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import type { TripTerminal } from "~/domain/surface/boarding";
import { createSharedStationReads } from "~/services/sharedStationReads";
import { makeD1SurfaceDataStoreService } from "~/infrastructure/storage/d1SurfaceDataStore";
import {
  createSyncSqliteBinding,
  type SqliteDatabaseLike,
} from "~/infrastructure/storage/RuntimeBindings";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";
const railSchematic = makeStationSchematic(["North Terminal", "Middle", "South Terminal"], "rail");
const DatabaseSync = await loadDatabaseSync();
const middle = railSchematic.stationIndex![1]!;
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeFeedHeader,
  encodeMessage,
  encodeString,
  encodeSubwayTripUpdateEntity,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

function buildTripFeedBytes(
  entityId = "entity-1",
  predictedSeconds = 1_700_000_300,
  tripId = "trip-1",
): Uint8Array {
  const tripDescriptor = concatBuffers(
    encodeString(1, tripId),
    encodeString(5, "LW"),
    encodeVarintField(6, 0),
  );
  const arrival = concatBuffers(encodeVarintField(1, 0), encodeVarintField(2, predictedSeconds));
  const stopUpdate = concatBuffers(
    encodeVarintField(1, 1),
    encodeMessage(2, arrival),
    encodeString(4, "UN"),
  );
  const tripUpdate = concatBuffers(encodeMessage(1, tripDescriptor), encodeMessage(2, stopUpdate));
  const entity = encodeMessage(
    2,
    concatBuffers(encodeString(1, entityId), encodeMessage(3, tripUpdate)),
  );
  return concatBuffers(encodeFeedHeader(1_700_000_000), entity);
}

const unionStation = {
  id: "UN",
  name: "Union Station GO",
  lat: 43.645195,
  lon: -79.3806,
  lines: ["LW"],
  platformIds: ["UN"],
} as const;

it("drops the preposition a live headsign opens with, and keeps both signs' buses", async () => {
  const headsigns = new Map([
    ["one", "to Birchgate"],
    ["two", "Birchgate"],
    ["three", "Torwood"],
  ]);
  const source = createGenericStationsSource({
    agencyId: "sample",
    routeType: "bus",
    now: () => 1_700_000_000_000,
    stations: [
      { id: "hub", name: "Hub", lat: 43.7, lon: -79.4, lines: ["6"], platformIds: ["platform"] },
    ],
    feeds: [
      {
        kind: "station_departures",
        url: "https://example.test/{stopId}",
        format: "json",
      },
    ],
    fetch: vi.fn(async () =>
      Response.json(
        [...headsigns.values()].map((headsign, index) => ({
          line: "6",
          directionText: `Northbound to ${headsign}`,
          nextTrains: `${index + 1}`,
        })),
      ),
    ),
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  expect(card!.arrivals.map((row) => [row.label, row.times.length])).toEqual([
    ["→ Birchgate", 2],
    ["→ Torwood", 1],
  ]);
});

it.each([
  ["a feed that must list trips lists none", { emptyTripUpdates: "error" as const }, 1_700_000_000],
  ["a feed answers with no bytes", {}, undefined],
])("keeps the last trains, marked stale, when %s", async (_case, declared, header) => {
  vi.useFakeTimers();
  try {
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const good = buildTripFeedBytes();
    let body = good;
    const source = createGenericStationsSource({
      agencyId: "flapping-agency",
      stations: [unionStation],
      feeds: [
        {
          kind: "station_trip_updates",
          url: "https://example.test/flapping",
          format: "protobuf",
          ...declared,
        },
      ],
      fetch: vi.fn(async () => new Response(new Uint8Array(body))) as typeof fetch,
      now: Date.now,
      routeType: "subway",
    });
    const read = async () => {
      const result = Effect.runPromise(source.fetchByIds({ stationIds: [unionStation.id] }));
      await vi.advanceTimersByTimeAsync(1_000);
      return (await result)[0]!;
    };

    const before = await read();
    expect(before.arrivalsStale).toBeUndefined();
    expect(before.arrivals).toHaveLength(1);

    body = header ? encodeFeedHeader(header) : new Uint8Array();
    await vi.advanceTimersByTimeAsync(STATION_FEED_CACHE_TTL_MS);
    const during = await read();
    expect(during.arrivals).toEqual(before.arrivals);
    expect(during.arrivalsStale).toBe(true);

    body = good;
    await vi.advanceTimersByTimeAsync(STATION_FEED_FAILURE_TTL_MS);
    expect((await read()).arrivalsStale).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("rides out a momentarily empty feed, but still marks one that stays empty", async () => {
  vi.useFakeTimers();
  try {
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const good = buildTripFeedBytes();
    const empty = encodeFeedHeader(1_700_000_000);
    let answers: Uint8Array[] = [];
    const fetched = vi.fn(async () => new Response(new Uint8Array(answers.shift() ?? empty)));
    const source = createGenericStationsSource({
      agencyId: "momentary-agency",
      stations: [unionStation],
      feeds: [
        {
          kind: "station_trip_updates",
          url: "https://example.test/momentary",
          format: "protobuf",
          emptyTripUpdates: "momentary",
        },
      ],
      fetch: fetched as unknown as typeof fetch,
      now: Date.now,
      routeType: "subway",
    });
    const read = async (...next: Uint8Array[]) => {
      answers = next;
      fetched.mockClear();
      const result = Effect.runPromise(source.fetchByIds({ stationIds: [unionStation.id] }));
      await vi.advanceTimersByTimeAsync(2_000);
      const [card] = await result;
      return { ...card!, requests: fetched.mock.calls.length };
    };

    const first = await read(empty, good);
    expect(first).toMatchObject({ requests: 2, arrivals: [{ times: [expect.any(Number)] }] });
    expect(first.arrivalsStale).toBeUndefined();

    let elapsed = 0;
    for (; elapsed < 36_000; elapsed += STATION_FEED_CACHE_TTL_MS + 2_000) {
      await vi.advanceTimersByTimeAsync(STATION_FEED_CACHE_TTL_MS);
      const during = await read(empty);
      expect(during).toMatchObject({ requests: 1, arrivals: first.arrivals });
      expect(during.arrivalsStale).toBeUndefined();
    }

    await vi.advanceTimersByTimeAsync(STATION_FEED_CACHE_TTL_MS);
    expect(await read(empty, empty)).toMatchObject({
      requests: 2,
      arrivals: first.arrivals,
      arrivalsStale: true,
    });
  } finally {
    vi.useRealTimers();
  }
});

/**
 * The row check in clients released before loops had a label. One failing row
 * drops the whole board, so rows must keep passing it.
 */
const releasedClientAccepts = (row: object) => {
  const { directionId, label, generatedLabel, times } = row as Record<string, unknown>;
  return (
    typeof directionId === "number" &&
    typeof label === "string" &&
    (generatedLabel === undefined ||
      ["northbound", "southbound", "eastbound", "westbound", "outbound", "inbound"].includes(
        generatedLabel as string,
      )) &&
    Array.isArray(times) &&
    times.every((time) => typeof time === "number")
  );
};

it.each([
  [
    "loops under the hub's own name",
    { patternEnds: ["hub-b", "hub-a"], headsign: "FICTIONAL  HUB" },
    "Loop",
    true,
  ],
  [
    "loops under a sign that names only its route",
    { patternEnds: ["hub-b", "hub-a"], headsign: "Route_4" },
    "Loop",
    true,
  ],
  [
    "loops under a sign that names only its route and day",
    { patternEnds: ["hub-b", "hub-a"], headsign: "Route 7 Weekday Trip" },
    "Loop",
    true,
  ],
  [
    "loops under a sign that is only a number",
    { patternEnds: ["hub-b", "hub-a"], headsign: "121" },
    "Loop",
    true,
  ],
  ["has no known pattern", {}, "→ Fictional Hub", undefined],
  [
    "is signed only by direction",
    { stopId: "far", headsign: "Outbound" },
    "→ Fictional Crossing",
    undefined,
  ],
  ["is signed only by direction and ends here", { headsign: "Outbound" }, "Outbound", undefined],
] satisfies [string, Partial<TripTerminal>, string, true | undefined][])(
  "labels a hub departure whose trip %s",
  async (_name, facts, label, isLoop) => {
    const now = 1_700_000_000_000;
    const station = {
      ...unionStation,
      id: "HUB",
      name: "Fictional Hub",
      lines: ["7"],
      platformIds: ["hub-a", "hub-b"],
    };
    const bytes = encodeFeed(now / 1000, [
      encodeSubwayTripUpdateEntity({
        entityId: "trip",
        routeId: "7",
        stopId: "hub-a",
        stopSequence: 1,
        arrivalTimeSec: now / 1000 + 60,
      }),
    ]);
    const source = createGenericStationsSource({
      agencyId: "fictional-agency",
      stations: [station],
      feeds: [
        { kind: "station_trip_updates", url: "https://example.test/trips", format: "protobuf" },
      ],
      fetch: vi.fn(async () => new Response(new Uint8Array(bytes))) as typeof fetch,
      now: () => now,
      routeType: "bus",
      getTripTerminals: () =>
        Effect.succeed(new Map([["trip", { stopId: "hub-a", stopSequence: 12, ...facts }]])),
      getStopNames: () => Effect.succeed(new Map([["far", "Fictional Crossing"]])),
    });

    const [result] = await Effect.runPromise(source.fetchByIds({ stationIds: [station.id] }));

    expect(result.arrivals).toHaveLength(1);
    expect(result.arrivals[0]).toMatchObject({ label, times: [now + 60_000] });
    expect(result.arrivals[0].isLoop).toBe(isLoop);
    expect(releasedClientAccepts(result.arrivals[0])).toBe(true);
  },
);

describe("generic stations source", () => {
  describe("cancelledTripsFrom", () => {
    const now = 1_700_000_000_000;
    const testStation = {
      id: "sample-stop",
      name: "Sample Station",
      lat: 0,
      lon: 0,
      lines: ["sample-route"],
      platformIds: ["sample-stop"],
    } as const;
    const trips = encodeFeed(now / 1000, [
      encodeSubwayTripUpdateEntity({
        entityId: "t-cancelled",
        tripId: "t-cancelled",
        routeId: "sample-route",
        stopId: "sample-stop",
        arrivalTimeSec: now / 1000 + 300,
      }),
      encodeSubwayTripUpdateEntity({
        entityId: "t-running",
        tripId: "t-running",
        routeId: "sample-route",
        stopId: "sample-stop",
        arrivalTimeSec: now / 1000 + 600,
      }),
    ]);
    const alerts = encodeFeed(now / 1000, [
      encodeAlertEntity({
        id: "cancel",
        selectors: [{ tripId: "t-cancelled" }],
        effect: 1,
        startSec: now / 1000 - 600,
      }),
    ]);
    const sourceWith = (alertsResponse: () => Response) =>
      createGenericStationsSource({
        agencyId: "sample",
        stations: [testStation],
        feeds: [
          {
            kind: "trip_updates",
            url: "https://example.test/trips",
            format: "protobuf",
            cancelledTripsFrom: "https://example.test/alerts",
          },
        ],
        fetch: vi.fn(async (input: RequestInfo | URL) =>
          String(input).includes("alerts") ? alertsResponse() : new Response(new Uint8Array(trips)),
        ) as typeof fetch,
        now: () => now,
      });
    const times = async (source: ReturnType<typeof sourceWith>) =>
      (
        await Effect.runPromise(source.fetchByIds({ stationIds: ["sample-stop"] }))
      )[0]?.arrivals.flatMap((group) => group.times);

    it("drops predictions for trips an active alert cancels", async () => {
      expect(await times(sourceWith(() => new Response(new Uint8Array(alerts))))).toEqual([
        now + 600_000,
      ]);
    });

    it("shows every prediction when the alerts feed is unreadable", async () => {
      expect(await times(sourceWith(() => new Response("down", { status: 503 })))).toEqual([
        now + 300_000,
        now + 600_000,
      ]);
    });
  });

  it("keeps the station visible with a last-known marker when the trip feed is unavailable", async () => {
    const source = createGenericStationsSource({
      agencyId: "go",
      stations: [unionStation],
      feeds: [
        {
          kind: "trip_updates",
          url: "https://example.test/trips",
          format: "protobuf",
        },
      ],
      fetch: vi.fn(async () => ({ ok: false, status: 503 }) as Response) as unknown as typeof fetch,
    });

    const nearby = await Effect.runPromise(
      source.fetchNearby({ lat: 43.6455, lon: -79.3806, radiusMeters: 500 }),
    );

    expect(nearby).toEqual([
      expect.objectContaining({
        id: unionStation.id,
        stationName: unionStation.name,
        arrivals: [],
        arrivalsStale: true,
      }),
    ]);
  });

  it("cools down repeated station-feed failures and recovers with last-good arrivals", async () => {
    let mode: "healthy" | "outage" | "recovered" = "healthy";
    const fetch = vi.fn(async () => {
      if (mode === "outage") return new Response("rate limited", { status: 429 });
      const bytes =
        mode === "healthy"
          ? buildTripFeedBytes("good-trip", 1_700_000_300)
          : buildTripFeedBytes("recovered-trip", 1_700_001_000);
      return new Response(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      );
    });
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const source = createGenericStationsSource({
        agencyId: "ttc",
        stations: [unionStation],
        feeds: [
          { kind: "station_trip_updates", url: "https://example.test/subway", format: "protobuf" },
        ],
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => Date.now(),
      });
      const request = () =>
        Effect.runPromise(
          source.fetchNearby({ lat: unionStation.lat, lon: unionStation.lon, radiusMeters: 500 }),
        );

      const [initial] = await request();
      expect(initial?.arrivals[0]?.times).toEqual([1_700_000_300_000]);
      expect(initial?.arrivalsStale).toBeUndefined();

      mode = "outage";
      vi.advanceTimersByTime(STATION_FEED_CACHE_TTL_MS + 1);
      const [stale] = await request();
      expect(stale?.arrivals[0]?.times).toEqual([1_700_000_300_000]);
      expect(stale?.arrivalsStale).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);

      const [stillStale] = await request();
      expect(stillStale?.arrivals[0]?.times).toEqual([1_700_000_300_000]);
      expect(stillStale?.arrivalsStale).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(STATION_FEED_FAILURE_TTL_MS + 1);
      const [repeatedFailure] = await request();
      expect(repeatedFailure?.arrivals[0]?.times).toEqual([1_700_000_300_000]);
      expect(repeatedFailure?.arrivalsStale).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(3);

      const [stillStaleAgain] = await request();
      expect(stillStaleAgain?.arrivals[0]?.times).toEqual([1_700_000_300_000]);
      expect(stillStaleAgain?.arrivalsStale).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(3);

      mode = "recovered";
      vi.advanceTimersByTime(STATION_FEED_FAILURE_TTL_MS + 1);
      const [fresh] = await request();
      expect(fresh?.arrivals[0]?.times).toEqual([1_700_001_000_000]);
      expect(fresh?.arrivalsStale).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slowly polled board through a rate limit, asking once an interval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      let isLimited = false;
      const upstream = vi.fn(async () =>
        isLimited
          ? new Response("rate limited", { status: 429 })
          : new Response(buildTripFeedBytes("ferry", 1_700_003_600).slice().buffer),
      );
      const feed = {
        kind: "trip_updates",
        url: "https://example.test/hourly-limit",
        format: "protobuf",
        pollIntervalSeconds: 180,
      } as const;
      const source = createGenericStationsSource({
        agencyId: "hourly-limit",
        stations: [unionStation],
        feeds: [feed],
        fetch: createFeedPollingFetch([feed], { fetch: upstream, memory: new Map() }),
        now: () => Date.now(),
      });
      const board = async () =>
        (
          await Effect.runPromise(
            source.fetchNearby({ lat: unionStation.lat, lon: unionStation.lon, radiusMeters: 500 }),
          )
        )[0];
      expect((await board())?.arrivalsStale).toBeUndefined();

      isLimited = true;
      vi.advanceTimersByTime(180_000);
      // Riders ask every 15 seconds for half an hour, well past the shared copy's five minutes.
      for (let asked = 0; asked < 120; asked += 1) {
        const limited = await board();
        expect(limited?.arrivals[0]?.times).toEqual([1_700_003_600_000]);
        expect(limited?.arrivalsStale).toBe(true);
        vi.advanceTimersByTime(15_000);
      }
      expect(upstream.mock.calls.length).toBeLessThanOrEqual(1 + 10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps known trips and marks the board stale when a feed is cut off mid-entity", async () => {
    const whole = concatBuffers(
      buildTripFeedBytes("first", 1_700_000_300, "trip-1"),
      buildTripFeedBytes("second", 1_700_000_600, "trip-2"),
    );
    let body = whole;
    const fetch = vi.fn(async () => new Response(new Uint8Array(body)));
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const source = createGenericStationsSource({
        agencyId: "cut-agency",
        stations: [unionStation],
        feeds: [
          { kind: "station_trip_updates", url: "https://example.test/cut", format: "protobuf" },
        ],
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => Date.now(),
      });
      const read = async () => {
        const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["UN"] }));
        return { times: card!.arrivals.flatMap((row) => row.times), stale: card!.arrivalsStale };
      };
      const both = [1_700_000_300_000, 1_700_000_600_000];
      expect(await read()).toEqual({ times: both, stale: undefined });

      body = whole.subarray(0, whole.length - 5);
      vi.advanceTimersByTime(STATION_FEED_CACHE_TTL_MS + 1);
      expect(await read()).toEqual({ times: both, stale: true });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a new isolate whose read is refused", () => {
    const start = 1_700_000_000_000;
    const departsAt = start + 200_000;
    let feed: "good" | "empty" | "refused";
    let match: ReturnType<typeof vi.fn>;
    const stored = new Map<string, Response>();

    beforeEach(() => {
      feed = "good";
      stored.clear();
      match = vi.fn(async (key: Request) => stored.get(key.url)?.clone());
      vi.stubGlobal("caches", {
        default: {
          match,
          put: async (key: Request, value: Response) => void stored.set(key.url, value),
        },
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(start);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    const readFromNewIsolate = async (
      otherFeeds: readonly string[] = [],
      shared?: ReturnType<typeof createSharedStationReads>,
    ) => {
      const source = createGenericStationsSource({
        agencyId: "refusing-agency",
        stations: [unionStation],
        feeds: ["https://example.test/refusing", ...otherFeeds].map((url) => ({
          kind: "trip_updates" as const,
          url,
          format: "protobuf" as const,
          departureGraceSeconds: 600,
          ...(shared && { sharedLastGood: true as const }),
        })),
        sharedReads: shared,
        fetch: vi.fn(async (input) => {
          if (feed === "empty" || String(input).endsWith("/other"))
            return new Response(new Uint8Array(encodeFeedHeader(start / 1_000)));
          return feed === "refused"
            ? new Response("refused", { status: 401 })
            : new Response(new Uint8Array(buildTripFeedBytes("good-trip", departsAt / 1_000)));
        }) as typeof fetch,
        now: Date.now,
      });
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: [unionStation.id] }));
      return { times: card!.arrivals.flatMap((row) => row.times), stale: card!.arrivalsStale };
    };

    it.each([
      ["the only feed", []],
      ["one of two feeds", ["https://example.test/other"]],
    ])("lists the last good calls until they are due, when %s refuses", async (_, others) => {
      expect(await readFromNewIsolate(others)).toEqual({ times: [departsAt], stale: undefined });
      expect(match).toHaveBeenCalledTimes(1);

      feed = "refused";
      vi.setSystemTime(start + 60_000);
      expect(await readFromNewIsolate(others)).toEqual({ times: [departsAt], stale: true });
      expect(match).toHaveBeenCalledTimes(3);

      vi.setSystemTime(departsAt + 1);
      expect(await readFromNewIsolate(others)).toEqual({ times: [], stale: true });
    });

    it.skipIf(!DatabaseSync)(
      "lists calls read in another data centre when this one has always been refused",
      async () => {
        const binding = createSyncSqliteBinding(
          new DatabaseSync!(":memory:") as unknown as SqliteDatabaseLike,
        );
        const queries: string[] = [];
        const store = makeD1SurfaceDataStoreService(
          { ...binding, prepare: (sql) => (queries.push(sql), binding.prepare(sql)) },
          { agencyId: "refusing-agency" },
        );
        const shared = createSharedStationReads("refusing-agency", Effect.succeed(store));
        const writes = () => queries.filter((sql) => sql.startsWith("INSERT")).length;
        // The Cache API is local to a data centre, so nothing stored there reaches the next one.
        const readInNewDataCentre = () => {
          stored.clear();
          return readFromNewIsolate([], shared);
        };

        expect(await readInNewDataCentre()).toEqual({ times: [departsAt], stale: undefined });
        vi.setSystemTime(start + 30_000);
        await readInNewDataCentre();
        expect(writes()).toBe(1);

        feed = "refused";
        vi.setSystemTime(start + 60_000);
        expect(await readInNewDataCentre()).toEqual({ times: [departsAt], stale: true });

        vi.setSystemTime(departsAt + 1);
        expect(await readInNewDataCentre()).toEqual({ times: [], stale: true });
      },
    );

    it("marks only the stations a refused feed covers, and keeps timetable-timed calls", async () => {
      const refused = new Set<string>();
      const at = (id: string) => ({
        ...unionStation,
        id,
        lines: [`${id}:LW`],
        platformIds: [`${id}:UN`],
      });
      let listed = departsAt;
      const newIsolate = async () => {
        const source = createGenericStationsSource({
          agencyId: "sectors",
          stations: [at("trains"), at("buses")],
          feeds: ["trains", "buses"].map((idNamespace) => ({
            kind: "trip_updates" as const,
            url: `https://sectors.test/${idNamespace}`,
            format: "protobuf" as const,
            idNamespace,
            predictionTimeSource: "static-with-delay" as const,
          })),
          getScheduledStopTimes: () => Effect.succeed(new Map()),
          fetch: vi.fn(async (input) =>
            refused.has(String(input).split("/").at(-1)!)
              ? new Response("slow down", { status: 429 })
              : new Response(
                  new Uint8Array(buildTripFeedBytes("trip", listed / 1_000, `${listed}`)),
                ),
          ) as typeof fetch,
          now: Date.now,
        });
        const cards = await Effect.runPromise(
          source.fetchByIds({ stationIds: ["trains", "buses"] }),
        );
        return cards.map((card) => [
          card.id,
          card.arrivals.flatMap((row) => row.times),
          card.arrivalsStale,
        ]);
      };

      expect(await newIsolate()).toEqual([
        ["trains", [departsAt], undefined],
        ["buses", [departsAt], undefined],
      ]);
      vi.setSystemTime(start + 30_000);
      refused.add("buses");
      listed = departsAt + 60_000;
      expect(await newIsolate()).toEqual([
        ["trains", [listed], undefined],
        ["buses", [departsAt], true],
      ]);
      vi.setSystemTime(start + 60_000);
      refused.add("trains");
      expect(await newIsolate()).toEqual([
        ["trains", [departsAt], true],
        ["buses", [departsAt], true],
      ]);
    });

    it("lists nothing after a complete read that was empty", async () => {
      await readFromNewIsolate();
      feed = "empty";
      vi.setSystemTime(start + 30_000);
      expect(await readFromNewIsolate()).toEqual({ times: [], stale: undefined });

      feed = "refused";
      vi.setSystemTime(start + 60_000);
      expect(await readFromNewIsolate()).toEqual({ times: [], stale: true });
    });
  });

  it("uses the GTFS direction id when a trip entity id is not directional", async () => {
    const source = createGenericStationsSource({
      agencyId: "go",
      stations: [unionStation],
      routeType: "rail",
      directionLiterals: { outbound: "Outbound", inbound: "Inbound" },
      feeds: [{ kind: "trip_updates", url: "https://example.test/go-trips", format: "protobuf" }],
      fetch: vi.fn(async () => {
        const bytes = buildTripFeedBytes("non-directional-trip", 1_900_000_300);
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 1_800_000_000_000,
    });

    const [station] = await Effect.runPromise(
      source.fetchNearby({ lat: unionStation.lat, lon: unionStation.lon, radiusMeters: 500 }),
    );

    expect(station?.arrivals).toEqual([
      { directionId: 0, label: "Outbound", times: [1_900_000_300_000] },
    ]);
  });

  it("returns a legitimate empty for unknown station ids", async () => {
    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [unionStation],
      feeds: [{ kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" }],
      fetch: vi.fn(async () => {
        const bytes = buildTripFeedBytes();
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 12_345,
    });

    const stations = await Effect.runPromise(
      source.fetchByIds({ stationIds: ["no-such-station"] }),
    );

    expect(stations).toEqual([]);
  });

  it("drops terminating arrivals and badges departures at both line termini", async () => {
    // Finch ends line 1: the North trip ends there (arrival, out of
    // service) while the South trip starts there and continues. Only the
    // departure direction may render.
    const finch = {
      id: "43277",
      schematicId: "finch",
      name: "Finch",
      lat: 43.780846,
      lon: -79.415291,
      lines: ["1"],
      platformIds: ["F1"],
    } as const;
    const sheppard = {
      id: "43278",
      schematicId: "sheppard-yonge",
      name: "Sheppard-Yonge",
      lat: 43.761539,
      lon: -79.411079,
      lines: ["1"],
      platformIds: ["SH1"],
    } as const;
    const vaughan = {
      id: "15209",
      schematicId: "vaughan",
      name: "Vaughan Metropolitan Centre",
      lat: 43.794239,
      // Align the simplified test sequence with the north/south direction
      // inferred from its adjacent station.
      lon: -79.411079,
      lines: ["1"],
      platformIds: ["V1"],
    } as const;
    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [finch, sheppard, vaughan],
      lineSequences: { "1": ["vaughan", "sheppard-yonge", "finch"] },
      feeds: [{ kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" }],
      fetch: vi.fn(async () => {
        const bytes = encodeFeed(1_700_000_000, [
          encodeSubwayTripUpdateEntity({
            entityId: "subway-vaughan|South",
            routeId: "1",
            stopId: "V1",
            stopSequence: 1,
            arrivalTimeSec: 1_700_000_250,
          }),
          encodeSubwayTripUpdateEntity({
            entityId: "subway-north|North",
            routeId: "1",
            stopId: "F1",
            stopSequence: 10,
            arrivalTimeSec: 1_700_000_300,
          }),
          encodeSubwayTripUpdateEntity({
            entityId: "subway-south|South",
            routeId: "1",
            stopId: "F1",
            stopSequence: 1,
            arrivalTimeSec: 1_700_000_400,
          }),
          encodeSubwayTripUpdateEntity({
            entityId: "subway-south|South",
            routeId: "1",
            stopId: "SH1",
            stopSequence: 2,
            arrivalTimeSec: 1_700_000_500,
          }),
        ]);
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 12_345,
    });

    const stations = await Effect.runPromise(
      source.fetchNearby({ lat: finch.lat, lon: finch.lon, radiusMeters: 500 }),
    );

    expect(stations.map((station) => station.stationName)).toContain("Finch");
    const finchCard = stations.find((station) => station.stationName === "Finch");
    expect(finchCard?.arrivals).toEqual([
      {
        directionId: 1,
        label: "Southbound",
        generatedLabel: "southbound",
        times: [1_700_000_400_000],
        lineId: "1",
      },
    ]);

    const [vaughanCard] = await Effect.runPromise(
      source.fetchNearby({ lat: vaughan.lat, lon: vaughan.lon, radiusMeters: 500 }),
    );
    expect(vaughanCard?.arrivals).toEqual([
      {
        directionId: 1,
        label: "Southbound",
        generatedLabel: "southbound",
        times: [1_700_000_250_000],
        lineId: "1",
      },
    ]);
  });

  it("matches predictions where stopId is the station id, schematicId, or platformId", async () => {
    const bessarion = {
      id: "14578",
      schematicId: "bessarion",
      name: "Bessarion",
      lat: 43.769199,
      lon: -79.376312,
      lines: ["4"],
      platformIds: ["13845", "13846"],
    } as const;

    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [bessarion],
      feeds: [
        {
          kind: "station_trip_updates",
          url: "https://example.test/subway",
          format: "protobuf",
        },
      ],
      fetch: vi.fn(async () => {
        const bytes = encodeFeed(1_700_000_000, [
          // Platform ID prediction
          encodeSubwayTripUpdateEntity({
            entityId: "subway-east",
            routeId: "4",
            stopId: "13845",
            stopSequence: 1,
            arrivalTimeSec: 1_700_000_300,
          }),
          // Station ID prediction
          encodeSubwayTripUpdateEntity({
            entityId: "subway-west",
            routeId: "4",
            stopId: "14578",
            stopSequence: 2,
            arrivalTimeSec: 1_700_000_400,
          }),
        ]);
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 12_345,
    });

    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["bessarion"] }));
    expect(cards).toHaveLength(1);
    const times = cards[0]?.arrivals.flatMap((a) => a.times) ?? [];
    expect(times).toContain(1_700_000_300_000);
    expect(times).toContain(1_700_000_400_000);
  });

  it("orders transfer station directions consistently: Northbound, Southbound, Westbound, Eastbound with lineId on each group", async () => {
    const bloorYonge = {
      id: "BY",
      schematicId: "bloor-yonge",
      name: "Bloor-Yonge",
      lat: 43.6709,
      lon: -79.3857,
      lines: ["1", "2"],
      platformIds: ["BY1", "BY2"],
    } as const;

    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [bloorYonge],
      feeds: [
        { kind: "station_trip_updates", url: "https://example.test/subway", format: "protobuf" },
      ],
      fetch: vi.fn(async () => {
        const bytes = encodeFeed(1_700_000_000, [
          // Eastbound Line 2 arrives earliest (should NOT be first)
          encodeSubwayTripUpdateEntity({
            entityId: "subway-east|East",
            routeId: "2",
            stopId: "BY2",
            stopSequence: 1,
            arrivalTimeSec: 1_700_000_100,
          }),
          // Southbound Line 1 arrives second
          encodeSubwayTripUpdateEntity({
            entityId: "subway-south|South",
            routeId: "1",
            stopId: "BY1",
            stopSequence: 1,
            arrivalTimeSec: 1_700_000_200,
          }),
          // Westbound Line 2 arrives third
          encodeSubwayTripUpdateEntity({
            entityId: "subway-west|West",
            routeId: "2",
            stopId: "BY2",
            stopSequence: 2,
            arrivalTimeSec: 1_700_000_300,
          }),
          // Northbound Line 1 arrives latest (must be FIRST in order)
          encodeSubwayTripUpdateEntity({
            entityId: "subway-north|North",
            routeId: "1",
            stopId: "BY1",
            stopSequence: 2,
            arrivalTimeSec: 1_700_000_400,
          }),
        ]);
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 12_345,
    });

    const [card] = await Effect.runPromise(
      source.fetchNearby({ lat: bloorYonge.lat, lon: bloorYonge.lon, radiusMeters: 500 }),
    );

    expect(card?.arrivals).toBeDefined();
    expect(card?.arrivals.map((a) => ({ label: a.label, lineId: a.lineId }))).toEqual([
      { label: "Northbound", lineId: "1" },
      { label: "Southbound", lineId: "1" },
      { label: "Westbound", lineId: "2" },
      { label: "Eastbound", lineId: "2" },
    ]);
  });

  it("marks only the station whose departures feed failed as stale", async () => {
    const stationA = {
      id: "station-a",
      name: "Station A",
      lat: 43.7,
      lon: -79.4,
      lines: ["1"],
      platformIds: ["platform-a"],
    } as const;
    const stationB = {
      id: "station-b",
      name: "Station B",
      lat: 43.71,
      lon: -79.4,
      lines: ["1"],
      platformIds: ["platform-b"],
    } as const;
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const stopId = url.split("/").at(-1);
      if (stopId === "platform-a") return new Response("unavailable", { status: 503 });
      return new Response(
        JSON.stringify([
          {
            line: "1",
            direction: "0",
            nextTrains: "5",
            directionText: "Northbound to Terminal",
            stopCode: stopId,
          },
        ]),
        { status: 200 },
      );
    });
    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [stationA, stationB],
      feeds: [
        {
          kind: "station_departures",
          url: "https://example.test/next-train/{stopId}",
          format: "json",
          lineIds: ["1"],
        },
      ],
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => 1_700_000_000_000,
    });

    const stations = await Effect.runPromise(
      source.fetchByIds({ stationIds: ["station-a", "station-b"] }),
    );
    const byName = new Map(stations.map((station) => [station.stationName, station]));

    expect(byName.get("Station A")?.arrivalsStale).toBe(true);
    expect(byName.get("Station B")?.arrivalsStale).toBeUndefined();
    expect(byName.get("Station B")?.arrivals).toEqual([
      {
        directionId: 0,
        label: "Northbound",
        generatedLabel: "northbound",
        times: [1_700_000_301_000],
      },
    ]);
  });

  it("reads a hub's stops in one request and keeps the last board of any stop left unread", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-10-15T12:00:00Z");
    vi.setSystemTime(start);
    type Row = { stop: number; trip: string; status: string; estimated?: number };
    const row = (
      stop: number,
      trip: string,
      minutes: number,
      live = true,
    ): Row & { due: number } => ({
      stop,
      trip,
      status: live ? "estimated" : "scheduled",
      due: start + minutes * 60_000,
      ...(live ? { estimated: start + minutes * 60_000 } : {}),
    });
    let rows: Row[] = [];
    let unnamed: number[] = [];
    let cut = false;
    let knows9 = true;
    let edge: Response | undefined;
    vi.stubGlobal("caches", {
      default: {
        match: async () => edge?.clone(),
        put: async (_key: Request, copy: Response) => void (edge = copy),
      },
    });
    const asked: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const ids = decodeURIComponent(url.split("/").at(-1)!).split(",").map(Number);
      asked.push(ids.join());
      // The publisher refuses a whole request that names one stop it doesn't know.
      if (ids.includes(9) && !knows9) return Response.json({ set: { error: "Unknown stop 9" } });
      const body = JSON.stringify({
        set: {
          stops: ids.filter((id) => !unnamed.includes(id)).map((id) => ({ id })),
          calls: rows
            .filter(({ stop }) => ids.includes(stop))
            .map((call) => ({ ...call, route: "R1", direction: call.stop === 9 ? 1 : 0 })),
        },
      });
      return new Response(cut ? body.slice(0, -20) : body);
    });
    const station = { id: "hub", name: "Hub", lat: 43.7, lon: -79.4, lines: ["R1"] };
    const newIsolate = () =>
      createGenericStationsSource({
        agencyId: "sample",
        stations: [{ ...station, platformIds: ["1", "2", "9"] }],
        feeds: [
          {
            kind: "station_departures",
            url: "https://feeds.example.test/calls/{stopId}",
            format: "json",
            stopBatch: {
              maxStops: 50,
              stopField: "stop",
              answeredPath: "set.stops",
              answeredField: "id",
            },
            responseMapping: {
              routesPath: "set.calls",
              departuresField: "$",
              routeIdField: "route",
              timeField: "estimated",
              scheduledTimeField: "due",
              timeFormat: "epoch-milliseconds",
              realtimeMarkerField: "estimated",
              cancelledField: "status",
              directionField: "direction",
              tripIdField: "trip",
            },
          },
        ],
        fetch: ((input: string | URL | Request) => fetch(input)) as typeof globalThis.fetch,
        now: () => Date.now(),
        routeType: "bus",
      });
    const minute = (time: number) => (time - start) / 60_000;
    const read = async (source: ReturnType<typeof newIsolate>) => {
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
      vi.setSystemTime(Date.now() + 13_000);
      return {
        times: card!.arrivals.flatMap((group) => group.times.map(minute)).sort((a, b) => a - b),
        stale: card!.arrivalsStale,
      };
    };
    try {
      rows = [row(1, "a", 5), { ...row(1, "b", 7), status: "canceled" }, row(2, "added", 9)];
      rows.push(row(2, "later", 40, false), row(9, "c", 20));
      expect(await read(newIsolate())).toEqual({ times: [5, 9, 20, 40], stale: undefined });

      const source = newIsolate();
      asked.length = 0;
      knows9 = false;
      // Stop 9 is found and left out, and the edge copy stands in for it.
      expect(await read(source)).toEqual({ times: [5, 9, 20, 40], stale: true });
      expect(asked).toEqual(["1,2,9", "1,2", "9"]);

      // Stop 1 is read again and its trip was cancelled; stop 2 is missing from the answer.
      rows = [{ ...row(1, "a", 5), status: "canceled" }];
      unnamed = [2];
      expect(await read(source)).toEqual({ times: [9, 20, 40], stale: true });
      expect(asked.slice(3)).toEqual(["1,2"]);

      // The older edge copy still holds that cancelled trip.
      cut = true;
      expect(await read(source)).toEqual({ times: [9, 20, 40], stale: true });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("settles platform failures, keeps successful departures, and bounds station fanout", async () => {
    const platformIds = Array.from({ length: 12 }, (_, index) => `platform-${index}`);
    const station = {
      id: "fictional-hub",
      name: "Fictional Hub",
      lat: 43.7,
      lon: -79.4,
      lines: ["R1"],
      platformIds,
    } as const;
    let active = 0;
    let maxActive = 0;
    const fetch = vi.fn(async (input: string | URL | Request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const stopId = url.split("/").at(-1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      if (stopId === "platform-4") return new Response("upstream", { status: 503 });
      return new Response(
        JSON.stringify([
          {
            line: "R1",
            direction: 0,
            nextTrains: [3],
            directionText: "Northbound to Terminal",
            stopCode: stopId,
          },
        ]),
        { status: 200 },
      );
    });
    const source = createGenericStationsSource({
      agencyId: "fictional-transit",
      stations: [station],
      feeds: [
        {
          kind: "station_departures",
          url: "https://feeds.example.test/departures/{stopId}",
          format: "json",
          lineIds: ["R1"],
        },
      ],
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => Date.parse("2026-10-15T12:00:00Z"),
      routeType: "bus",
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: [station.id] }));

    expect(fetch).toHaveBeenCalledTimes(platformIds.length);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(STATION_DEPARTURES_CONCURRENCY);
    expect(card?.arrivalsStale).toBe(true);
    expect(card?.arrivals.length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("station departures are partial"),
      expect.objectContaining({ agencyId: "fictional-transit", failedRequests: 1 }),
    );
    warn.mockRestore();
  });

  it("keeps an active terminal departure and omits the inbound arrival for sequence-less departures", async () => {
    const rows = [
      { direction: "0", nextTrains: "5", directionText: "Outbound to Oshawa" },
      { direction: "1", nextTrains: "2", directionText: "Inbound to Union" },
    ];

    const terminal = {
      id: "UN",
      schematicId: "union",
      name: "Union",
      lat: 43.645195,
      lon: -79.3806,
      lines: ["LE"],
      platformIds: ["UN"],
    } as const;
    const oshawa = {
      id: "OS",
      schematicId: "oshawa",
      name: "Oshawa GO",
      lat: 43.87,
      lon: -78.88,
      lines: ["LE"],
      platformIds: ["OS"],
    } as const;
    const source = createGenericStationsSource({
      agencyId: "go",
      stations: [terminal, oshawa],
      lineSequences: { LE: ["oshawa", "union"] },
      feeds: [
        {
          kind: "station_departures",
          url: "https://example.test/next-train/{stopId}",
          format: "json",
          lineIds: ["LE"],
        },
      ],
      fetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify(
              rows.map((row) => ({
                line: "LE",
                ...row,
                stopCode: "UN",
              })),
            ),
            { status: 200 },
          ),
      ) as unknown as typeof globalThis.fetch,
      now: () => 1_700_000_000_000,
      directionLiterals: { inbound: "Inbound", outbound: "Outbound" },
      routeType: "rail",
    });

    const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["union"] }));

    expect(station?.arrivals).toEqual([
      { directionId: 0, label: "→ Oshawa", times: [1_700_000_301_000], lineId: "LE" },
    ]);
  });

  it("ignores empty TTC next-train values instead of rendering false Due departures", async () => {
    const now = 1_700_000_000_000;
    const albion = {
      id: "16814",
      schematicId: "albion",
      name: "Albion",
      lat: 43.741295,
      lon: -79.58934,
      lines: ["6"],
      platformIds: ["16295", "16296"],
    } as const;
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const stopCode = url.split("/").at(-1);
      const direction = stopCode === "16295" ? "0" : "1";
      const nextTrains = stopCode === "16295" ? "" : "   ";
      return new Response(
        JSON.stringify([
          {
            line: "6",
            direction,
            nextTrains,
            directionText:
              direction === "0" ? "Eastbound to Finch West" : "Westbound to Humber College",
            stopCode,
          },
        ]),
        { status: 200 },
      );
    });

    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [albion],
      feeds: [
        {
          kind: "station_departures",
          url: "https://example.test/next-train/{stopId}",
          format: "json",
          lineIds: ["6"],
        },
      ],
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => now,
      directionLiterals: { east: "Eastbound", west: "Westbound" },
      routeType: "subway",
    });

    const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["albion"] }));

    expect(station?.arrivals).toEqual([]);
  });

  it("lists one visit across two kerbs once and keeps a circuit's later pass", async () => {
    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [{ ...unionStation, lines: ["LW"], platformIds: ["UN", "UN-EAST"] }],
      feeds: [{ kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" }],
      fetch: vi.fn(async () => {
        const kerb = (entityId: string, stopId: string, sequence: number, seconds: number) => {
          const trip = concatBuffers(encodeString(1, "loop-trip"), encodeString(5, "LW"));
          const arrival = concatBuffers(encodeVarintField(1, 0), encodeVarintField(2, seconds));
          const update = concatBuffers(
            encodeVarintField(1, sequence),
            encodeMessage(2, arrival),
            encodeString(4, stopId),
          );
          return encodeMessage(
            2,
            concatBuffers(
              encodeString(1, entityId),
              encodeMessage(3, concatBuffers(encodeMessage(1, trip), encodeMessage(2, update))),
            ),
          );
        };
        const merged = concatBuffers(
          encodeFeedHeader(1_700_000_000),
          kerb("west", "UN", 2, 1_700_000_420),
          kerb("east", "UN-EAST", 1, 1_700_000_300),
          kerb("return", "UN", 9, 1_700_001_320),
        );
        return {
          ok: true,
          arrayBuffer: async () =>
            merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 12_345,
    });

    const [station] = await Effect.runPromise(
      source.fetchNearby({ lat: 43.6455, lon: -79.3806, radiusMeters: 500 }),
    );

    expect(station?.arrivals.flatMap((arrival) => arrival.times)).toEqual([
      1_700_000_300_000, 1_700_001_320_000,
    ]);
  });
});

describe("one trip id that several vehicles may run", () => {
  const epoch = 1_700_000_000;
  // [seconds from the first read, vehicle named by the feed]
  type Call = readonly [number, string?];
  const feedOf = (calls: readonly Call[]) =>
    encodeFeed(
      epoch,
      calls.map(([seconds, vehicleId], index) => {
        const stopTime = concatBuffers(
          encodeVarintField(1, 2),
          encodeMessage(2, encodeVarintField(2, epoch + seconds)),
          encodeString(4, "UN"),
        );
        const update = concatBuffers(
          encodeMessage(1, concatBuffers(encodeString(1, "shared"), encodeString(5, "LW"))),
          encodeMessage(2, stopTime),
          ...(vehicleId ? [encodeMessage(3, encodeString(1, vehicleId))] : []),
        );
        return encodeMessage(
          2,
          concatBuffers(encodeString(1, `call-${index}`), encodeMessage(3, update)),
        );
      }),
    );
  let hosts = 0;
  const station = (first: () => readonly Call[], second: () => readonly Call[] | undefined) => {
    const host = `https://shared-trip-${++hosts}.example.test`;
    const source = createGenericStationsSource({
      agencyId: "ttc",
      stations: [{ ...unionStation, lines: ["LW"], platformIds: ["UN"] }],
      feeds: ["first", "second"].map((name) => ({
        kind: "trip_updates" as const,
        url: `${host}/${name}`,
        format: "protobuf" as const,
      })),
      fetch: (async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const calls = url.endsWith("/first") ? first() : second();
        return calls
          ? new Response(new Uint8Array(feedOf(calls)))
          : new Response("gone", { status: 404 });
      }) as unknown as typeof fetch,
      now: () => epoch * 1000,
    });
    return async () => {
      const [card] = await Effect.runPromise(
        source.fetchNearby({ lat: 43.6455, lon: -79.3806, radiusMeters: 500 }),
      );
      return card!.arrivals.flatMap((group) => group.times).map((time) => time / 1000 - epoch);
    };
  };

  it.each<[string, Call[], number[]]>([
    ["unnamed then named", [[300], [420, "1"]], [420]],
    ["named then unnamed", [[300, "1"], [420]], [300]],
    [
      "two named",
      [
        [300, "1"],
        [420, "2"],
      ],
      [300, 420],
    ],
  ])("counts vehicles in one read: %s", async (_, calls, expected) => {
    expect(
      await station(
        () => calls,
        () => [],
      )(),
    ).toEqual(expected);
  });

  it.each<[string, Call, Call, number[]]>([
    ["a vehicle gets named", [420], [1320, "1"], [1320]],
    ["a vehicle loses its name", [420, "1"], [1320], [1320]],
    ["another vehicle is named", [420, "1"], [1320, "2"], [420, 1320]],
  ])("merges an incomplete read when %s", async (_, kept, read, expected) => {
    vi.useFakeTimers({ now: epoch * 1000 });
    try {
      let calls = [kept];
      let second: Call[] | undefined = [];
      const times = station(
        () => calls,
        () => second,
      );
      await times();
      vi.setSystemTime(epoch * 1000 + 60_000);
      calls = [read];
      second = undefined;
      expect(await times()).toEqual(expected);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("station cards on a feed that drops undelayed trips", () => {
  const schematic = makeStationSchematic(["Served", "Empty"], "A");
  const [served] = schematic.stationIndex!;
  const card = async (stationId: string, mode?: "drop-untracked" | "drop-undelayed-trips") => {
    const trip = concatBuffers(encodeString(1, "t1"), encodeString(5, "A"));
    const departure = concatBuffers(encodeVarintField(1, 60), encodeVarintField(2, 1_700_000_300));
    const update = concatBuffers(
      encodeMessage(1, trip),
      encodeMessage(
        2,
        concatBuffers(encodeMessage(3, departure), encodeString(4, served!.platformIds[0]!)),
      ),
    );
    const bytes = encodeFeed(1_700_000_000, [
      encodeMessage(2, concatBuffers(encodeString(1, "t1"), encodeMessage(3, update))),
    ]);
    const source = createAgencyProvider({
      manifest: makeTestManifest({
        realtime: {
          feeds: [
            {
              kind: "trip_updates",
              url: "https://example.test/trips",
              format: "protobuf",
              ...(mode ? { scheduleOnlyPredictions: mode } : {}),
            },
          ],
        },
      }),
      schematic,
    }).createStationsSource!({
      fetch: (async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
    });
    return (await Effect.runPromise(source.fetchByIds({ stationIds: [stationId] })))[0]!;
  };

  it("says a card with departures shows tracked trips only", async () => {
    const served = await card("served", "drop-undelayed-trips");
    expect(served.arrivals).toHaveLength(1);
    expect(served.livePredictionsOnly).toBe(true);
  });

  it("marks the empty card when untracked calls drop", async () => {
    expect((await card("empty", "drop-untracked")).livePredictionsOnly).toBe(true);
  });

  it("leaves the served card unmarked on any other feed", async () => {
    expect((await card("served")).livePredictionsOnly).toBeUndefined();
  });
});

describe("a board that lists its timetable on a day the operator is closed", () => {
  const schematic = makeStationSchematic(["Hub", "Next"], "A");
  const stopId = schematic.stationIndex![0]!.platformIds[0]!;
  const now = Date.parse("2026-12-23T21:00:00-05:00");
  const calls = [
    { trip: "tonight", at: "2026-12-23T22:00:00-05:00" },
    { trip: "tonight-past-midnight", at: "2026-12-24T00:40:00-05:00" },
    { trip: "closed-morning", at: "2026-12-24T06:49:00-05:00" },
    { trip: "tracked", at: "2026-12-24T07:00:00-05:00", bus: "942" },
    { trip: "closed-past-midnight", at: "2026-12-25T00:40:00-05:00" },
  ];
  const provider = (routeIds?: string[]) =>
    createAgencyProvider({
      manifest: makeTestManifest({
        alertInterpretation: {
          rules: [],
          statedClosures: [
            {
              date: "2026-12-24",
              text: "No service on December 24.",
              url: "https://example.test/holidays",
              ...(routeIds ? { routeIds } : {}),
            },
          ],
        },
        realtime: {
          feeds: [
            {
              kind: "station_departures",
              format: "json",
              url: "https://example.test/stops/{stopId}",
              pollIntervalSeconds: 30,
              requestsPerMinute: 60,
              responseMapping: {
                routesPath: "$",
                routeIdField: "route",
                departuresField: "$",
                timeField: "at",
                tripIdField: "trip",
                realtimeMarkerField: "bus",
              },
            },
          ],
        },
      }),
      schematic,
    });
  const context = {
    fetch: (async () =>
      Response.json(calls.map((call) => ({ route: "A", ...call })))) as unknown as typeof fetch,
    now: () => now,
  };
  const open = calls
    .filter(({ trip }) => !trip.startsWith("closed"))
    .map(({ at }) => Date.parse(at));

  it("drops that service day's untracked calls from station cards", async () => {
    const timesFor = async (routeIds?: string[]) => {
      const source = provider(routeIds).createStationsSource!(context);
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
      return card!.arrivals.flatMap(({ times }) => times);
    };
    expect(await timesFor()).toEqual(open);
    // A closure of another route changes nothing; the card lists the first three.
    expect(await timesFor(["B"])).toEqual(calls.slice(0, 3).map(({ at }) => Date.parse(at)));
  });

  it("drops them from route stops", async () => {
    const stops = [{ id: stopId, name: "Hub", lat: 43.5, lon: -79.5 }];
    const { arrivals } = await Effect.runPromise(
      provider().createRealtimeSource!(context).fetchRealtime(
        {
          agencyId: "sample",
          generatedAt: now,
          routes: [
            {
              routeId: "A",
              shortName: "A",
              longName: "A",
              color: "000000",
              textColor: "FFFFFF",
              routeType: "bus",
              polyline: "",
              directionId: 0,
              headsign: "",
              stops,
            },
          ],
        },
        { stopIds: new Set([stopId]) },
      ),
    );
    expect(arrivals.map(({ predictedTime }) => predictedTime)).toEqual(open);
  });
});

describe("nested station departures", () => {
  it.each([
    { stopTimes: [] },
    { stopTimes: [{ estimatedDepartTimeUtc: "2026-10-14T01:05:00Z", isCancelled: true }] },
  ])(
    "does not restore absent or cancelled calls from the bulk trip feed",
    async ({ stopTimes }) => {
      const now = Date.parse("2026-10-14T01:00:00Z");
      const binary = encodeFeed(now / 1000, [
        encodeSubwayTripUpdateEntity({
          entityId: "call",
          tripId: "example-trip",
          routeId: "rail",
          stopId: middle.platformIds[0]!,
          arrivalTimeSec: now / 1000 + 300,
        }),
      ]);
      const source = createGenericStationsSource({
        agencyId: "fictional",
        stations: [middle],
        now: () => now,
        feeds: [
          { kind: "trip_updates", format: "protobuf", url: "https://example.test/trips" },
          {
            kind: "station_departures",
            format: "json",
            url: "https://example.test/estimates/{stopId}",
            responseMapping: {
              routesPath: "routeStopSchedules",
              routeIdField: "routeNumber",
              departuresField: "stopTimes",
              timeField: "estimatedDepartTimeUtc",
              cancelledField: "isCancelled",
            },
          },
        ],
        fetch: async (url) =>
          String(url).endsWith("/trips")
            ? new Response(new Uint8Array(binary).buffer)
            : new Response(
                JSON.stringify({ routeStopSchedules: [{ routeNumber: "rail", stopTimes }] }),
              ),
      });
      const result = await Effect.runPromise(source.fetchByIds({ stationIds: [middle.id] }));
      expect(result[0]?.arrivals).toEqual([]);
    },
  );

  it.each([
    ["takes an empty board as quiet beside one that lists buses", [[], "bus"], false, [5]],
    ["counts a station's boards as failed when all are empty", [[], []], true, []],
    ["still counts a refused board as failed beside an empty one", [[], "bus", 500], true, [5]],
    ["does not take an empty board as quiet when the others fail", [[], 500], true, []],
  ] as const)("%s", async (name, answers, isStale, minutes) => {
    const now = Date.parse("2026-10-14T01:00:00Z");
    const source = createGenericStationsSource({
      agencyId: "fictional",
      stations: [{ ...middle, platformIds: answers.map((_, index) => String(index)) }],
      now: () => now,
      feeds: [
        {
          kind: "station_departures",
          format: "json",
          url: `https://${name.replaceAll(/\W/g, "-")}.test/{stopId}`,
          emptyBoardIsError: true,
          responseMapping: {
            routesPath: "$",
            routeIdField: "route",
            departuresField: "calls",
            timeField: "at",
          },
        },
      ],
      fetch: async (url) => {
        const answer = answers[Number(String(url).at(-1))]!;
        if (answer === 500) return new Response("", { status: 500 });
        return Response.json(
          answer === "bus"
            ? [{ route: middle.lines[0], calls: [{ at: "2026-10-14T01:05:00Z" }] }]
            : answer,
        );
      },
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: [middle.id] }));
    expect(card!.arrivalsStale === true).toBe(isStale);
    expect(
      card!.arrivals.flatMap(({ times }) => times.map((time) => (time - now) / 60_000)),
    ).toEqual(minutes);
  });

  it("marks changed nested wire formats stale instead of fresh empty", async () => {
    const payload = {};

    const source = createGenericStationsSource({
      agencyId: "fictional",
      stations: [middle],
      now: () => Date.parse("2026-10-14T01:00:00Z"),
      feeds: [
        {
          kind: "station_departures",
          format: "json",
          url: "https://example.test/estimates/{stopId}",
          responseMapping: {
            routesPath: "routeStopSchedules",
            routeIdField: "routeNumber",
            departuresField: "stopTimes",
            timeField: "estimatedDepartTimeUtc",
          },
        },
      ],
      fetch: async () => new Response(JSON.stringify(payload)),
    });
    const result = await Effect.runPromise(source.fetchByIds({ stationIds: [middle.id] }));
    expect(result[0]).toEqual(expect.objectContaining({ arrivals: [], arrivalsStale: true }));
  });

  it("posts stop and local date and omits cancelled, off-route and closed calls", async () => {
    const now = Date.parse("2026-10-14T01:00:00Z");
    const fetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            routeStopSchedules: [
              {
                routeNumber: "rail",
                directionName: "South Terminal",
                stopTimes: [
                  { estimatedDepartTimeUtc: "2026-10-14T01:05:00Z", isRealtime: true },
                  { estimatedDepartTimeUtc: "2026-10-14T01:06:00Z", isCancelled: true },
                  { estimatedDepartTimeUtc: "2026-10-14T01:07:00Z", isOffRoute: true },
                  { estimatedDepartTimeUtc: "2026-10-14T01:08:00Z", isStopClosed: true },
                  { estimatedDepartTimeUtc: "2026-10-14T01:09:00Z", isLastPoint: true },
                ],
              },
            ],
          }),
        ),
    );
    const source = createGenericStationsSource({
      agencyId: "fictional",
      stations: [middle],
      now: () => now,
      feeds: [
        {
          kind: "station_departures",
          format: "json",
          method: "POST",
          url: "https://example.test/estimates",
          bodyTemplate: { stopCode: "{stopId}", date: "{date}" },
          dateTimezone: "America/Toronto",
          responseMapping: {
            routesPath: "routeStopSchedules",
            routeIdField: "routeNumber",
            departuresField: "stopTimes",
            timeField: "estimatedDepartTimeUtc",
            headsignField: "directionName",
            realtimeField: "isRealtime",
            cancelledField: "isCancelled",
            offRouteField: "isOffRoute",
            stopClosedField: "isStopClosed",
            terminalField: "isLastPoint",
          },
        },
      ],
      fetch: fetch as typeof globalThis.fetch,
    });
    const result = await Effect.runPromise(source.fetchByIds({ stationIds: [middle.id] }));
    expect(result[0]?.arrivals.flatMap((group) => group.times)).toEqual([now + 300_000]);
    expect(fetch.mock.calls[0]).toEqual([
      "https://example.test/estimates",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ stopCode: middle.platformIds[0], date: "2026-10-13" }),
      }),
    ]);
    const { headers } = fetch.mock.calls[0]![1] as RequestInit;
    expect(new Headers(headers).get("Content-Type")).toBe("application/json");
  });
});

const townStop = (id: string, name: string, lat: number) => ({
  id,
  schematicId: id,
  name,
  lat,
  lon: -76,
  lines: ["4"],
  platformIds: [`${id}-kerb`],
});

/** One trip update; a call is its stop, sequence and minutes from now. */
function townTrip(
  descriptor: Uint8Array,
  calls: readonly (readonly [stopId: string, sequence: number, minutes: number])[],
  entityId = "trip",
) {
  return encodeMessage(
    2,
    concatBuffers(
      encodeString(1, entityId),
      encodeMessage(
        3,
        concatBuffers(
          encodeMessage(1, descriptor),
          ...calls.map(([stopId, sequence, minutes]) =>
            encodeMessage(
              2,
              concatBuffers(
                encodeVarintField(1, sequence),
                encodeMessage(3, encodeVarintField(2, 1_700_000_000 + minutes * 60)),
                encodeString(4, stopId),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

const tripDescriptor = (tripId: string, relationship = 0) =>
  concatBuffers(
    encodeString(1, tripId),
    encodeVarintField(4, relationship),
    encodeString(5, "4"),
    encodeVarintField(6, 0),
  );

async function townRows(
  entities: readonly Uint8Array[],
  options: Partial<Parameters<typeof createGenericStationsSource>[0]> = {},
) {
  const bytes = encodeFeed(1_700_000_000, [...entities]);
  const source = createGenericStationsSource({
    agencyId: "town",
    routeType: "bus",
    stations: [townStop("main", "Main Street", 44), townStop("uptown", "Uptown Terminal", 44.05)],
    feeds: [{ kind: "trip_updates", url: "https://example.test/town-trips", format: "protobuf" }],
    fetch: vi.fn(async () => new Response(new Uint8Array(bytes))) as typeof fetch,
    now: () => 1_700_000_000_000,
    getTripTerminals: () => Effect.succeed(new Map()),
    ...options,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["main"] }));
  return card.arrivals.map(({ label, generatedLabel, isLoop, times }) => ({
    label,
    ...(generatedLabel ? { generatedLabel } : {}),
    ...(isLoop ? { isLoop } : {}),
    minutes: times.map((time) => (time - 1_700_000_000_000) / 60_000),
  }));
}

it("labels a trip whose static sign states only Ouest", async () => {
  const expected = { label: "Westbound", generatedLabel: "westbound" };

  const rows = await townRows([townTrip(tripDescriptor("signed"), [["main-kerb", 3, 5]])], {
    getTripTerminals: () =>
      Effect.succeed(
        new Map([["signed", { stopId: "harbour-kerb", stopSequence: 9, headsign: "Ouest" }]]),
      ),
  });

  expect(rows).toEqual([{ ...expected, minutes: [5] }]);
});

it("labels a live bus signed only by a line drawn as a ring", async () => {
  const now = 1_700_000_000_000;
  const schematic = makeStationSchematic(["Hub", "Mill", "Quay"], "7");
  const corners = [
    { x: 0, y: 0 },
    { x: 40, y: 90 },
    { x: 80, y: 20 },
    { x: 0, y: 0 },
  ];
  const source = createAgencyProvider({
    manifest: makeTestManifest({
      stationService: { routeType: "bus" },
      realtime: {
        feeds: [
          {
            kind: "station_departures",
            format: "json",
            url: "https://ring-sign.test/stops/{stopId}",
            responseMapping: {
              routesPath: "$",
              routeIdField: "route",
              departuresField: "$",
              timeField: "at",
              headsignField: "sign",
            },
          },
        ],
      },
    }),
    schematic: { ...schematic, lines: [{ ...schematic.lines[0]!, points: corners }] },
  }).createStationsSource!({
    fetch: (async () =>
      Response.json([
        { route: "7", at: new Date(now + 60_000).toISOString(), sign: "Route 7" },
      ])) as unknown as typeof fetch,
    now: () => now,
  });

  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));

  expect(card!.arrivals).toMatchObject([{ label: "Loop", isLoop: true }]);
});

describe("a timetabled trip with no destination ending at a stop no station covers", () => {
  const end = { stopId: "harbour-kerb", stopSequence: 9 };
  const rowsFor = (
    terminal: object,
    getStopNames: () => Effect.Effect<Map<string, string>, Error>,
  ) =>
    townRows([townTrip(tripDescriptor("plain"), [["main-kerb", 3, 5]])], {
      getTripTerminals: () => Effect.succeed(new Map([["plain", { ...end, ...terminal }]])),
      getStopNames,
    });
  const named = () => Effect.succeed(new Map([["harbour-kerb", "Harbour"]]));

  it.each([
    ["is blank", {}],
    ["names only its route and day", { headsign: "Route 4 Weekday Trip" }],
    ["ends in another route's number", { headsign: "Market to Route 81" }],
  ])("names its last stop when its sign %s", async (_name, terminal) => {
    expect(await rowsFor(terminal, named)).toMatchObject([{ label: "→ Harbour", minutes: [5] }]);
  });

  it("keeps the departure when stop names can't be read", async () => {
    const rows = await rowsFor({}, () => Effect.fail(new Error("store unavailable")));

    expect(rows).toEqual([{ label: "", minutes: [5] }]);
  });
});

describe("trips the timetable lacks", () => {
  const getStopNames = () => Effect.succeed(new Map([["harbour-kerb", "Harbour"]]));

  it("labels a trip that comes back here", async () => {
    const end = ["main-kerb", 9, 20] as const;
    const expected = { label: "Loop", isLoop: true } as const;

    const [first] = await townRows(
      [townTrip(tripDescriptor("extra", 1), [["main-kerb", 3, 5], end])],
      { getStopNames },
    );

    expect(first).toMatchObject(expected);
    expect(first.minutes[0]).toBe(5);
  });

  it.each([
    ["ends at another station", 1, ["uptown-kerb", 9, 20], { label: "→ Uptown Terminal" }],
  ] as const)("labels a trip that %s", async (_name, relationship, end, expected) => {
    const [first] = await townRows(
      [townTrip(tripDescriptor("extra", relationship), [["main-kerb", 3, 5], end])],
      { getStopNames },
    );

    expect(first).toMatchObject(expected);
    expect(first.minutes[0]).toBe(5);
  });
});

describe("a metro terminal whose bulk feed lists only arriving trains", () => {
  const now = 1_700_000_000_000;
  const schematic = makeStationSchematic(["North End", "Middle", "South End"]);
  const call = (tripId: string, minutes: number, stopSequence: number) =>
    encodeSubwayTripUpdateEntity({
      entityId: tripId,
      routeId: "1",
      stopId: "arrive",
      stopSequence,
      arrivalTimeSec: now / 1000 + minutes * 60,
    });
  const read = async (
    name: string,
    routeType: "subway" | "rail",
    board: string,
    calls: Uint8Array[],
    turnaroundLineIds?: [string],
    platformIds = ["leave", "arrive"],
  ) => {
    const requests: string[] = [];
    const provider = createAgencyProvider({
      manifest: makeTestManifest({
        stationService: { routeType, turnaroundLineIds },
        realtime: {
          feeds: [
            {
              kind: "station_trip_updates",
              url: `https://${name}.test/trips`,
              format: "protobuf",
            },
            {
              kind: "station_departures",
              url: `https://${name}.test/board/{stopId}`,
              format: "json",
              lineIds: ["1"],
              departurePlatformIds: ["leave"],
              skippedStopIds: ["bus-bay"],
            },
          ],
        },
      }),
      schematic: {
        ...schematic,
        stationIndex: schematic.stationIndex!.map((station, index) =>
          index === 0 ? { ...station, platformIds } : station,
        ),
      },
    });
    const source = provider.createStationsSource!({
      now: () => now,
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/trips"))
          return new Response(new Uint8Array(encodeFeed(now / 1000, calls)));
        return Response.json([
          {
            line: "1",
            direction: "0",
            nextTrains: board,
            directionText: "Southbound to South End",
          },
        ]);
      }) as unknown as typeof fetch,
      getTripTerminals: () =>
        Effect.succeed(
          new Map(["in-1", "in-2"].map((id) => [id, { stopId: "arrive", stopSequence: 9 }])),
        ),
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["north-end"] }));
    return {
      rows: card!.arrivals.map(({ label, times }) => [
        label,
        ...times.map((time) => Math.round((time - now) / 60_000)),
      ]),
      boards: requests.filter((url) => url.includes("/board/")),
    };
  };
  const arriving = [call("in-1", 3, 9), call("in-2", 8, 9)];

  it("lists the operator's own departures once, from the leaving platform alone", async () => {
    const { rows, boards } = await read("stated", "subway", "0, 1, 9", arriving);
    expect(rows).toEqual([["Southbound", 0, 1, 9]]);
    expect(boards).toEqual(["https://stated.test/board/leave"]);
  });

  it("keeps the departures when the operator renumbers the leaving platform", async () => {
    const { rows, boards } = await read("renumbered", "subway", "0, 1, 9", arriving, undefined, [
      "leave-2",
      "bus-bay",
    ]);
    expect(rows).toEqual([["Southbound", 0, 1, 9]]);
    expect(boards).toEqual(["https://renumbered.test/board/leave-2"]);
  });

  it.each([
    ["turns arriving metro trains around", "subway", arriving, [["Eastbound", 3, 8]]],
    ["keeps a listed departure alone", "subway", [...arriving, call("out", 5, 1)], [["", 5]]],
    ["claims no departure for a commuter train", "rail", arriving, []],
    ["turns a declared light rail line around", "rail", arriving, [["→ South End", 3, 8]], ["1"]],
  ] as const)("%s when the board is empty", async (name, routeType, calls, expected, lines?) => {
    const { rows } = await read(
      name.replaceAll(" ", "-"),
      routeType,
      "",
      [...calls],
      lines && [...lines],
    );
    expect(rows).toEqual(expected);
  });
});

describe("a board that adds the trips a feed does not name yet", () => {
  // 00:10 local, so a 23:50 train and a 00:20 train share the service day before.
  const now = Date.parse("2026-12-25T00:10:00-05:00");
  const row = (TripNumber: string, clock: string) => ({
    LineCode: "1",
    DirectionName: "1 - Board Sign",
    TripNumber,
    ComputedDepartureTime: `2026-12-25 ${clock}`,
    ScheduledDepartureTime: `2026-12-25 ${clock}`,
    Status: "S",
  });
  const rows = [
    row("listed", "00:20:00"),
    row("cancelled-in-feed", "00:25:00"),
    row("cancelled", "00:30:00"),
    row("skips-hub", "00:35:00"),
    row("late", "00:40:00"),
    row("early", "03:30:00"),
  ];
  const feedCalls = [
    encodeSubwayTripUpdateEntity({
      entityId: "20261224-1-listed",
      routeId: "1",
      stopId: "platform-hub",
      stopSequence: 1,
      arrivalTimeSec: now / 1000 + 12 * 60,
    }),
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "gone"),
        encodeMessage(
          3,
          encodeMessage(
            1,
            concatBuffers(encodeString(1, "20261224-1-cancelled-in-feed"), encodeVarintField(4, 3)),
          ),
        ),
      ),
    ),
  ];
  const cancellations = {
    Trip: [
      { TripNumber: "cancelled", IsCancelled: "1", Stop: [] },
      {
        TripNumber: "skips-hub",
        IsCancelled: "0",
        Stop: [{ Code: "platform-hub", IsCancelled: "0", IsStopping: "0" }],
      },
      {
        TripNumber: "late",
        IsCancelled: "0",
        Stop: [{ Code: "elsewhere", IsCancelled: "1", IsStopping: "0" }],
      },
    ],
  };
  const read = async (answers: { board?: unknown; cancellations?: unknown; trips?: boolean }) => {
    const source = createGenericStationsSource({
      agencyId: "sample",
      stations: [{ ...makeStationSchematic(["Hub"]).stationIndex![0]!, lines: ["1"] }],
      now: () => now,
      routeType: "rail",
      feeds: [
        { kind: "trip_updates", url: "https://adds.test/trips", format: "protobuf" },
        {
          kind: "station_departures",
          url: "https://adds.test/board/{stopId}",
          format: "json",
          lineIds: ["1"],
          departurePlatformIds: ["platform-hub"],
          addsToTripFeed: {
            tripId: "{date}-{routeId}-{tripId}",
            serviceDayStartHour: 3,
            cancellations: {
              url: "https://adds.test/cancellations",
              tripsPath: "Trip",
              tripIdField: "TripNumber",
              cancelledField: "IsCancelled",
              stops: {
                path: "Stop",
                stopIdField: "Code",
                cancelledField: "IsCancelled",
                servedField: "IsStopping",
              },
            },
          },
          responseMapping: {
            emptyAnswer: { field: "Code", value: "204" },
            routesPath: "Lines",
            departuresField: "$",
            routeIdField: "LineCode",
            tripIdField: "TripNumber",
            headsignField: "DirectionName",
            headsignPattern: "^\\S+ - (.+)$",
            timeField: "ComputedDepartureTime",
            scheduledTimeField: "ScheduledDepartureTime",
            timeZone: "America/New_York",
            realtimeMarkerField: "Status",
            untrackedPattern: "^(S)$",
          },
        },
      ],
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/trips")) {
          if (answers.trips === false) throw new Error("must come from the edge cache");
          return new Response(new Uint8Array(encodeFeed(now / 1000, feedCalls)));
        }
        const answer = url.endsWith("/cancellations") ? answers.cancellations : answers.board;
        return answer === undefined ? new Response("down", { status: 503 }) : Response.json(answer);
      }) as typeof fetch,
      getTripTerminals: (_routeId, tripIds) => {
        lookedUp.push(...tripIds);
        const known = { stopId: "end", stopSequence: 9, headsign: "Timetable Name" };
        return Effect.succeed(new Map([["20261224-1-late", known]]));
      },
    });
    const lookedUp: string[] = [];
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const minutes = (times: readonly number[] = []) => times.map((time) => (time - now) / 60_000);
    return {
      times: card!.arrivals.flatMap(({ times }) => minutes(times)),
      labels: card!.arrivals.map(({ label }) => label),
      dashed: card!.arrivals.flatMap(({ timetabledTimes }) => minutes(timetabledTimes)),
      stale: card!.arrivalsStale === true,
      lookedUp: lookedUp.sort(),
    };
  };

  it("shows each once as scheduled, without those either source withdraws", async () => {
    const expected = {
      times: [12, 30, 200],
      labels: ["Outbound", "→ Timetable Name", "→ Board Sign"],
      dashed: [30, 200],
      stale: false,
      lookedUp: ["20261224-1-late", "20261224-1-listed", "20261225-1-early"],
    };
    const kept = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (key: Request) => kept.get(key.url)?.clone(),
        put: async (key: Request, value: Response) => void kept.set(key.url, value),
      },
    });
    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(await read({ board: { Lines: rows }, cancellations })).toEqual(expected);
      // Another isolate knows the feed's cancelled trip from the shared copy alone.
      expect(await read({ board: { Lines: rows }, cancellations, trips: false })).toEqual(expected);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["trusts an answer that nothing leaves soon", { board: { Code: 204 }, cancellations }, [12]],
    [
      "keeps rows but marks them partial when cancellations fail",
      { board: { Lines: [rows[4]] } },
      [12, 30],
    ],
  ])("%s", async (_name, answers, times) => {
    expect(await read(answers)).toMatchObject({ times, stale: !("cancellations" in answers) });
  });
});

describe("a train the trip feed has sent on while the board still lists it", () => {
  const now = Date.parse("2026-12-24T17:00:00Z");
  const stations = makeStationSchematic(["Hub", "Next"]).stationIndex!;
  // [stop, minutes from now, or "skipped"]
  type Call = readonly ["platform-hub" | "platform-next", number | "skipped"];
  const tripFeed = (calls: readonly Call[]) => {
    const stopTimes = calls.map(([stopId, minutes]) =>
      encodeMessage(
        2,
        concatBuffers(
          ...(minutes === "skipped"
            ? [encodeVarintField(5, 1)]
            : [encodeMessage(2, encodeVarintField(2, now / 1000 + minutes * 60))]),
          encodeString(4, stopId),
        ),
      ),
    );
    const trip = concatBuffers(encodeString(1, "20261224-1-held"), encodeString(5, "1"));
    const update = concatBuffers(encodeMessage(1, trip), ...stopTimes);
    return encodeFeed(now / 1000, [
      encodeMessage(2, concatBuffers(encodeString(1, "held"), encodeMessage(3, update))),
    ]);
  };
  let hosts = 0;

  it.each<[string, readonly Call[], number[]]>([
    ["keeps it when the feed's call here is past", [["platform-hub", -1]], [2]],
    ["keeps it when the feed dropped this stop", [["platform-next", 9]], [2]],
    [
      "drops it once a later stop is past too",
      [
        ["platform-hub", -3],
        ["platform-next", -1],
      ],
      [],
    ],
    ["drops it when the feed skips this stop", [["platform-hub", "skipped"]], []],
    ["lists the feed's time alone while that is still ahead", [["platform-hub", 4]], [4]],
  ])("%s", async (_, calls, expected) => {
    const host = `https://held-${++hosts}.test`;
    const source = createGenericStationsSource({
      agencyId: "sample",
      stations: stations.map((station) => ({ ...station, lines: ["1"] })),
      now: () => now,
      routeType: "rail",
      feeds: [
        { kind: "trip_updates", url: `${host}/trips`, format: "protobuf" },
        {
          kind: "station_departures",
          url: `${host}/board/{stopId}`,
          format: "json",
          lineIds: ["1"],
          departurePlatformIds: ["platform-hub"],
          addsToTripFeed: { tripId: "{date}-{routeId}-{tripId}", serviceDayStartHour: 3 },
          responseMapping: {
            routesPath: "Lines",
            departuresField: "$",
            routeIdField: "LineCode",
            tripIdField: "TripNumber",
            timeField: "Departs",
            timeZone: "America/New_York",
          },
        },
      ],
      fetch: (async (input: RequestInfo | URL) =>
        String(input).endsWith("/trips")
          ? new Response(new Uint8Array(tripFeed(calls)))
          : Response.json({
              Lines: [{ LineCode: "1", TripNumber: "held", Departs: "2026-12-24 12:02:00" }],
            })) as typeof fetch,
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    const listed = card!.arrivals.flatMap(({ times }) => times);
    expect(listed.map((time) => (time - now) / 60_000)).toEqual(expected);
  });
});

it("names trips the feed numbers its own way by their last listed call", async () => {
  const lookedUp: string[] = [];
  const rows = await townRows(
    [
      townTrip(concatBuffers(encodeString(1, "own-number"), encodeString(5, "4")), [
        ["main-kerb", 3, 5],
        ["harbour-kerb", 9, 20],
      ]),
    ],
    {
      feeds: [
        {
          kind: "trip_updates",
          url: "https://example.test/town-trips",
          format: "protobuf",
          tripDirectionExtension: {
            fieldNumber: 1001,
            directionFieldNumber: 3,
            values: { "1": 0 },
          },
        },
      ],
      getTripTerminals: (_routeId, tripIds) => {
        lookedUp.push(...tripIds);
        return Effect.succeed(new Map());
      },
      getStopNames: () => Effect.succeed(new Map([["harbour-kerb", "Harbour"]])),
    },
  );

  expect(rows).toEqual([{ label: "→ Harbour", minutes: [5] }]);
  // Each needless lookup is a billed database read.
  expect(lookedUp).toEqual([]);
});

it("reads a vendor's direction codes only for trips the timetable lacks, and guesses no other", async () => {
  const trip = (tripId: string, routeId: string, code: number, minutes: number, end: string) =>
    townTrip(
      concatBuffers(encodeString(1, tripId), encodeString(5, routeId), encodeVarintField(6, code)),
      [
        ["main-kerb", 3, minutes],
        [end, 9, minutes + 20],
      ],
      tripId,
    );
  const bytes = encodeFeed(1_700_000_000, [
    trip("published", "4", 15, 1, "quay-kerb"),
    trip("coded", "4", 14, 2, "harbour-kerb"),
    trip("unexplained", "4", 99, 3, "mill-kerb"),
    trip("by-stop", "X", 15, 4, "depot-kerb"),
    trip("ending", "4", 14, -15, "main-kerb"),
    townTrip(
      concatBuffers(encodeString(1, "lone"), encodeString(5, "4"), encodeVarintField(6, 14)),
      [["main-kerb", 3, 6]],
      "lone",
    ),
  ]);
  const source = createGenericStationsSource({
    agencyId: "town",
    routeType: "bus",
    stations: [{ ...townStop("main", "Main Street", 44), lines: ["4", "X"] }],
    feeds: [
      {
        kind: "trip_updates",
        url: "https://example.test/vendor-codes",
        format: "protobuf",
        tripDirectionSource: "static",
        tripDirectionCodes: {
          values: { "14": 0, "15": 1 },
          byLastStop: { X: { "depot-kerb": 0 } },
        },
      },
    ],
    fetch: vi.fn(async () => new Response(new Uint8Array(bytes))) as typeof fetch,
    now: () => 1_700_000_000_000,
    getRoutesForTrips: () =>
      Effect.succeed(new Map([["published", { routeId: "4", directionId: 0 }]])),
    getDirectionsForTrips: () => Effect.succeed(new Map([["published", 0]])),
    getTripTerminals: () =>
      Effect.succeed(
        new Map([["published", { stopId: "quay-kerb", stopSequence: 9, headsign: "Quay" }]]),
      ),
    getStopNames: (ids) => Effect.succeed(new Map(ids.map((id) => [id, id.replace("-kerb", "")]))),
  });

  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["main"] }));

  const rows = card!.arrivals.map(({ directionId, label, times }) => [
    (times[0]! - 1_700_000_000_000) / 60_000,
    label,
    directionId,
  ]);
  expect(rows.sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
    [1, "→ Quay", 0],
    [2, "→ harbour", 0],
    [3, "→ mill", 1],
    [4, "→ depot", 0],
    [6, "", 0],
  ]);
});

it("draws no direction word from a number that is no direction", async () => {
  const trip = concatBuffers(
    encodeString(1, "coded"),
    encodeString(5, "4"),
    encodeVarintField(6, 14),
  );

  const rows = await townRows([townTrip(trip, [["main-kerb", 3, 5]])], {
    routeInterpretation: { directionInference: { default: "north-south" } },
  });

  expect(rows).toEqual([{ label: "", minutes: [5] }]);
});

it.each([
  ["a ring", [0, 1, 2, 0], { label: "Loop", isLoop: true }],
  ["out and back", [0, 1, 2, 1, 0], { label: "", isLoop: undefined }],
])("labels a TransLoc bus on a line drawn as %s", async (name, corners, expected) => {
  const now = 1_700_000_000_000;
  const schematic = makeStationSchematic(["Hub", "Mill", "Quay"], "TL-7");
  const [line] = schematic.lines;
  const source = createAgencyProvider({
    manifest: makeTestManifest({
      stationService: { routeType: "bus" },
      realtime: {
        feeds: [
          {
            kind: "transloc",
            format: "json",
            url: `https://${name.replaceAll(" ", "-")}.test/JSONPRelay.svc`,
            routeIds: ["7"],
            idPrefix: "TL-",
          },
        ],
      },
    }),
    schematic: {
      ...schematic,
      // The middle corner sits off the straight line, so the ring encloses an area.
      lines: [
        { ...line!, points: corners.map((at) => ({ x: at * 40, y: at === 1 ? 90 : at * 10 })) },
      ],
      stationIndex: schematic.stationIndex!.map((station, index) => ({
        ...station,
        platformIds: [`TL-${index + 1}`],
      })),
    },
  }).createStationsSource!({
    fetch: (async () =>
      Response.json([
        {
          RouteId: 7,
          StopId: 1,
          Times: [{ EstimateTime: `/Date(${now + 60_000})/`, VehicleId: 4 }],
        },
      ])) as unknown as typeof fetch,
    now: () => now,
  });

  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));

  expect(card!.arrivals).toHaveLength(1);
  expect(card!.arrivals[0]).toMatchObject({ label: expected.label, times: [now + 60_000] });
  expect(card!.arrivals[0]!.isLoop).toBe(expected.isLoop);
});

it("marks a board stale once the timetable lacks most of a feed's trips, which name no route", async () => {
  const read = async (stored: readonly string[]) => {
    const trips = ["one", "two", "three"].map((id, index) =>
      townTrip(encodeString(1, id), [["main-kerb", 3, 5 + index]], id),
    );
    const source = createGenericStationsSource({
      agencyId: "town",
      routeType: "bus",
      stations: [townStop("main", "Main Street", 44)],
      feeds: [
        {
          kind: "trip_updates",
          url: "https://example.test/republished",
          format: "protobuf",
          tripDirectionSource: "static",
        },
      ],
      fetch: vi.fn(
        async () => new Response(new Uint8Array(encodeFeed(1_700_000_000, trips))),
      ) as typeof fetch,
      now: () => 1_700_000_000_000,
      getTripTerminals: () => Effect.succeed(new Map()),
      getRoutesForTrips: () =>
        Effect.succeed(
          new Map(stored.map((id) => [id, { routeId: "4", directionId: 0 as const }])),
        ),
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["main"] }));
    return { stale: card!.arrivalsStale === true, calls: card!.arrivals.flatMap((r) => r.times) };
  };

  // An excluded route's trips stay unnamed on an ordinary day.
  expect(await read(["one", "two"])).toMatchObject({ stale: false, calls: { length: 2 } });
  expect(await read(["one"])).toMatchObject({ stale: true, calls: { length: 1 } });
  expect(await read([])).toMatchObject({ stale: true, calls: [] });
});

describe("a detoured trip listed twice", () => {
  // The detour's copy names its trip only in the modified-trip selector.
  const detoured = encodeMessage(
    7,
    concatBuffers(encodeString(1, "detour"), encodeString(2, "north")),
  );
  const options = {
    getRoutesForTrips: () => Effect.succeed(new Map([["north", { routeId: "4", directionId: 0 }]])),
    getTripTerminals: () =>
      Effect.succeed(
        new Map([["north", { stopId: "main-kerb", stopSequence: 62, headsign: "Northbound" }]]),
      ),
  };

  it("keeps an earlier pass of the terminal stop", async () => {
    const rows = await townRows(
      [
        townTrip(tripDescriptor("north"), [["main-kerb", 62, 16]], "plain"),
        townTrip(detoured, [["main-kerb", 40, 12]], "detour"),
      ],
      options,
    );

    expect(rows).toEqual([{ label: "Northbound", generatedLabel: "northbound", minutes: [12] }]);
  });

  // The timetable's final call is number 62. Dropped stops leave this trip's at 60.
  it.each<[string, [string, number, number][], true | undefined, number[]]>([
    [
      "drops a renumbered final call",
      [
        ["far-kerb", 59, 9],
        ["main-kerb", 60, 12],
      ],
      true,
      [],
    ],
    [
      "keeps a call the trip goes on from",
      [
        ["main-kerb", 60, 12],
        ["far-kerb", 61, 15],
      ],
      true,
      [12],
    ],
    ["keeps a lone call", [["main-kerb", 60, 12]], true, [12]],
    [
      "keeps a stop the trip may pass twice",
      [
        ["far-kerb", 59, 9],
        ["main-kerb", 60, 12],
      ],
      undefined,
      [12],
    ],
  ])("%s", async (_case, calls, isOnlyCallThere, minutes) => {
    const end = { stopId: "main-kerb", stopSequence: 62, headsign: "Northbound", isOnlyCallThere };
    const rows = await townRows([townTrip(tripDescriptor("north"), calls, "one")], {
      ...options,
      getTripTerminals: () => Effect.succeed(new Map([["north", end]])),
    });
    expect(rows.flatMap((row) => row.minutes)).toEqual(minutes);
  });
});

describe("a tracked bus the operator calls delayed", () => {
  it("stays on the board without a time, unlike a trip nobody tracks or a cancelled one", async () => {
    const NO_DATA = 2;
    const CANCELED = 3;
    const now = 1_800_000_000_000;
    const trip = (id: string, options: { vehicle?: string; relationship?: number; at?: number }) =>
      encodeMessage(
        2,
        concatBuffers(
          encodeString(1, id),
          encodeMessage(
            3,
            concatBuffers(
              encodeMessage(
                1,
                concatBuffers(
                  encodeString(1, id),
                  encodeVarintField(4, options.relationship ?? 0),
                  encodeString(5, "r1"),
                  encodeVarintField(6, 0),
                ),
              ),
              encodeMessage(
                2,
                concatBuffers(
                  encodeVarintField(1, 4),
                  encodeString(4, "hub"),
                  options.at === undefined
                    ? encodeVarintField(5, NO_DATA)
                    : encodeMessage(2, encodeVarintField(2, options.at)),
                ),
              ),
              options.vehicle
                ? encodeMessage(3, encodeString(1, options.vehicle))
                : new Uint8Array(),
            ),
          ),
        ),
      );
    const board = async (...trips: Uint8Array[]) => {
      const source = createGenericStationsSource({
        agencyId: "sample",
        routeType: "bus",
        now: () => now,
        stations: [
          { id: "hub", name: "Hub", lat: 43, lon: -79, lines: ["r1"], platformIds: ["hub"] },
        ],
        feeds: [
          {
            kind: "trip_updates",
            url: "https://example.test/trips",
            format: "protobuf",
            noDataIsDelayed: true,
            timetableBeyondMinutes: 30,
          },
        ],
        fetch: (async () =>
          new Response(new Uint8Array(encodeFeed(now / 1000, trips)))) as unknown as typeof fetch,
      });
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
      return card!.arrivals.map(({ times, timetabledTimes, hasDelayed }) => ({
        times,
        timetabledTimes,
        hasDelayed,
      }));
    };
    const hidden = [
      trip("untracked", {}),
      trip("cancelled", { vehicle: "8", relationship: CANCELED }),
    ];
    expect(await board(...hidden)).toEqual([]);
    expect(await board(...hidden, trip("held", { vehicle: "7" }))).toEqual([
      { times: [], hasDelayed: true },
    ]);
    const dueAt = now / 1000 + 300;
    expect(
      await board(trip("held", { vehicle: "7" }), trip("moving", { vehicle: "9", at: dueAt })),
    ).toEqual([{ times: [dueAt * 1000], hasDelayed: true }]);
    const later = now / 1000 + 45 * 60;
    expect(
      await board(
        trip("held", { vehicle: "7" }),
        trip("later", { vehicle: "9", at: later }),
        trip("moving", { vehicle: "8", at: dueAt }),
      ),
    ).toEqual([
      { times: [dueAt * 1000, later * 1000], timetabledTimes: [later * 1000], hasDelayed: true },
    ]);
  });
});
