import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { fetchTrackedTripIds } from "~/infrastructure/realtime/trackedTrips";
import {
  concatBuffers,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeVarintField,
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

// Due in ten minutes with no delay stated: live only if a working coach vouches for it.
const departure = (tripId: string) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, `update-${tripId}`),
      encodeMessage(
        3,
        concatBuffers(
          encodeMessage(1, concatBuffers(encodeString(1, tripId), encodeString(5, "1"))),
          encodeMessage(
            2,
            concatBuffers(
              encodeString(4, "stop"),
              encodeMessage(2, encodeVarintField(2, NOW_SECONDS + 600)),
            ),
          ),
        ),
      ),
    ),
  );

const FEED = {
  kind: "vehicle_positions",
  url: "https://example.test/vehicles",
  format: "protobuf",
  activeRidesFrom: "https://example.test/rides",
} as const;

const upstream = (rides: string) => async (input: string | URL | Request) =>
  String(input).endsWith("/rides")
    ? new Response(rides)
    : String(input).endsWith("/trips")
      ? new Response(
          concatBuffers(encodeFeedHeader(NOW_SECONDS), departure("running")).slice().buffer,
        )
      : new Response(
          concatBuffers(
            encodeFeedHeader(NOW_SECONDS),
            vehicle("running"),
            vehicle("parked"),
          ).slice().buffer,
        );

const read = (rides: string) =>
  Effect.runPromise(
    fetchTrackedTripIds(
      [FEED],
      { fetch: upstream(rides), fixMaxAgeMs: 300_000 },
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

it.each([
  ["Active", 1],
  ["Scheduled", 0],
])(
  "shows a coach heard from recently on a %s ride, with %i live departures",
  async (state, departures) => {
    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        FEED,
        {
          kind: "trip_updates",
          url: "https://example.test/trips",
          format: "protobuf",
          scheduleOnlyPredictions: "drop-untracked",
        },
      ],
      fetch: upstream(
        JSON.stringify({
          rides: [
            { rideId: `running:2027-01-04`, state: { [state]: [] } },
            // Yesterday's ride left running doesn't speak for today's.
            { rideId: "parked:2027-01-03", state: { Active: [] } },
            { rideId: "parked:2027-01-04", state: { Scheduled: [] } },
          ],
          vehicleStatuses: [
            { vehicleId: "bus-running", when: new Date(NOW_SECONDS * 1000).toISOString() },
            { vehicleId: "bus-parked", when: "2026-11-12T20:00:00Z" },
          ],
        }),
      ),
      now: () => NOW_SECONDS * 1000,
    });

    const realtime = await Effect.runPromise(
      source.fetchRealtime({ agencyId: "sample", generatedAt: NOW_SECONDS * 1000, routes: [] }),
    );

    expect(realtime.vehicles.map((bus) => bus.vehicleId)).toEqual(["bus-running"]);
    expect(realtime.arrivals).toHaveLength(departures);
  },
);

it("fails the vehicle read when the ride list cannot be read", async () => {
  const tracked = await read("<html></html>");

  expect(tracked).toMatchObject({ vehicles: [], failed: true });
});
