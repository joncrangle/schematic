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

const call = (
  stopSequence: number,
  gtfsStopId: string,
  times: { arrivalTime?: string; arrivalTimeUtc?: string; depatureTime?: string } = {},
) => ({
  gtfsStopId,
  stopSequence,
  arrivalTime: null,
  arrivalTimeUtc: null,
  depatureTime: null,
  ...times,
});
const trip = (gtfsTripId: string | null, ...stopTimeUpdates: unknown[]) => ({
  gtfsTripId,
  gtfsRouteId: "R1",
  directionId: 1,
  vehicleId: "bus-9",
  timestamp: "2026-03-03T23:55:00",
  feedGeneratedAtUtc: "2026-03-03T23:55:05",
  stopTimeUpdates,
});

describe("eTransit rider JSON as GTFS-RT", () => {
  it("times each call at its departure, across midnight in either clock", async () => {
    const feed = await read(
      "trip_updates",
      document(
        trip(
          "t-1",
          call(1, "origin", { depatureTime: "18:58:00" }),
          call(2, "untimed"),
          call(3, "held", {
            arrivalTime: "18:59:30",
            arrivalTimeUtc: "2026-03-03T23:59:30Z",
            depatureTime: "19:02:00",
          }),
          call(4, "passed", { arrivalTime: "19:05:00", arrivalTimeUtc: "2026-03-04T00:05:00Z" }),
        ),
        trip("t-2", call(1, "untimed")),
      ),
    );
    expect(feed.header.timestamp).toBe(Date.parse("2026-03-03T23:55:05Z"));
    expect(feed.droppedEntities).toBeUndefined();
    expect(
      feed.tripUpdates.map(({ tripId, routeId, directionId, stopId, predictedTime }) => [
        tripId,
        routeId,
        directionId,
        stopId,
        new Date(predictedTime!).toISOString(),
      ]),
    ).toEqual([
      ["t-1", "R1", 1, "origin", "2026-03-03T23:58:00.000Z"],
      ["t-1", "R1", 1, "held", "2026-03-04T00:02:00.000Z"],
      ["t-1", "R1", 1, "passed", "2026-03-04T00:05:00.000Z"],
    ]);
  });

  it("loses only an unreadable row and says so, but fails an unreadable document", async () => {
    const good = trip(
      "t-1",
      call(1, "oak", { arrivalTime: "18:59:00", arrivalTimeUtc: "2026-03-03T23:59:00Z" }),
    );
    const feed = await read("trip_updates", document(trip(null), good));
    expect(feed.tripUpdates.map(({ tripId }) => tripId)).toEqual(["t-1"]);
    expect(feed.droppedEntities).toBe(1);
    await expect(read("trip_updates", document(trip(null)))).rejects.toThrow();
    await expect(read("trip_updates", encode({ success: false, result: [] }))).rejects.toThrow();
    expect((await read("trip_updates", document())).tripUpdates).toEqual([]);
  });

  it("reads a vehicle's UTC fix time and keeps one with no trip", async () => {
    const vehicle = { latitude: 43.6, longitude: -72.3, timeStamp: "2026-03-03T23:55:00" };
    const feed = await read(
      "vehicle_positions",
      document(
        { ...vehicle, vehicleId: "bus-9", gtfsTripId: "t-1", routeId: 8 },
        { ...vehicle, vehicleId: "bus-10", gtfsTripId: null, routeId: null },
      ),
    );
    const timestamp = Date.parse("2026-03-03T23:55:00Z");
    expect(feed.vehiclePositions).toMatchObject([
      { vehicleId: "bus-9", tripId: "t-1", routeId: "8", timestamp },
      { vehicleId: "bus-10", timestamp },
    ]);
  });
});
