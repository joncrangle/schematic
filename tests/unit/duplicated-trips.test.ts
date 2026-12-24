import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { resolveFeedTrips } from "~/infrastructure/realtime/scheduledTripJoin";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const [SCHEDULED, CANCELED, DUPLICATED] = [0, 3, 6];

/** A run published under trip `T1`, naming its own ID only in `trip_properties`. */
const run = (relationship: number, arrival: number, ownId?: string) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, `run-${arrival}`),
      encodeMessage(
        3,
        concatBuffers(
          encodeMessage(
            1,
            concatBuffers(
              encodeString(1, "T1"),
              encodeVarintField(4, relationship),
              encodeString(5, "R"),
            ),
          ),
          encodeMessage(
            2,
            concatBuffers(
              encodeVarintField(1, 2),
              encodeMessage(2, encodeVarintField(2, arrival)),
              encodeString(4, "STOP"),
            ),
          ),
          ...(ownId ? [encodeMessage(6, encodeString(1, ownId))] : []),
        ),
      ),
    ),
  );

it("keeps a running trip when an extra run copied from it is cancelled", async () => {
  const now = 1_700_000_000;
  const feed = { duplicateTripIdSuffixPattern: "\\.\\d+$", tripDirectionSource: "static" as const };
  const bytes = await Effect.runPromise(
    gtfsRealtimeBytes(
      feed,
      encodeFeed(now, [
        run(SCHEDULED, now + 300),
        run(CANCELED, now + 400, "T1.001"),
        run(DUPLICATED, now + 500, "T1.002"),
      ]),
    ),
  );
  const { tripRoutes, staticTripIds } = await Effect.runPromise(
    resolveFeedTrips(bytes, feed, {
      agencyId: "sample",
      now: () => 0,
      getRoutesForTrips: () => Effect.succeed(new Map([["T1", { routeId: "R", directionId: 1 }]])),
    }),
  );

  const arrivals = decodeStationTripUpdates(bytes, new Set(["STOP"]), tripRoutes);

  expect(arrivals.map(({ tripId, directionId }) => [tripId, directionId])).toEqual([
    ["T1", 1],
    ["T1.002", 1],
  ]);
  expect(staticTripIds?.get("T1.002")).toBe("T1");
});
