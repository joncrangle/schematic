import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import { decodePolylineCached } from "~/domain/map/MapGeometry";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "peak_transit" }>;

/**
 * Peak's estimates keep advancing for a route whose buses have stopped reporting. A parked bus
 * reports only every 5 minutes, so a shorter limit hides it and can take the live mark off its route.
 */
const MAX_FIX_AGE_MS = 8 * 60_000;
/** A route's estimates are recalculated about every few seconds. */
const MAX_CALCULATION_AGE_MS = 5 * 60_000;

const Id = Schema.Union([Schema.Number, Schema.String]);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const Etas = Schema.Struct({
  stop: Schema.Array(Schema.Struct({ stopID: Id, routeID: Id, ETA1: Count, ETA2: Count })),
});
const Routes = Schema.Struct({
  routes: Schema.Array(Schema.Struct({ routeID: Id, LastETACalc: Count })),
});
const Vehicles = Schema.Struct({
  vehicles: Schema.Array(
    Schema.Struct({
      vehicleID: Id,
      routeID: Id,
      lat: Schema.Number,
      lng: Schema.Number,
      positionUpdated: Schema.Number,
      course: Count,
      disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
      hidden: Schema.optional(Schema.NullOr(Schema.Boolean)),
    }),
  ),
});

function read(feed: Feed, options: VendorOptions, controller: string) {
  const url = `${feed.url}&controller=${controller}&action=list&agencyID=${feed.operatorId}`;
  return readVendorDocument(options, url, {
    auth: feed.auth,
    interval: feed.pollIntervalSeconds ?? 30,
  });
}

/**
 * A route's drawn shapes, in the form direction inference reads. Straight lines between stops cut
 * across streets, so they serve only when a direction has no shape.
 */
function drawnTopology(topology: readonly RouteTopology[], routeId: string): RouteTopology[] {
  const routes = topology.filter((route) => route.routeId === routeId);
  const drawn = routes.map((route) => ({
    ...route,
    stops: decodePolylineCached(route).map(([lat, lon]) => ({ id: "", name: "", lat, lon })),
  }));
  return drawn.every((route) => route.stops.length > 1) ? drawn : routes;
}

export function decodePeakVehicles(
  feed: Pick<Feed, "routes" | "stopDirections">,
  body: unknown,
  now: number,
  topology: readonly RouteTopology[] = [],
): (LiveVehiclePosition & { routeId: string })[] {
  return Schema.decodeUnknownSync(Vehicles)(body).vehicles.flatMap((row) => {
    const routeId = feed.routes[String(row.routeID)];
    const timestamp = row.positionUpdated * 1000;
    // A negative route ID is a vehicle that no route is assigned to.
    if (!routeId || row.disabled || row.hidden || now - timestamp > MAX_FIX_AGE_MS) return [];
    return [
      {
        vehicleId: String(row.vehicleID),
        routeId,
        // Peak states none, and one of its trips covers both ways. A route without
        // `stopDirections` runs one way only.
        directionId: feed.stopDirections?.[String(row.routeID)]
          ? inferVehicleDirectionFromTopology(
              drawnTopology(topology, routeId),
              routeId,
              row.lat,
              row.lng,
              row.course ?? undefined,
            )
          : 0,
        latitude: row.lat,
        longitude: row.lng,
        ...(typeof row.course === "number" ? { bearing: row.course } : {}),
        timestamp,
      },
    ];
  });
}

/**
 * Peak states two estimates for each route and stop, with no trip. One is live while its route has
 * a bus reporting; otherwise it restates the timetable and stays without the live mark.
 */
export function decodePeakArrivals(
  feed: Pick<Feed, "routes" | "stops" | "stopDirections">,
  bodies: { readonly etas: unknown; readonly routes: unknown },
  tracked: ReadonlySet<string>,
  now: number,
): { arrivals: (ArrivalPrediction & { stopId: string })[]; partial: boolean } {
  const calculated = new Map(
    Schema.decodeUnknownSync(Routes)(bodies.routes).routes.map((row) => [
      String(row.routeID),
      (row.LastETACalc ?? 0) * 1000,
    ]),
  );
  let partial = false;
  const arrivals = Schema.decodeUnknownSync(Etas)(bodies.etas).stop.flatMap((row) => {
    const routeId = feed.routes[String(row.routeID)];
    const stopId = feed.stops[String(row.stopID)];
    const estimates = [row.ETA1, row.ETA2];
    // An unmapped route or stop means the operator changed its network since the maps were made.
    if (
      !routeId ||
      !stopId ||
      now - (calculated.get(String(row.routeID)) ?? 0) > MAX_CALCULATION_AGE_MS
    ) {
      partial ||= estimates.some((time) => !!time && time * 1000 >= now);
      return [];
    }
    const directions = feed.stopDirections?.[String(row.routeID)];
    const direction = directions?.[String(row.stopID)];
    return estimates.flatMap((time, index) =>
      time && time * 1000 >= now - 30_000
        ? [
            {
              tripId: `peak:${row.routeID}:${row.stopID}:${index + 1}`,
              routeId,
              stopId,
              directionId: direction ?? 0,
              directionAuthoritative: false,
              directionInferred: true,
              ...(directions && direction === undefined ? { directionUnknown: true as const } : {}),
              stopSequence: 0,
              predictedTime: time * 1000,
              delaySeconds: 0,
              scheduleRelationship: "SCHEDULED",
              isRealtime: tracked.has(routeId),
              // Boards read this, not `isRealtime`, to show a time as the timetable's.
              ...(tracked.has(routeId) ? {} : { isTimetabled: true }),
            } satisfies ArrivalPrediction,
          ]
        : [],
    );
  });
  return { arrivals, partial };
}

export async function fetchPeakTransit(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
  topology: readonly RouteTopology[] = [],
): Promise<{
  arrivals: ArrivalPrediction[];
  vehicles: LiveVehiclePosition[];
  partial: boolean;
}> {
  const now = (options.now ?? Date.now)();
  const vehicleRead = read(feed, options, "vehicles2").then((body) =>
    decodePeakVehicles(feed, body, now, topology),
  );
  const wanted = (routeId: string) => !options.routeIds?.size || options.routeIds.has(routeId);
  if (options.vehiclesOnly) {
    const vehicles = (await vehicleRead).filter((vehicle) => wanted(vehicle.routeId));
    return { arrivals: [], vehicles, partial: false };
  }
  const [vehicles, etas, routes] = await Promise.all([
    // Estimates still show without positions, though none can be called live.
    vehicleRead.catch(() => undefined),
    read(feed, options, "eta"),
    read(feed, options, "route2"),
  ]);
  const tracked = new Set(vehicles?.map((vehicle) => vehicle.routeId));
  const decoded = decodePeakArrivals(feed, { etas, routes }, tracked, now);
  return {
    arrivals: decoded.arrivals.filter(
      (arrival) =>
        wanted(arrival.routeId) &&
        (!options.stopIds?.size || options.stopIds.has(arrival.stopId)) &&
        (!options.stopIdsByRoute?.get(arrival.routeId)?.size ||
          options.stopIdsByRoute.get(arrival.routeId)!.has(arrival.stopId)),
    ),
    vehicles: (vehicles ?? []).filter((vehicle) => wanted(vehicle.routeId)),
    partial: decoded.partial || !vehicles,
  };
}

export function createPeakTransitRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => ({
          agencyId: options.agencyId,
          updatedAt: (options.now ?? Date.now)(),
          ...(await fetchPeakTransit(options.feed, { ...options, ...filter }, topology.routes)),
        }),
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Peak Transit realtime unavailable",
            cause,
          }),
      }),
  };
}
