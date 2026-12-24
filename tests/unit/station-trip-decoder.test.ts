import { describe, expect, it } from "vitest";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeSubwayTripUpdateEntity,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

describe("station trip decoder", () => {
  it("filters decoded stop updates to the declared station platform ids", () => {
    const bytes = encodeFeed(1_700_000_000, [
      encodeSubwayTripUpdateEntity({
        entityId: "subway-target|East",
        routeId: "2",
        stopId: "TARGET",
        arrivalTimeSec: 1_700_000_300,
      }),
      encodeSubwayTripUpdateEntity({
        entityId: "subway-irrelevant|East",
        routeId: "2",
        stopId: "IRRELEVANT",
        arrivalTimeSec: 1_700_000_360,
      }),
    ]);

    const arrivals = decodeStationTripUpdates(bytes, new Set(["TARGET"]));

    expect(arrivals.map((arrival) => arrival.stopId)).toEqual(["TARGET"]);
  });

  it("tolerates demand-response junk entities without failing the feed", () => {
    // GRT intermittently publishes route 999 / stops 94000-94004 entities
    // that exist in no static file. They decode as ordinary predictions;
    // station panels ignore them via platform-id filtering downstream.
    const bytes = encodeFeed(1_700_000_000, [
      encodeSubwayTripUpdateEntity({
        entityId: "junk-trip",
        tripId: "junk-trip",
        routeId: "999",
        stopId: "94000",
        arrivalTimeSec: 1_700_000_300,
      }),
      encodeSubwayTripUpdateEntity({
        entityId: "real-trip",
        tripId: "real-trip",
        routeId: "301",
        stopId: "6001",
        arrivalTimeSec: 1_700_000_360,
      }),
    ]);

    const arrivals = decodeStationTripUpdates(bytes);

    expect(arrivals.map((arrival) => arrival.routeId)).toEqual(["999", "301"]);
    expect(
      decodeStationTripUpdates(bytes, new Set(["6001"])).map((arrival) => arrival.stopId),
    ).toEqual(["6001"]);
  });
});

describe("trips the timetable lacks", () => {
  const now = 1_700_000_000;
  const pattern = {
    stopIds: ["TERMINUS", "MIDDLE"],
    routeId: "1",
    directionId: 1,
    endStopId: "TRANSFER",
    withinMinutes: 30,
  };
  const placedCalls = (stops: readonly string[], minutes: number) => {
    const calls = stops.map((stopId, index) =>
      encodeMessage(
        2,
        concatBuffers(
          encodeMessage(3, encodeVarintField(2, now + (minutes + index * 5) * 60)),
          encodeString(4, stopId),
        ),
      ),
    );
    const update = concatBuffers(encodeMessage(1, encodeString(1, "687")), ...calls);
    const entity = concatBuffers(encodeString(1, "687"), encodeMessage(3, update));
    const bytes = encodeFeed(now, [encodeMessage(2, entity)]);
    return decodeStationTripUpdates(bytes, undefined, undefined, {
      dropUndelayedTrips: true,
      unlistedTripPatterns: [pattern],
      readAt: now * 1000,
    }).map((call) => [call.stopId, call.routeId, call.directionId, call.addedTripEnd?.stopId]);
  };

  it("places a trip whose calls are the pattern's last ones", () => {
    expect(placedCalls(["TERMINUS", "MIDDLE"], 10)).toEqual([
      ["TERMINUS", "1", 1, "TRANSFER"],
      ["MIDDLE", "1", 1, "TRANSFER"],
    ]);
    expect(placedCalls(["MIDDLE"], 10)).toEqual([["MIDDLE", "1", 1, "TRANSFER"]]);
  });

  it.each([
    { why: "calls only where trains also arrive", stops: ["TERMINUS"], minutes: 10 },
    { why: "runs the other way", stops: ["MIDDLE", "TERMINUS"], minutes: 10 },
    { why: "goes on to a stop outside it", stops: ["MIDDLE", "BEYOND"], minutes: 10 },
    { why: "leaves later than declared", stops: ["TERMINUS", "MIDDLE"], minutes: 31 },
  ])("leaves a trip unplaced that $why", ({ stops, minutes }) => {
    expect(placedCalls(stops, minutes)).toEqual([]);
  });
});

describe("duplicate trip cancellations", () => {
  it("a cancellation removes repeated predictions in either entity order: false", async () => {
    const { decodeGtfsRealtimeSync } =
      await import("~/infrastructure/realtime/gtfsRealtimeDecoder");
    const scheduled = encodeSubwayTripUpdateEntity({
      entityId: "scheduled",
      tripId: "trip-a",
      routeId: "A",
      stopId: "stop-a",
      arrivalTimeSec: 1700000300,
    });
    const cancellation = encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "cancelled"),
        encodeMessage(
          3,
          encodeMessage(
            1,
            concatBuffers(encodeString(1, "trip-a"), encodeString(5, "A"), encodeVarintField(4, 3)),
          ),
        ),
      ),
    );
    const other = encodeSubwayTripUpdateEntity({
      entityId: "other",
      tripId: "trip-b",
      routeId: "A",
      stopId: "stop-a",
      arrivalTimeSec: 1700000400,
    });
    const entities = [scheduled, cancellation, other];
    const bytes = encodeFeed(1700000000, entities);
    expect(decodeStationTripUpdates(bytes).map((a) => a.tripId)).toEqual(["trip-b"]);
    expect(decodeGtfsRealtimeSync(bytes).tripUpdates.map((a) => a.tripId)).toEqual(["trip-b"]);
  });
});
