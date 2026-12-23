import { describe, expect, it } from "vitest";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const stops = [
  { id: "south", name: "South Terminal", lat: 43, lon: -79 },
  { id: "middle", name: "Middle", lat: 43.5, lon: -79 },
  { id: "north", name: "North Turnback", lat: 44, lon: -79 },
];
const options = {
  completeTripUpdates: true as const,
  vehicleTripSource: "entity-trip-update" as const,
  stopLocations: new Map(stops.map((s) => [s.id, s])),
  routeInterpretation: { directionInference: { default: "north-south" as const } },
};
function feed(reverse = false, vehicleRoute?: string) {
  const ids = reverse ? ["north", "middle", "south"] : ["south", "middle", "north"];
  const update = encodeMessage(
    3,
    concatBuffers(
      encodeMessage(1, concatBuffers(encodeString(1, "live-trip"), encodeString(5, "R"))),
      ...ids.map((id, i) =>
        encodeMessage(
          2,
          concatBuffers(
            encodeString(4, id),
            encodeMessage(3, encodeVarintField(2, 1_700_000_100 + i * 120)),
          ),
        ),
      ),
    ),
  );
  const vehicle = encodeMessage(
    4,
    concatBuffers(
      encodeMessage(
        1,
        concatBuffers(
          encodeString(1, "train-number"),
          ...(vehicleRoute ? [encodeString(5, vehicleRoute)] : []),
        ),
      ),
      encodeMessage(2, concatBuffers(encodeFloat(1, 43.4), encodeFloat(2, -79))),
      encodeMessage(8, encodeString(1, "car-7")),
    ),
  );
  return encodeFeed(1_700_000_000, [
    encodeMessage(2, concatBuffers(vehicle, update, encodeString(1, "entity-7"))),
  ]);
}

describe("complete ordered trip updates", () => {
  it("preserves trip direction and destination before stop filtering, reverse=true", () => {
    const direction = 1;

    const bytes = feed(true);
    const selected = new Set(["middle"]);
    const full = decodeGtfsRealtimeSync(bytes, {
      ...options,
      stopIds: selected,
      routeIds: new Set(["R"]),
    });
    const narrow = decodeStationTripUpdates(bytes, selected, undefined, options);
    expect(full.tripUpdates).toEqual(narrow);
    expect(full.tripUpdates).toMatchObject([
      { tripId: "live-trip", directionId: direction, headsign: "South Terminal", stopSequence: 2 },
    ]);
    expect(full.vehiclePositions).toMatchObject([
      { vehicleId: "car-7", tripId: "live-trip", routeId: "R", directionId: direction },
    ]);
  });
});
