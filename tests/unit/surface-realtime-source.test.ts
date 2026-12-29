import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import { RealtimeError } from "~/domain/surface/realtimeSource";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { logger } from "~/infrastructure/logging/logger";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { makeTestManifest } from "../helpers/agency-fixtures";
const sampleManifest = makeTestManifest({ id: "sample" });
import {
  concatBuffers,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

function makeStaticSnapshot(agencyId = "sample"): StaticSnapshot {
  return { agencyId, generatedAt: Date.now(), routes: [] };
}

function makeNextBusStaticSnapshot(): StaticSnapshot {
  const stop = {
    id: "stop-1",
    code: "stop-1",
    name: "Sample Stop",
    lat: 43.7,
    lon: -79.4,
  };
  return {
    agencyId: "sample",
    generatedAt: Date.now(),
    routes: [
      {
        routeId: "route-1",
        shortName: "R1",
        longName: "Sample Route",
        color: "#000000",
        textColor: "#FFFFFF",
        routeType: "bus",
        polyline: "",
        directionId: 0,
        headsign: "South - Sample Route towards Terminal",
        stops: [stop],
      },
    ],
  };
}

function buildVehicleFeedBytes(routeId = "501"): Uint8Array {
  const tripDesc = concatBuffers(
    encodeString(1, "trip-1"),
    encodeString(5, routeId),
    encodeVarintField(6, 0),
  );
  const pos = concatBuffers(encodeFloat(1, 43.65), encodeFloat(2, -79.38), encodeFloat(3, 90));
  const vehContent = concatBuffers(
    encodeMessage(1, tripDesc),
    encodeMessage(2, pos),
    encodeMessage(8, encodeString(1, "veh-1")),
  );
  const entity = encodeMessage(
    2,
    concatBuffers(encodeString(1, "e1"), encodeMessage(4, vehContent)),
  );
  return concatBuffers(encodeFeedHeader(1700000000), entity);
}

function buildTripFeedBytes(routeId = "501"): Uint8Array {
  const tripDesc = concatBuffers(
    encodeString(1, "trip-1"),
    encodeString(5, routeId),
    encodeVarintField(6, 0),
  );
  const arrivalEvent = concatBuffers(encodeVarintField(1, 0), encodeVarintField(2, 1700000300));
  const stopUpdate = concatBuffers(
    encodeVarintField(1, 1),
    encodeMessage(2, arrivalEvent),
    encodeString(4, "stop-1"),
  );
  const tripContent = concatBuffers(encodeMessage(1, tripDesc), encodeMessage(2, stopUpdate));
  const entity = encodeMessage(
    2,
    concatBuffers(encodeString(1, "e1"), encodeMessage(3, tripContent)),
  );
  return concatBuffers(encodeFeedHeader(1700000000), entity);
}

const PROTOBUF_NEGOTIATION = "application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8";

describe("RealtimeSource (Core seam, D1)", () => {
  it("marks a usable GTFS-RT snapshot partial when one declared trip feed fails", async () => {
    const vehicleBytes = buildVehicleFeedBytes();
    const tripBytes = buildTripFeedBytes();
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/trips-down")) return new Response("offline", { status: 503 });
      const bytes = url.includes("vehicles") ? vehicleBytes : tripBytes;
      return new Response(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      );
    });
    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/trips-down", format: "protobuf" },
      ],
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => 12_345,
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const snapshot = await Effect.runPromise(source.fetchRealtime(makeStaticSnapshot()));

    expect(snapshot.partial).toBe(true);
    expect(snapshot.vehicles).toHaveLength(1);
    expect(snapshot.arrivals).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("sample realtime snapshot is partial"),
      expect.objectContaining({ agencyId: "sample", tripFeedsFailed: true }),
    );
    warn.mockRestore();
  });

  it("marks a snapshot partial when a feed is cut off, keeping the rows before the cut", async () => {
    const whole = buildTripFeedBytes();
    // A second entity that promises more bytes than the body holds.
    const cut = concatBuffers(whole, new Uint8Array([0x12, 0x40, 0x0a]));
    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        { kind: "vehicle_positions", url: "https://example.test/cut-vehicles", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/cut-trips", format: "protobuf" },
      ],
      fetch: vi.fn(async (input) =>
        Promise.resolve(
          new Response(
            new Uint8Array(String(input).endsWith("trips") ? cut : buildVehicleFeedBytes()),
          ),
        ),
      ) as typeof fetch,
      now: () => 12_345,
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const snapshot = await Effect.runPromise(source.fetchRealtime(makeStaticSnapshot()));

    expect(snapshot.partial).toBe(true);
    expect(snapshot.arrivals).toHaveLength(1);
    warn.mockRestore();
  });

  it("keeps feed credentials and protobuf negotiation when using the dev proxy", async () => {
    const vehicleBytes = buildVehicleFeedBytes();
    const tripBytes = buildTripFeedBytes();
    const requests: Array<{ url: string; headers: Headers }> = [];
    const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, headers: new Headers(init?.headers) });
      const bytes = url.includes("vehicles") ? vehicleBytes : tripBytes;
      return {
        ok: true,
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      } as Response;
    });

    const source = createGenericGtfsRealtimeSource({
      agencyId: "go",
      feeds: [
        {
          kind: "vehicle_positions",
          url: "https://api.example.com/OpenDataAPI/VehiclePosition",
          format: "protobuf",
          devProxyPrefix: "/__dev/upstream/example",
          auth: { type: "query_param", parameterName: "key", secretName: "FEED_KEY" },
        },
        {
          kind: "trip_updates",
          url: "https://api.example.com/OpenDataAPI/TripUpdates",
          format: "protobuf",
          devProxyPrefix: "/__dev/upstream/example",
          auth: { type: "query_param", parameterName: "key", secretName: "FEED_KEY" },
        },
      ],
      fetch: fakeFetch as unknown as typeof fetch,
      getSecret: (name) => (name === "FEED_KEY" ? "secret-value" : undefined),
      devProxyOrigin: "http://127.0.0.1:3000",
    });

    await Effect.runPromise(source.fetchRealtime(makeStaticSnapshot("go")));

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toMatch(
        /^http:\/\/127\.0\.0\.1:3000\/__dev\/upstream\/example\/OpenDataAPI\/(?:VehiclePosition|TripUpdates)\?key=secret-value$/,
      );
      expect(request.headers.get("Accept")).toBe(PROTOBUF_NEGOTIATION);
    }
  });

  it("propagates fetch failure as RealtimeError with agencyId (no silent empty)", async () => {
    const fakeFetch = vi.fn(async () => {
      return {
        ok: false,
        status: 500,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    });

    const src = createGenericGtfsRealtimeSource({
      agencyId: sampleManifest.id,
      feeds: sampleManifest.realtime.feeds as unknown as readonly RealtimeFeedConfig[],
      fetch: fakeFetch as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await Effect.runPromise(src.fetchRealtime(makeStaticSnapshot()));
    } catch (e) {
      caught = e;
    }
    expect((caught as RealtimeError)._tag).toBe("RealtimeError");
    expect((caught as RealtimeError).agencyId).toBe("sample");
  });

  it("keeps one usable vehicle/trip feed when another declared feed fails", async () => {
    const vehicleBytes = buildVehicleFeedBytes();
    const tripBytes = buildTripFeedBytes();
    const topology: StaticSnapshot = {
      agencyId: "go",
      generatedAt: 1_900_000_000_000,
      routes: [],
    };
    const source = createGenericGtfsRealtimeSource({
      agencyId: "go",
      feeds: [
        { kind: "vehicle_positions", url: "https://example.test/go-vehicles", format: "protobuf" },
        { kind: "vehicle_positions", url: "https://example.test/up-vehicles", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/go-trips", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/up-trips", format: "protobuf" },
      ],
      fetch: vi.fn(async (url: string) => {
        if (url.includes("up-")) return { ok: false, status: 503 } as Response;
        const bytes = url.includes("vehicles") ? vehicleBytes : tripBytes;
        return {
          ok: true,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as Response;
      }) as unknown as typeof fetch,
      now: () => 1_900_000_000_000,
    });

    const snapshot = await Effect.runPromise(source.fetchRealtime(topology));

    expect(snapshot.vehicles).toHaveLength(1);
    expect(snapshot.arrivals).toHaveLength(1);
  });

  it("uses a declared generic NextBus vehicle feed for route-scoped tracking", async () => {
    const fakeFetch = vi.fn(async (url: string) => {
      expect(url).toBe(
        "https://nextbus.example.test/service/publicJSONFeed?a=sample&command=vehicleLocations&r=route-1&t=0",
      );
      return new Response(
        JSON.stringify({
          lastTime: { time: "1900000000000" },
          vehicle: [
            {
              id: "vehicle-1",
              routeTag: "route-1",
              dirTag: "route-1_0_branch",
              lat: "43.7",
              lon: "-79.4",
              secsSinceReport: "12",
              heading: "180",
              speedKmHr: "18",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        {
          kind: "nextbus",
          url: "https://nextbus.example.test/service/publicJSONFeed?a=sample",
          format: "json",
        },
      ],
      fetch: fakeFetch as unknown as typeof fetch,
      now: () => 1_900_000_000_000,
    });

    const snapshot = await Effect.runPromise(
      source.fetchRealtime(makeNextBusStaticSnapshot(), {
        routeIds: new Set(["route-1"]),
      }),
    );

    expect(snapshot.vehicles).toEqual([
      expect.objectContaining({
        vehicleId: "vehicle-1",
        routeId: "route-1",
        directionId: 0,
        latitude: 43.7,
        longitude: -79.4,
        timestamp: 1_899_999_988_000,
      }),
    ]);
  });
});

it("times a waiting vehicle's next trip from its own NextBus prediction", async () => {
  const now = 1_700_000_000_000;
  const seconds = now / 1000;
  const trip = (id: string, vehicle: string, dueAt?: number) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, id),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, id), encodeString(5, "R1"))),
            encodeMessage(
              2,
              concatBuffers(
                encodeVarintField(1, 1),
                ...(dueAt ? [encodeMessage(2, encodeVarintField(2, dueAt))] : []),
                encodeString(4, "S1"),
                ...(dueAt ? [] : [encodeVarintField(5, 2)]),
              ),
            ),
            encodeMessage(3, encodeString(1, vehicle)),
          ),
        ),
      ),
    );
  const trips = concatBuffers(
    encodeFeedHeader(seconds),
    trip("current", "7", seconds + 120),
    trip("waiting", "7"),
    trip("unpredicted", "8"),
  );
  const at = (vehicle: string, after: number) => ({ vehicle, epochTime: `${now + after * 1000}` });
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [
      {
        kind: "trip_updates",
        url: "https://example.test/waiting-trips",
        format: "protobuf",
        noDataTimes: "nextbus",
      },
      { kind: "nextbus", url: "https://example.test/nextbus", format: "json" },
    ],
    fetch: (async (input: RequestInfo | URL) =>
      String(input).includes("nextbus")
        ? new Response(
            JSON.stringify({
              predictions: {
                direction: { prediction: [at("7", 150), at("9", 300), at("7", 1500)] },
              },
            }),
          )
        : new Response(new Uint8Array(trips))) as typeof globalThis.fetch,
    now: () => now,
  });

  const snapshot = await Effect.runPromise(
    source.fetchRealtime(makeStaticSnapshot(), { stopIds: new Set(["S1"]) }),
  );

  // Vehicle 7's 150-second prediction is its current trip, and no feed times vehicle 8.
  expect(snapshot.arrivals.map((call) => [call.tripId, call.predictedTime - now])).toEqual([
    ["current", 120_000],
    ["waiting", 1_500_000],
  ]);
});

it("marks calls past the feed's prediction limit as timetable times until a later read", async () => {
  let now = 1_800_000_000_000;
  let publishedAt = now / 1000 - 40;
  const dueAt = publishedAt + 30 * 60;
  const trip = (id: string, at: number) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, id),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, id), encodeString(5, "R1"))),
            encodeMessage(
              2,
              concatBuffers(
                encodeVarintField(1, 1),
                encodeMessage(2, encodeVarintField(2, at)),
                encodeString(4, "S1"),
              ),
            ),
          ),
        ),
      ),
    );
  const read = async (options: { timetableBeyondMinutes?: number }) => {
    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        { kind: "vehicle_positions", url: "https://example.test/v", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/t", format: "protobuf", ...options },
      ],
      fetch: (async () =>
        new Response(
          new Uint8Array(
            concatBuffers(
              encodeFeedHeader(publishedAt),
              trip("inside", dueAt - 1),
              trip("past", dueAt),
            ),
          ),
        )) as unknown as typeof globalThis.fetch,
      now: () => now,
    });
    const { arrivals } = await Effect.runPromise(
      source.fetchRealtime(makeStaticSnapshot(), { stopIds: new Set(["S1"]) }),
    );
    return arrivals.map((call) => [call.tripId, call.isTimetabled ?? false]);
  };

  // "past" is under 30 minutes away by now, but wasn't when the feed was published.
  expect(await read({ timetableBeyondMinutes: 30 })).toEqual([
    ["inside", false],
    ["past", true],
  ]);
  expect(await read({})).toEqual([
    ["inside", false],
    ["past", false],
  ]);
  now += 30_000;
  publishedAt += 30;
  expect(await read({ timetableBeyondMinutes: 30 })).toEqual([
    ["inside", false],
    ["past", false],
  ]);
});

it("keeps a selected operator's live vehicle and departures", async () => {
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    restrictToSeededTrips: true,
    feeds: [
      { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
      { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
    ],
    fetch: vi.fn(
      async (url) =>
        new Response(
          new Uint8Array(
            String(url).endsWith("vehicles")
              ? buildVehicleFeedBytes("ours")
              : buildTripFeedBytes("ours"),
          ),
        ),
    ),
    getRoutesForTrips: () =>
      Effect.succeed(new Map([["trip-1", { routeId: "ours", directionId: 0 }]])),
  });
  const result = await Effect.runPromise(source.fetchRealtime(makeStaticSnapshot()));
  expect(result.vehicles.map((vehicle) => vehicle.routeId)).toEqual(["ours"]);
  expect(result.arrivals.map((arrival) => arrival.routeId)).toEqual(["ours"]);
});

it("fails shared realtime reads through the typed feed error when membership is unavailable", async () => {
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    restrictToSeededTrips: true,
    feeds: [
      { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
      { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
    ],
    fetch: vi.fn(
      async (url) =>
        new Response(
          new Uint8Array(
            String(url).endsWith("vehicles")
              ? buildVehicleFeedBytes("ours")
              : buildTripFeedBytes("ours"),
          ),
        ),
    ),
  });
  await expect(
    Effect.runPromise(source.fetchRealtime(makeStaticSnapshot())),
  ).rejects.toBeInstanceOf(RealtimeError);
});

it("serves a vehicle-only request without reading an unavailable departure feed", async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("/trips")) throw new Error("Trip feed unavailable");
    return new Response(new Uint8Array(buildVehicleFeedBytes()).buffer);
  });
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    fetch: fetcher,
    feeds: [
      { kind: "vehicle_positions", url: "https://sample.test/vehicles-only", format: "protobuf" },
      {
        kind: "trip_updates",
        url: "https://sample.test/trips-unavailable",
        format: "protobuf",
        emptyTripUpdates: "error",
      },
    ],
  });
  const result = await Effect.runPromise(
    source.fetchRealtime(makeStaticSnapshot(), { vehiclesOnly: true }),
  );
  expect(result.vehicles).toHaveLength(1);
  expect(result.arrivals).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(String(fetcher.mock.calls[0]?.[0])).toContain("vehicles-only");
});

describe("an agency that publishes trip updates without vehicle positions", () => {
  const source = (feed: Partial<RealtimeFeedConfig> = {}, delayMs = 0) =>
    createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        {
          kind: "trip_updates",
          url: "https://sample.test/trips.pb",
          format: "protobuf",
          ...feed,
        } as RealtimeFeedConfig,
      ],
      now: () => 1_700_000_000_000,
      fetch: (async (_input, init) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return new Response(buildTripFeedBytes().slice());
      }) as typeof fetch,
    });

  it("lists its departures and has no vehicles to miss", async () => {
    const board = await Effect.runPromise(
      source().fetchRealtime(makeStaticSnapshot(), { stopIds: new Set(["stop-1"]) }),
    );
    expect(board.arrivals).toMatchObject([{ stopId: "stop-1", routeId: "501" }]);
    expect(board.partial).toBeUndefined();

    const vehicles = await Effect.runPromise(
      source().fetchRealtime(makeStaticSnapshot(), { vehiclesOnly: true }),
    );
    expect(vehicles).toMatchObject({ vehicles: [], arrivals: [] });
  });

  it("waits as long as the feed declares", async () => {
    vi.useFakeTimers();
    try {
      const read = (feed?: Partial<RealtimeFeedConfig>) =>
        Effect.runPromiseExit(
          source(feed, 5_000).fetchRealtime(makeStaticSnapshot(), {
            stopIds: new Set(["stop-1"]),
          }),
        );
      const reads = Promise.all([read(), read({ requestTimeoutMs: 7_000 })]);
      await vi.advanceTimersByTimeAsync(7_000);
      expect((await reads).map((exit) => exit._tag)).toEqual(["Failure", "Success"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
