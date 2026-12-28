import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { RealtimeFeedConfig } from "~/agencies/types";
import type { TripRouteLookup } from "~/domain/surface/boarding";
import type { LiveVehiclePosition } from "~/domain/surface/types";
import { logger } from "~/infrastructure/logging/logger";
import { redactFeedUrl } from "./feedAuth";
import { fetchDecodedFeeds, type FetchDecodedFeedsOptions } from "./fetchDecodedFeeds";
import { isCutShort } from "./feedMessageWalk";
import { decodeGtfsRealtimeFeed } from "./gtfsRealtimeDecoder";
import { gtfsRealtimeBytes } from "./gtfsRealtimePascalJson";
import { resolveTripRoutes } from "./gtfsTripDescriptor";

/** An older fix no longer shows that a vehicle is working the trip. */
const TRACKED_FIX_MAX_AGE_MS = 5 * 60_000;
/** `drop-untracked` has no timetable fallback, so a tracked trip must survive a slow republish. */
const UNTRACKED_DROP_FIX_MAX_AGE_MS = 8 * 60_000;

export function trackedFixMaxAgeMs(feeds: readonly RealtimeFeedConfig[]): number {
  return feeds.some(
    (feed) => feed.kind === "trip_updates" && feed.scheduleOnlyPredictions === "drop-untracked",
  )
    ? UNTRACKED_DROP_FIX_MAX_AGE_MS
    : TRACKED_FIX_MAX_AGE_MS;
}

export function dropsScheduleOnlyPredictions(feed: RealtimeFeedConfig): boolean {
  return (
    feed.kind === "trip_updates" &&
    (feed.scheduleOnlyPredictions === "drop" || feed.scheduleOnlyPredictions === "drop-untracked")
  );
}

export function keepsSkippedOrigin(feed: RealtimeFeedConfig): boolean {
  return feed.kind === "trip_updates" && feed.skippedOriginIsPlaceholder === true;
}

/** The trips that a current vehicle fix names. */
export function trackedTripIds(
  vehicles: readonly LiveVehiclePosition[],
  now: number,
  maxAgeMs: number,
): ReadonlySet<string> {
  return new Set(
    vehicles.flatMap((vehicle) =>
      // A route-less vehicle is shown on the map only; it never vouches for departures.
      vehicle.routeId && vehicle.tripId && now - vehicle.timestamp <= maxAgeMs
        ? [vehicle.tripId]
        : [],
    ),
  );
}

/** The vehicles with a current fix, whichever trip each one is working. */
export function trackedVehicleIds(
  vehicles: readonly LiveVehiclePosition[],
  now: number,
  maxAgeMs: number,
): ReadonlySet<string> {
  return new Set(
    vehicles.flatMap(({ vehicleId, timestamp }) =>
      vehicleId && now - timestamp <= maxAgeMs ? [vehicleId] : [],
    ),
  );
}

/** The stop sequence each trip's newest current fix states; a trip with none states nothing. */
export function vehicleStopSequences(
  vehicles: readonly LiveVehiclePosition[],
  now: number,
  maxAgeMs: number,
): ReadonlyMap<string, number> {
  const newest = new Map<string, LiveVehiclePosition>();
  for (const vehicle of vehicles) {
    if (!vehicle.tripId || vehicle.currentStopSequence === undefined) continue;
    if (now - vehicle.timestamp > maxAgeMs) continue;
    const known = newest.get(vehicle.tripId);
    if (!known || vehicle.timestamp > known.timestamp) newest.set(vehicle.tripId, vehicle);
  }
  return new Map([...newest].map(([tripId, vehicle]) => [tripId, vehicle.currentStopSequence!]));
}

const LiveRides = Schema.fromJsonString(
  Schema.Struct({
    rides: Schema.Array(
      Schema.Struct({ rideId: Schema.String, state: Schema.Record(Schema.String, Schema.Unknown) }),
    ),
    vehicleStatuses: Schema.optional(
      Schema.Array(
        Schema.Struct({
          vehicleId: Schema.String,
          when: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);

export interface RideVehicles {
  /** Vehicles to show: on a ride listed as `Active`, or not known to be silent. */
  readonly shown: readonly LiveVehiclePosition[];
  /** Those of them on an `Active` ride, the only ones that vouch for a trip. */
  readonly working: readonly LiveVehiclePosition[];
}

/** Reads the vehicles against `activeRidesFrom`; without it every one is shown and working. */
export function readRideVehicles(
  feed: Extract<RealtimeFeedConfig, { kind: "vehicle_positions" }>,
  vehicles: readonly LiveVehiclePosition[],
  options: FetchDecodedFeedsOptions,
  now: () => number,
): Effect.Effect<RideVehicles, unknown> {
  const url = feed.activeRidesFrom;
  if (!url) return Effect.succeed({ shown: vehicles, working: vehicles });
  return fetchDecodedFeeds(
    [
      {
        url,
        decode: (body: Uint8Array) =>
          Schema.decodeUnknownEffect(LiveRides)(new TextDecoder().decode(body)),
        mapError: (cause: unknown) => cause,
      },
    ],
    options,
  ).pipe(
    Effect.flatMap(({ usable, firstError }) => {
      if (firstError !== undefined) return Effect.fail(firstError);
      // A ride ID is the trip ID and its service date. Where a trip is listed for two dates, only
      // the newer ride speaks for it: GTFS-RT names no date, so an older one left `Active` would
      // otherwise vouch for the next day's run.
      const newest = new Map<string, { readonly date: string; readonly active: boolean }>();
      for (const { rideId, state } of usable.flatMap((list) => list.rides)) {
        const [tripId = "", date = ""] = rideId.split(":");
        const known = newest.get(tripId);
        if (!known || date > known.date) newest.set(tripId, { date, active: "Active" in state });
      }
      const lastHeard = new Map(
        usable
          .flatMap((list) => list.vehicleStatuses ?? [])
          .flatMap(({ vehicleId, when }) => (when ? [[vehicleId, Date.parse(when)] as const] : [])),
      );
      const isWorking = ({ tripId }: LiveVehiclePosition) =>
        tripId !== undefined && newest.get(tripId)?.active === true;
      return Effect.succeed({
        working: vehicles.filter(isWorking),
        shown: vehicles.filter((vehicle) => {
          const heard = lastHeard.get(vehicle.vehicleId);
          return (
            isWorking(vehicle) || heard === undefined || now() - heard <= TRACKED_FIX_MAX_AGE_MS
          );
        }),
      });
    }),
  );
}

export interface TrackedTripsRead {
  readonly tripIds: ReadonlySet<string>;
  readonly vehicles: readonly LiveVehiclePosition[];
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
    readonly fixMaxAgeMs: number;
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
            feed.routeIdSource,
          ).pipe(
            Effect.flatMap((tripRoutes) =>
              decodeGtfsRealtimeFeed(bytes, {
                tripRoutes,
                idNamespace: feed.idNamespace,
                vehicleTripSource: feed.vehicleTripSource,
              }),
            ),
            Effect.flatMap((decoded) =>
              readRideVehicles(feed, decoded.vehiclePositions, options, now),
            ),
            Effect.map(({ working }) => ({ vehicles: working, cutShort: isCutShort(bytes) })),
          ),
        ),
      isCutShort: (decoded: { readonly cutShort: boolean }) => decoded.cutShort,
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
      const vehicles = usable.flatMap((read) => read.vehicles);
      return {
        tripIds: trackedTripIds(vehicles, now(), options.fixMaxAgeMs),
        vehicles,
        failed: firstError !== undefined || usable.some((read) => read.cutShort),
      };
    }),
  );
}
