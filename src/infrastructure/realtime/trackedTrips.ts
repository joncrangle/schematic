import * as Effect from "effect/Effect";

import type { RealtimeFeedConfig } from "~/agencies/types";
import type { TripRouteLookup } from "~/domain/surface/boarding";
import type { LiveVehiclePosition } from "~/domain/surface/types";
import { logger } from "~/infrastructure/logging/logger";
import { redactFeedUrl } from "./feedAuth";
import { fetchDecodedFeeds, type FetchDecodedFeedsOptions } from "./fetchDecodedFeeds";
import { decodeGtfsRealtimeFeed } from "./gtfsRealtimeDecoder";
import { gtfsRealtimeBytes } from "./gtfsRealtimePascalJson";
import { resolveTripRoutes } from "./gtfsTripDescriptor";

/** An older fix no longer shows that a vehicle is working the trip. */
const TRACKED_FIX_MAX_AGE_MS = 5 * 60_000;

export function dropsScheduleOnlyPredictions(feed: RealtimeFeedConfig): boolean {
  return feed.kind === "trip_updates" && feed.scheduleOnlyPredictions === "drop";
}

/** The trips that a current vehicle fix names. */
export function trackedTripIds(
  vehicles: readonly LiveVehiclePosition[],
  now: number,
): ReadonlySet<string> {
  return new Set(
    vehicles.flatMap((vehicle) =>
      vehicle.tripId && now - vehicle.timestamp <= TRACKED_FIX_MAX_AGE_MS ? [vehicle.tripId] : [],
    ),
  );
}

export interface TrackedTripsRead {
  readonly tripIds: ReadonlySet<string>;
  /** A vehicle feed could not be read, so tracked trips may be missing. */
  readonly failed: boolean;
}

/**
 * Reads the tracked trips for a source that otherwise needs no vehicles. An
 * unreadable feed tracks nothing, so its trips cannot pass the timetable off as live.
 */
export function fetchTrackedTripIds(
  feeds: readonly Extract<RealtimeFeedConfig, { kind: "vehicle_positions" }>[],
  options: FetchDecodedFeedsOptions & {
    readonly getRoutesForTrips?: TripRouteLookup;
    readonly restrictToSeededTrips?: boolean;
  },
  now: () => number,
): Effect.Effect<TrackedTripsRead, never> {
  return fetchDecodedFeeds(
    feeds.map((feed) => ({
      url: feed.url,
      auth: feed.auth,
      devProxyPrefix: feed.devProxyPrefix,
      format: feed.format,
      accept: feed.accept,
      decode: (body: Uint8Array) =>
        Effect.flatMap(gtfsRealtimeBytes(feed, body), (bytes) =>
          resolveTripRoutes(
            bytes,
            options.getRoutesForTrips,
            options.restrictToSeededTrips ? "static" : feed.tripDirectionSource,
            feed.idNamespace,
          ).pipe(
            Effect.flatMap((tripRoutes) =>
              decodeGtfsRealtimeFeed(bytes, {
                tripRoutes,
                idNamespace: feed.idNamespace,
                vehicleTripSource: feed.vehicleTripSource,
              }),
            ),
            Effect.map((decoded) => decoded.vehiclePositions),
          ),
        ),
      mapError: (cause: unknown) => cause,
    })),
    options,
  ).pipe(
    Effect.map(({ usable, firstError }) => {
      if (firstError !== undefined) {
        logger.warn("vehicle positions unavailable; their trips count as untracked", {
          source: feeds.map((feed) => redactFeedUrl(feed.url)),
        });
      }
      return {
        tripIds: trackedTripIds(usable.flat(), now()),
        failed: firstError !== undefined,
      };
    }),
  );
}
