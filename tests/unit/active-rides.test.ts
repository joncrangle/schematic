import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { fetchTrackedTripIds } from "~/infrastructure/realtime/trackedTrips";
import {
  concatBuffers,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
} from "../helpers/gtfs-rt-binary";

const NOW_SECONDS = 1_800_000_000;

const vehicle = (tripId: string) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, tripId),
      encodeMessage(
        4,
        concatBuffers(
          encodeMessage(1, concatBuffers(encodeString(1, tripId), encodeString(5, "1"))),
          encodeMessage(2, concatBuffers(encodeFloat(1, 45), encodeFloat(2, -122))),
          encodeMessage(8, encodeString(1, `bus-${tripId}`)),
        ),
      ),
    ),
  );

const read = (rides: string) =>
  Effect.runPromise(
    fetchTrackedTripIds(
      [
        {
          kind: "vehicle_positions",
          url: "https://example.test/vehicles",
          format: "protobuf",
          activeRidesFrom: "https://example.test/rides",
        },
      ],
      {
        fetch: async (input) =>
          String(input).endsWith("/rides")
            ? new Response(rides)
            : new Response(
                concatBuffers(
                  encodeFeedHeader(NOW_SECONDS),
                  vehicle("running"),
                  vehicle("parked"),
                ).slice().buffer,
              ),
        fixMaxAgeMs: 300_000,
      },
      () => NOW_SECONDS * 1000,
    ),
  );

it("tracks only the rides listed as Active", async () => {
  const tracked = await read(
    JSON.stringify({
      rides: [
        { rideId: "running:2027-01-04", state: { Active: [] } },
        { rideId: "parked:2027-01-04", state: { Scheduled: [] } },
      ],
    }),
  );

  expect([...tracked.tripIds]).toEqual(["running"]);
  expect(tracked.vehicles.map((bus) => bus.vehicleId)).toEqual(["bus-running"]);
});

it("fails the vehicle read when the ride list cannot be read", async () => {
  const tracked = await read("<html></html>");

  expect(tracked).toMatchObject({ vehicles: [], failed: true });
});
