import type { TripDirectionCodes, TripDirectionExtension } from "~/agencies/types";
import { namespaceFeedId } from "../gtfs/feedIdentity";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { TripRoute, TripRouteLookup } from "~/domain/surface/boarding";
import { routeIdsMatch, translateRawRouteId } from "~/domain/surface/routeIds";
import { logger } from "~/infrastructure/logging/logger";
import { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";

/** Standard TripDescriptor, including the ModifiedTripSelector introduced in GTFS-RT. */
export function decodeTripDescriptor(
  reader: ProtobufReader,
  tripRoutes?: ReadonlyMap<string, TripRoute>,
  idNamespace?: string,
  directionExtension?: TripDirectionExtension,
  directionCodes?: TripDirectionCodes,
) {
  let tripId: string | undefined;
  let affectedTripId: string | undefined;
  let routeId: string | undefined;
  let directionId: number | undefined;
  let extensionDirection: 0 | 1 | undefined;
  let canceled = false;
  let deleted = false;
  let added = false;
  let startDate: string | undefined, startTime: string | undefined;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 1 && wire === 2) tripId = reader.readString().trim() || undefined;
    else if (field === 2 && wire === 2) startTime = reader.readString().trim() || undefined;
    else if (field === 3 && wire === 2) startDate = reader.readString().trim() || undefined;
    else if (field === 5 && wire === 2) routeId = reader.readString().trim() || undefined;
    else if (field === 6 && wire === 0) {
      const value = reader.readVarint();
      // A negative number arrives as a huge one; without it the direction is inferred.
      directionId = Number.isSafeInteger(value) ? value : undefined;
    } else if (field === 4 && wire === 0) {
      const relationship = reader.readVarint();
      canceled = relationship === 3;
      deleted = relationship === 7;
      // ADDED and its successor NEW both mark a trip the timetable lacks.
      added = relationship === 1 || relationship === 8;
    } else if (field === directionExtension?.fieldNumber && wire === 2) {
      const extension = reader.readSubReader();
      while (extension.hasMore()) {
        const nested = extension.readTag();
        if (!nested) break;
        if (nested[0] === directionExtension.directionFieldNumber && nested[1] === 0)
          extensionDirection = directionExtension.values[String(extension.readVarint())];
        else extension.skip(nested[1]);
      }
    } else if (field === 7 && wire === 2) {
      const selector = reader.readSubReader();
      while (selector.hasMore()) {
        const nested = selector.readTag();
        if (!nested) break;
        if (nested[0] === 2 && nested[1] === 2)
          affectedTripId = selector.readString().trim() || undefined;
        else selector.skip(nested[1]);
      }
    } else reader.skip(wire);
  }
  tripId ??= affectedTripId;
  tripId = tripId ? namespaceFeedId(tripId, idNamespace) : undefined;
  routeId = routeId ? namespaceFeedId(routeId, idNamespace) : undefined;
  affectedTripId = affectedTripId ? namespaceFeedId(affectedTripId, idNamespace) : undefined;
  const joined = tripId ? tripRoutes?.get(tripId) : undefined;
  const coded =
    routeId && directionCodes?.byLastStop?.[routeId]
      ? undefined
      : directionCodes?.values[String(directionId)];
  return {
    tripId,
    routeId: joined?.replacesFeedRoute ? joined.routeId : (routeId ?? joined?.routeId),
    directionId: joined?.directionId ?? coded ?? directionId ?? extensionDirection,
    /** The timetable lacks this trip of a feed that lists each trip to its end. */
    isUnlisted: directionCodes !== undefined && !joined,
    canceled,
    deleted,
    added,
    affectedTripId,
    startDate,
    startTime,
  };
}

/** The trip lookup or the walk of the feed bytes behind an alert's trips failed. */
export class AlertTripRoutesError extends Data.TaggedError("AlertTripRoutesError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

type TripDescriptor = ReturnType<typeof decodeTripDescriptor>;

/** Feed-wide scans can reject most descriptors without decoding their strings. */
function scanTripDescriptor(reader: ProtobufReader) {
  const start = reader.getOffset();
  let canceled = false;
  let modified = false;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 4 && wire === 0) canceled = reader.readVarint() === 3;
    else {
      if (field === 7 && wire === 2) modified = true;
      reader.skip(wire);
    }
  }
  reader.setOffset(start);
  return { canceled, modified };
}

/** Must accept modified trips, whose selectors can still fail to parse. */
type DescriptorFilter = (descriptor: ProtobufReader) => boolean;
/** Field numbers to follow below a feed entity; `true` or a filter marks a trip descriptor. */
type DescriptorFields = { readonly [field: number]: DescriptorFields | DescriptorFilter | true };

/**
 * Decodes every trip descriptor reached by the given fields below a feed
 * entity, such as `{ 3: { 1: true } }` (TripUpdate.trip) or `{ 5: { 5: { 4: true } } }`
 * (Alert informed_entity.trip). One walk serves every consumer that needs trip ids.
 */
function collectTripDescriptors(
  bytes: Uint8Array,
  fields: DescriptorFields,
  idNamespace?: string,
): TripDescriptor[] {
  const descriptors: TripDescriptor[] = [];
  const walk = (
    reader: ProtobufReader,
    wanted: DescriptorFields,
    found: TripDescriptor[],
  ): void => {
    while (reader.hasMore()) {
      const tag = reader.readTag();
      if (!tag) break;
      const next = tag[1] === 2 ? wanted[tag[0]] : undefined;
      if (!next) {
        reader.skip(tag[1]);
        continue;
      }
      const sub = reader.readSubReader();
      if (next === true || typeof next === "function") {
        if (next === true || next(sub))
          found.push(decodeTripDescriptor(sub, undefined, idNamespace));
      } else walk(sub, next, found);
    }
  };
  // An entity that fails to parse contributes no descriptors. Decoding the
  // feed itself reports the same entity, so this walk only has to be tolerant.
  walkFeedMessage(bytes, {
    onEntity: (entity) => {
      const found: TripDescriptor[] = [];
      walk(entity, fields, found);
      descriptors.push(...found);
    },
  });
  return descriptors;
}

/** Reused trip ids are dropped only where sibling trips prove the feed shares static route ids. */
function withoutContradictedTrips(
  routes: ReadonlyMap<string, TripRoute>,
  descriptors: readonly TripDescriptor[],
): ReadonlyMap<string, TripRoute> {
  const agreeingFeedRoutes = new Set<string>();
  const agreeingTrips = new Set<string>();
  const contradicted: { readonly tripId: string; readonly feedRouteId: string }[] = [];
  for (const { tripId, routeId: feedRouteId, canceled } of descriptors) {
    const staticRoute = tripId ? routes.get(tripId) : undefined;
    if (!tripId || !feedRouteId || canceled || !staticRoute) continue;
    if (routeIdsMatch(feedRouteId, staticRoute.routeId)) {
      agreeingFeedRoutes.add(feedRouteId);
      agreeingTrips.add(tripId);
    } else contradicted.push({ tripId, feedRouteId });
  }
  const kept = new Map(routes);
  for (const { tripId, feedRouteId } of contradicted) {
    if (agreeingFeedRoutes.has(feedRouteId) && !agreeingTrips.has(tripId)) kept.delete(tripId);
  }
  return kept;
}

/** How to place a feed's vehicles by the timetable. */
export interface VehiclePlacement {
  /** The agency's own names for the feed's route IDs, as in `alertInterpretation.routeLineMap`. */
  readonly routeLineMap?: Readonly<Record<string, string>>;
}

/**
 * The index entries a vehicle's own route bears out. A feed can number trips from another
 * timetable, where an ID matches an unrelated trip by chance, so a differing route discards
 * the entry, and more differing than agreeing discards them all.
 */
function corroboratedTrips(
  routes: ReadonlyMap<string, TripRoute>,
  descriptors: readonly TripDescriptor[],
  routeLineMap: VehiclePlacement["routeLineMap"],
): ReadonlyMap<string, TripRoute> {
  const line = (routeId: string) => translateRawRouteId(routeId, routeLineMap);
  const agreeing = new Map<string, TripRoute>();
  let agreements = 0;
  let contradictions = 0;
  for (const { tripId, routeId } of descriptors) {
    const trip = tripId ? routes.get(tripId) : undefined;
    if (!tripId || !routeId || !trip) continue;
    if (
      routeIdsMatch(routeId, trip.routeId) ||
      (routeLineMap && routeIdsMatch(line(routeId), line(trip.routeId)))
    ) {
      agreements++;
      agreeing.set(tripId, trip);
    } else contradictions++;
  }
  return contradictions > agreements ? new Map() : agreeing;
}

/**
 * Resolve missing modified routes and explicitly requested static trip directions, or for
 * `routeIdSource: "trip"` every trip's route. `placement` adds each vehicle's direction from the
 * bundled index, since feeds often omit `direction_id` or number it their own way.
 */
export function resolveTripRoutes(
  bytes: Uint8Array,
  lookup?: TripRouteLookup,
  tripDirectionSource?: "static",
  idNamespace?: string,
  routeIdSource?: "trip",
  placement?: VehiclePlacement,
): Effect.Effect<ReadonlyMap<string, TripRoute> | undefined, unknown> {
  if (!lookup) return Effect.succeed(undefined);
  const everyTrip = tripDirectionSource === "static" || routeIdSource === "trip";
  return Effect.try(() => {
    const isModified: DescriptorFilter = (descriptor) => scanTripDescriptor(descriptor).modified;
    const descriptors = collectTripDescriptors(
      bytes,
      {
        3: { 1: everyTrip || isModified },
        4: { 1: everyTrip || !!placement || isModified },
      },
      idNamespace,
    );
    const ids = new Set<string>();
    const placed = new Set<string>();
    for (const { tripId, canceled, affectedTripId, routeId } of descriptors) {
      if (!tripId || canceled) continue;
      if (everyTrip || (affectedTripId && !routeId)) ids.add(tripId);
      else if (placement) placed.add(tripId);
    }
    return { descriptors, ids: [...ids], placed: [...placed] };
  }).pipe(
    Effect.flatMap(({ descriptors, ids, placed }) => {
      if (placed.length > 0) {
        const required =
          ids.length > 0 ? lookup(ids) : Effect.succeed(new Map<string, TripRoute>());
        const indexed = lookup(placed, { indexedOnly: true }).pipe(
          Effect.map((routes) => corroboratedTrips(routes, descriptors, placement?.routeLineMap)),
          // The feed's own directions remain, so a failed lookup never costs the vehicles.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logger.warn("timetable directions unavailable; using the feed's", {
                cause: String(cause),
              });
              return new Map<string, TripRoute>();
            }),
          ),
        );
        return Effect.map(
          Effect.all([indexed, required]),
          ([directions, routes]) => new Map([...directions, ...routes]),
        );
      }
      if (ids.length === 0) {
        return Effect.succeed(
          tripDirectionSource === "static" ? new Map<string, TripRoute>() : undefined,
        );
      }
      // The feed's route IDs are expected to differ, so they contradict nothing.
      if (routeIdSource === "trip") {
        return lookup(ids).pipe(
          Effect.map(
            (routes) =>
              new Map(
                [...routes].map(([id, route]) => [
                  id,
                  { ...route, replacesFeedRoute: true as const },
                ]),
              ),
          ),
        );
      }
      return tripDirectionSource === "static"
        ? lookup(ids).pipe(Effect.map((routes) => withoutContradictedTrips(routes, descriptors)))
        : lookup(ids);
    }),
  );
}

/**
 * Resolves the routes of trips that alerts name in `informed_entity.trip` without
 * a route of their own. Failures are `AlertTripRoutesError`, so the caller decides
 * whether an unattributed alert is acceptable.
 */
export function resolveAlertTripRoutes(
  bytes: Uint8Array,
  lookup?: TripRouteLookup,
  idNamespace?: string,
): Effect.Effect<ReadonlyMap<string, TripRoute> | undefined, AlertTripRoutesError> {
  if (!lookup) return Effect.succeed(undefined);
  const toError = (cause: unknown) =>
    new AlertTripRoutesError({
      message: cause instanceof Error ? cause.message : "Alert trip routes unavailable",
      cause,
    });
  return Effect.try({
    try: () => {
      const ids = new Set<string>();
      for (const trip of collectTripDescriptors(bytes, { 5: { 5: { 4: true } } }, idNamespace)) {
        if (trip.tripId && !trip.routeId) ids.add(trip.tripId);
      }
      return [...ids];
    },
    catch: toError,
  }).pipe(
    Effect.flatMap((ids) =>
      ids.length > 0 ? Effect.mapError(lookup(ids), toError) : Effect.succeed(undefined),
    ),
  );
}

/** Delay belongs to the selected event, even when arrival/departure fields are reordered. */
export function decodeStopTimeEvent(reader: ProtobufReader) {
  let time: number | undefined;
  let scheduledTime: number | undefined;
  let delay = 0;
  let hasDelay = false;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 1 && wire === 0) {
      delay = reader.readInt32();
      hasDelay = true;
    } else if (field === 2 && wire === 0) {
      const value = reader.readInt64();
      if (value > 0) time = value;
    } else if (field === 4 && wire === 0) {
      const value = reader.readInt64();
      if (value > 0) scheduledTime = value;
    } else reader.skip(wire);
  }
  return {
    hasDelay,
    statedDelaySeconds: delay,
    scheduledTime: scheduledTime === undefined ? undefined : scheduledTime * 1000,
    predictedTime: time === undefined ? undefined : time * 1000,
    delaySeconds: time !== undefined && scheduledTime !== undefined ? time - scheduledTime : delay,
  };
}

export function feedTripIds(bytes: Uint8Array, idNamespace?: string): readonly string[] {
  return collectTripDescriptors(bytes, { 3: { 1: true } }, idNamespace).flatMap(
    ({ tripId }) => tripId ?? [],
  );
}

/** The trips a feed names, and those of them it cancels or deletes, from one walk. */
export function feedTripStatuses(bytes: Uint8Array, idNamespace?: string) {
  const named = new Set<string>();
  const cancelled = new Set<string>();
  const deleted = new Set<string>();
  for (const trip of collectTripDescriptors(bytes, { 3: { 1: true } }, idNamespace)) {
    if (!trip.tripId) continue;
    named.add(trip.tripId);
    if (trip.canceled) cancelled.add(trip.tripId);
    if (trip.deleted) deleted.add(trip.tripId);
  }
  return { named, cancelled, deleted };
}

/** A cancellation wins across duplicate TripUpdate entities regardless of their order. */
export function cancelledTripIds(bytes: Uint8Array, idNamespace?: string): ReadonlySet<string> {
  return new Set(
    collectTripDescriptors(
      bytes,
      {
        3: {
          1: (descriptor) => {
            const { canceled, modified } = scanTripDescriptor(descriptor);
            return canceled || modified;
          },
        },
      },
      idNamespace,
    )
      .filter((d) => d.canceled && d.tripId)
      .map((d) => d.tripId!),
  );
}
