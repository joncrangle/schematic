import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeGtfsRealtimeFeed } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const document = (...result: unknown[]) => encode({ success: true, error: null, result });
const read = (kind: string, bytes: Uint8Array) =>
  Effect.runPromise(
    gtfsRealtimeBytes({ kind, jsonKeys: "etransit" }, bytes).pipe(
      Effect.flatMap((binary) => decodeGtfsRealtimeFeed(binary)),
    ),
  );

const call = (sequence: number, stopId: string, utc: string | null) => ({
  gtfsStopId: stopId,
  stopId: 900 + sequence,
  stopSequence: sequence,
  arrivalDelay: null,
  arrivalTime: null,
  arrivalTimeUtc: utc,
  departureDelay: null,
  depatureTime: null,
});
const trip = (overrides: Record<string, unknown> = {}) => ({
  gtfsTripId: "t-1",
  tripId: 77,
  gtfsRouteId: "R1",
  directionId: 1,
  scheduleRelationship: 0,
  vehicleId: "bus-9",
  vehicleLabel: "",
  delay: null,
  timestamp: "2026-03-03T12:00:00",
  feedGeneratedAtUtc: "2026-03-03T12:00:05",
  stopTimeUpdates: [
    call(4, "oak", "2026-03-03T12:03:00Z"),
    call(5, "elm", "2026-03-03T12:07:30Z"),
  ],
  ...overrides,
});

describe("eTransit rider JSON as GTFS-RT", () => {
  it("reads vehicle-derived calls as live predictions with the route and direction published", async () => {
    const feed = await read("trip_updates", document(trip()));
    expect(feed.header.timestamp).toBe(Date.parse("2026-03-03T12:00:05Z"));
    expect(feed.tripUpdates).toMatchObject([
      {
        tripId: "t-1",
        routeId: "R1",
        directionId: 1,
        vehicleId: "bus-9",
        stopSequence: 4,
        stopId: "oak",
        predictedTime: Date.parse("2026-03-03T12:03:00Z"),
        isRealtime: true,
      },
      { stopSequence: 5, stopId: "elm", predictedTime: Date.parse("2026-03-03T12:07:30Z") },
    ]);
  });

  it("reads a call without a time as no prediction and a trip with none as nothing", async () => {
    const feed = await read(
      "trip_updates",
      document(
        trip({ stopTimeUpdates: [call(1, "pine", null), call(2, "oak", "2026-03-03T12:03:00Z")] }),
        trip({ gtfsTripId: "t-2", stopTimeUpdates: [] }),
        trip({ gtfsTripId: "t-3", stopTimeUpdates: [call(1, "pine", null)] }),
      ),
    );
    expect(feed.tripUpdates.map((update) => [update.tripId, update.stopId])).toEqual([
      ["t-1", "oak"],
    ]);
  });

  it("reads a vehicle with its trip, route, fix and time", async () => {
    const feed = await read(
      "vehicle_positions",
      document({
        id: 1,
        vehicleId: "bus-9",
        vehicleLabel: "9",
        gtfsTripId: "t-1",
        routeId: 8,
        latitude: 39.1,
        longitude: -94.58,
        bearing: 90,
        speed: 5,
        stopSequence: 4,
        gtfsStopId: "oak",
        vehicleStopStatus: 1,
        timeStamp: "2026-03-03T12:00:00",
        feedGeneratedAtUtc: "2026-03-03T12:00:05",
      }),
    );
    expect(feed.vehiclePositions).toMatchObject([
      {
        vehicleId: "bus-9",
        tripId: "t-1",
        routeId: "8",
        stopId: "oak",
        currentStatus: "STOPPED_AT",
        timestamp: Date.parse("2026-03-03T12:00:00Z"),
      },
    ]);
  });

  it("fails a document that is not a successful list instead of reading it as empty", async () => {
    await expect(read("trip_updates", encode({ success: false, result: [] }))).rejects.toThrow();
    await expect(read("trip_updates", encode({ success: true }))).rejects.toThrow();
    await expect(read("trip_updates", encode([]))).rejects.toThrow();
    await expect(
      read("trip_updates", document(trip({ timestamp: "not a time" }))),
    ).rejects.toThrow();
    await expect(read("trip_updates", document(trip({ gtfsTripId: null })))).rejects.toThrow();
    await expect(read("station_trip_updates", document())).rejects.toThrow();
  });

  it("keeps a successful empty list as a quiet feed", async () => {
    expect((await read("trip_updates", document())).tripUpdates).toEqual([]);
  });
});
