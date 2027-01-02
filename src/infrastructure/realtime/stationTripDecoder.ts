import {
  delayedCall,
  judgesWholeTrips,
  readLiveStopUpdate,
  liveStopPrediction,
  placeholderOrigin,
  placeholderOriginPrediction,
  placeUnlistedTrip,
  isScheduleOnlyTrip,
  lastListedIndex,
  unlistedTripEnd,
  staticTripField,
  timetableCall,
  timetabledField,
  type PredictionIdentityOptions,
} from "./scheduledPredictions";
import { completeTripPattern } from "./completeTripPattern";
import { namespaceFeedId } from "../gtfs/feedIdentity";
import type { TripRoute } from "~/domain/surface/boarding";
import { cancelledTripIds, decodeTripDescriptor, feedTripStatuses } from "./gtfsTripDescriptor";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";
import { mayCallAt, stopIdBytes } from "./stopCallScan";

/**
 * Minimal GTFS-RT TripUpdate decoder for station panels.
 *
 * The general decoder also materializes vehicles, alerts, and a validated
 * generic feed envelope. Station panels need none of those values; keeping
 * this path narrow is important on Workers Free, where a cold full decode can
 * exceed the 10 ms CPU budget before the response is assembled.
 */
export function decodeStationTripUpdates(
  bytes: Uint8Array,
  relevantStopIds?: ReadonlySet<string>,
  tripRoutes?: ReadonlyMap<string, TripRoute>,
  options: PredictionIdentityOptions = {},
  /** Receives each running trip that calls at these stops but has no route to show it under. */
  onUnrouted?: (tripId: string) => void,
  /** Receives each cancelled or deleted trip ID, and `tripId\0stopId` for each skipped call here. */
  onWithdrawn?: (key: string) => void,
  /** Receives each trip left out because nothing shows it is running or delayed. */
  onUntracked?: (tripId: string) => void,
  /** Receives every trip the feed names, wherever it calls. */
  onNamed?: (tripId: string) => void,
  /** Receives the last stop sequence each trip lists, so no trip is passed over for its stops. */
  onLastListed?: (tripId: string, stopSequence: number) => void,
): readonly ArrivalPrediction[] {
  const arrivals: ArrivalPrediction[] = [];
  // Renamed stops can't be compared with the feed's bytes.
  const wanted =
    relevantStopIds && !options.idNamespace && !options.stopAliases?.size && !onLastListed
      ? stopIdBytes(relevantStopIds)
      : undefined;

  // A feed fails when no entity can be read, so entities are passed over only once one was.
  let hasReadEntity = false;

  walkFeedMessage(bytes, {
    onEntity: (entity) => {
      if (wanted && hasReadEntity && !mayCallAt(entity.remaining(), wanted)) return;
      // Commit only a fully parsed entity, so a malformed one adds no arrivals.
      const entityArrivals: ArrivalPrediction[] = [];
      decodeEntity(
        entity,
        entityArrivals,
        relevantStopIds,
        tripRoutes,
        options,
        onUnrouted,
        onWithdrawn,
        onUntracked,
        onLastListed,
      );
      arrivals.push(...entityArrivals);
      hasReadEntity = true;
    },
  });

  const statuses =
    onWithdrawn || onNamed ? feedTripStatuses(bytes, options.idNamespace) : undefined;
  if (onNamed) statuses?.named.forEach((tripId) => onNamed(tripId));
  // A deleted trip often lists no stops, so the calls above may not have met it.
  if (onWithdrawn)
    for (const tripId of [...(statuses?.cancelled ?? []), ...(statuses?.deleted ?? [])])
      onWithdrawn(tripId);
  const cancelled = statuses?.cancelled ?? cancelledTripIds(bytes, options.idNamespace);
  return arrivals.filter((arrival) => !cancelled.has(arrival.tripId));
}

/** Whether a trip feed's current read still stands behind a call kept from an earlier one. */
export function readStationCallStatus(
  bytes: Uint8Array,
  tripRoutes?: ReadonlyMap<string, TripRoute>,
  options: PredictionIdentityOptions = {},
) {
  const listed = new Set<string>();
  const cancelled = cancelledTripIds(bytes, options.idNamespace);
  const deleted = new Set<string>();
  const skipped = new Map<string, { stopId: string | undefined; stopSequence?: number }[]>();
  walkFeedMessage(bytes, {
    onEntity: (entity) => {
      const { entityId, updates } = readEntity(entity, options);
      // Parse every update first, so a malformed entity adds nothing to listed, deleted or skipped.
      const trips = updates.map((update) => readTripUpdate(update, entityId, tripRoutes, options));
      for (const trip of trips) {
        const tripId = trip.tripId.trim();
        listed.add(tripId);
        if (trip.descriptor?.deleted) deleted.add(tripId);
        // A placeholder origin is still a call, so a kept copy of it is not a withdrawn stop.
        const placeholder =
          trip.descriptor && placeholderOrigin(trip.stopUpdates, trip.descriptor, options)?.origin;
        for (const stop of trip.stopUpdates) {
          if (stop.relationship !== "SKIPPED" || stop === placeholder) continue;
          const calls = skipped.get(tripId) ?? [];
          calls.push({
            stopId: stop.stopId,
            ...(stop.hasStopSequence ? { stopSequence: stop.stopSequence } : {}),
          });
          skipped.set(tripId, calls);
        }
      }
    },
  });
  return {
    lists: (call: ArrivalPrediction) => listed.has(call.tripId),
    withdraws: (call: ArrivalPrediction) =>
      cancelled.has(call.tripId) ||
      deleted.has(call.tripId) ||
      (skipped.get(call.tripId)?.some((skip) =>
        // The sequence tells apart two visits of a loop trip to one stop.
        skip.stopSequence !== undefined && (call.stopSequence > 0 || call.statedZeroSequence)
          ? skip.stopSequence === call.stopSequence
          : skip.stopId === call.stopId,
      ) ??
        false),
  };
}

function readEntity(reader: ProtobufReader, options: PredictionIdentityOptions) {
  let entityId = "";
  const updates: ProtobufReader[] = [];
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 1 && wire === 2)
      entityId = namespaceFeedId(reader.readString(), options.idNamespace);
    else if (field === 3 && wire === 2) updates.push(reader.readSubReader());
    else reader.skip(wire);
  }
  return { entityId, updates };
}

function decodeEntity(
  reader: ProtobufReader,
  arrivals: ArrivalPrediction[],
  relevantStopIds: ReadonlySet<string> | undefined,
  tripRoutes?: ReadonlyMap<string, TripRoute>,
  options: PredictionIdentityOptions = {},
  onUnrouted?: (tripId: string) => void,
  onWithdrawn?: (key: string) => void,
  onUntracked?: (tripId: string) => void,
  onLastListed?: (tripId: string, stopSequence: number) => void,
): void {
  const { entityId, updates } = readEntity(reader, options);
  for (const update of updates)
    decodeTripUpdate(
      update,
      entityId,
      arrivals,
      relevantStopIds,
      tripRoutes,
      options,
      onUnrouted,
      onWithdrawn,
      onUntracked,
      onLastListed,
    );
}

function readVehicleId(reader: ProtobufReader, options: PredictionIdentityOptions) {
  let vehicleId: string | undefined;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    if (tag[0] === 1 && tag[1] === 2)
      vehicleId = namespaceFeedId(reader.readString(), options.idNamespace).trim();
    else reader.skip(tag[1]);
  }
  return vehicleId || undefined;
}

function readTripUpdate(
  reader: ProtobufReader,
  entityId: string,
  tripRoutes: ReadonlyMap<string, TripRoute> | undefined,
  options: PredictionIdentityOptions,
  timedStopIds?: ReadonlySet<string>,
) {
  let tripId = entityId;
  let routeId = "";
  let vehicleId: string | undefined;
  let directionId: number | undefined;
  let canceled = false;
  const stopUpdates: ReturnType<typeof readLiveStopUpdate>[] = [];
  let descriptor: ReturnType<typeof decodeTripDescriptor> | undefined;

  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [fieldNum, wireType] = tag;
    if (fieldNum === 1 && wireType === 2) {
      const value = decodeTripDescriptor(
        reader.readSubReader(),
        tripRoutes,
        options.idNamespace,
        options.tripDirectionExtension,
        options.tripDirectionCodes,
      );
      descriptor = value;
      tripId = value.tripId ?? tripId;
      routeId = value.routeId ?? routeId;
      directionId = value.directionId;
      canceled = value.canceled;
    } else if (fieldNum === 2 && wireType === 2) {
      stopUpdates.push(readLiveStopUpdate(reader.readSubReader(), options, timedStopIds));
    } else if (fieldNum === 3 && wireType === 2) {
      vehicleId = readVehicleId(reader.readSubReader(), options);
    } else {
      reader.skip(wireType);
    }
  }
  return { tripId, routeId, vehicleId, directionId, canceled, stopUpdates, descriptor };
}

function decodeTripUpdate(
  reader: ProtobufReader,
  entityId: string,
  arrivals: ArrivalPrediction[],
  relevantStopIds: ReadonlySet<string> | undefined,
  tripRoutes?: ReadonlyMap<string, TripRoute>,
  options: PredictionIdentityOptions = {},
  onUnrouted?: (tripId: string) => void,
  onWithdrawn?: (key: string) => void,
  onUntracked?: (tripId: string) => void,
  onLastListed?: (tripId: string, stopSequence: number) => void,
): void {
  const { tripId, routeId, vehicleId, directionId, canceled, stopUpdates, descriptor } =
    readTripUpdate(
      reader,
      entityId,
      tripRoutes,
      options,
      judgesWholeTrips(options) ? undefined : relevantStopIds,
    );

  const normalizedTripId = tripId.trim();
  if (onWithdrawn)
    for (const { stopId, relationship } of stopUpdates)
      if (relationship === "SKIPPED") onWithdrawn(`${normalizedTripId}\u0000${stopId}`);
  if (onLastListed) {
    const sequences = stopUpdates.flatMap((stop) =>
      stop.hasStopSequence ? stop.stopSequence : [],
    );
    if (sequences.length > 0) onLastListed(normalizedTripId, Math.max(...sequences));
  }
  const placed = routeId.trim() ? undefined : placeUnlistedTrip(stopUpdates, options);
  const normalizedRouteId = placed?.routeId ?? routeId.trim();
  if (canceled || !normalizedTripId) return;
  if (!normalizedRouteId) {
    const calls = stopUpdates.some(
      ({ stopId, relationship }) =>
        relationship !== "SKIPPED" && stopId && (!relevantStopIds || relevantStopIds.has(stopId)),
    );
    if (calls) onUnrouted?.(normalizedTripId);
    return;
  }
  if (!descriptor) return;
  const isScheduleOnly = !placed && isScheduleOnlyTrip(stopUpdates, descriptor, options);

  const complete = completeTripPattern(stopUpdates, normalizedRouteId, options);
  const unlisted = placed ? undefined : unlistedTripEnd(stopUpdates, descriptor, options);
  const resolvedDirectionId =
    placed?.directionId ?? unlisted?.directionId ?? directionId ?? complete?.directionId ?? 0;
  const rawDirection = entityId.split("|").at(-1)?.trim().toLowerCase();
  const hasEntityDirection =
    rawDirection === "north" ||
    rawDirection === "south" ||
    rawDirection === "east" ||
    rawDirection === "west";
  const directionInferred = !placed && directionId === undefined && !hasEntityDirection;

  // A feed with its own direction enum also numbers trips its own way and lists each to its end.
  const listsOwnTrips = options.tripDirectionExtension !== undefined || unlisted !== undefined;
  const lastIndex = lastListedIndex(stopUpdates);
  const endIndex = unlisted?.index ?? (descriptor.added || listsOwnTrips ? lastIndex : -1);
  const endStopId = placed?.endStopId ?? stopUpdates[endIndex]?.stopId;

  // The operator calls such a trip delayed, so its timetable times no longer hold.
  const isHeldUp =
    isScheduleOnly && stopUpdates.some((stop) => delayedCall(stop, 0, vehicleId, options));
  if (isScheduleOnly && !isHeldUp) onUntracked?.(normalizedTripId);
  for (const [index, stop] of stopUpdates.entries()) {
    const fromTimetable =
      isScheduleOnly && !isHeldUp ? timetableCall(stop, descriptor, options) : undefined;
    const prediction =
      delayedCall(stop, index, vehicleId, options) ??
      (isScheduleOnly
        ? fromTimetable
        : (liveStopPrediction(stop, descriptor, options) ??
          (index === 0
            ? placeholderOriginPrediction(stopUpdates, descriptor, options)
            : undefined)));
    if (
      !prediction ||
      (relevantStopIds && (!prediction.stopId || !relevantStopIds.has(prediction.stopId)))
    )
      continue;
    arrivals.push({
      tripId: normalizedTripId,
      // The timetable lacks a placed trip, so a lookup would only miss.
      ...(listsOwnTrips || placed
        ? { staticTripId: null }
        : staticTripField(normalizedTripId, options)),
      routeId: normalizedRouteId,
      // A vehicle named on a trip nothing tracks is only assigned to it.
      ...(vehicleId && !fromTimetable ? { vehicleId } : {}),
      directionId: resolvedDirectionId,
      stopSequence: stop.stopSequence || (complete ? index + 1 : 0),
      ...(complete || placed
        ? { isTerminalCall: !placed && index === stopUpdates.length - 1 }
        : unlisted
          ? { isTerminalCall: index === unlisted.index }
          : {}),
      ...(index === lastIndex ? { isLastListedCall: true as const } : {}),
      ...(endStopId ? { addedTripEnd: { stopId: endStopId, isThisCall: index === endIndex } } : {}),
      scheduleRelationship: stop.relationship,
      ...prediction,
      ...timetabledField(prediction, options),
      isRealtime: !fromTimetable,
      rawEntityId: entityId.trim() || undefined,
      ...(directionInferred ? { directionInferred: true } : {}),
      ...((stop.headsign ?? complete?.headsign) === undefined
        ? {}
        : { headsign: stop.headsign ?? complete?.headsign }),
    });
  }
}
