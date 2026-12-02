import * as Effect from "effect/Effect";
import type { SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopTime,
  type ScheduledStopRequest,
} from "~/domain/surface/scheduledStopTimes";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import { namespaceFeedId } from "../gtfs/feedIdentity";
import { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";
import { decodeTripDescriptor, decodeStopTimeEvent } from "./gtfsTripDescriptor";

export interface PredictionIdentityOptions {
  readonly completeTripUpdates?: true;
  readonly stopSequenceZero?: "published";
  readonly stopLocations?: ReadonlyMap<
    string,
    { readonly name: string; readonly lat: number; readonly lon: number }
  >;
  readonly routeInterpretation?: import("~/agencies/types").RouteInterpretationConfig;
  readonly tripDirectionExtension?: import("~/agencies/types").TripDirectionExtension;
  readonly idNamespace?: string;
  readonly stopAliases?: ReadonlyMap<string, string>;
  readonly scheduledStops?: ReadonlyMap<string, ScheduledStopTime>;
  /** Present only for a feed that drops unproven calls on trips absent from this set. */
  readonly trackedTripIds?: ReadonlySet<string>;
  readonly coversServiceDate?: ScheduledStopLookup["coversServiceDate"];
  /** Present only for a feed whose unproven calls drop without a timetable comparison. */
  readonly dropUntrackedCalls?: true;
  /** Present only for a feed whose trips need a stated delay to count as live. */
  readonly dropUndelayedTrips?: true;
}
/** Producers round an echoed timetable time, so exact equality would miss some. */
const SCHEDULE_ECHO_TOLERANCE_MS = 30_000;
export function statesDelay(stop: ReturnType<typeof readLiveStopUpdate>): boolean {
  return Boolean(stop.arrival?.statedDelaySeconds || stop.departure?.statedDelaySeconds);
}
export function canonicalFeedStopId(value: string, options: PredictionIdentityOptions): string {
  const id = namespaceFeedId(value, options.idNamespace);
  return options.stopAliases?.get(id) ?? id;
}
export function readLiveStopUpdate(reader: ProtobufReader, options: PredictionIdentityOptions) {
  let stopSequence = 0,
    hasStopSequence = false,
    stopId: string | undefined,
    relationship: "SCHEDULED" | "SKIPPED" | "NO_DATA" = "SCHEDULED",
    headsign: string | undefined;
  let arrival: ReturnType<typeof decodeStopTimeEvent> | undefined, departure: typeof arrival;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 1 && wire === 0) {
      stopSequence = reader.readVarint();
      hasStopSequence = true;
    } else if (field === 4 && wire === 2)
      stopId = canonicalFeedStopId(reader.readString(), options) || undefined;
    else if (field === 2 && wire === 2) arrival = decodeStopTimeEvent(reader.readSubReader());
    else if (field === 3 && wire === 2) departure = decodeStopTimeEvent(reader.readSubReader());
    else if (field === 5 && wire === 0) {
      const value = reader.readVarint();
      if (value === 1) relationship = "SKIPPED";
      else if (value === 2) relationship = "NO_DATA";
    } else if (field === 7 && wire === 2) headsign = reader.readString().trim() || undefined;
    else reader.skip(wire);
  }
  return { stopSequence, hasStopSequence, stopId, relationship, headsign, arrival, departure };
}
/** Absolute times always win; departure wins over arrival regardless of field order. */
function absoluteEvent(stop: ReturnType<typeof readLiveStopUpdate>) {
  return stop.departure?.predictedTime !== undefined
    ? stop.departure
    : stop.arrival?.predictedTime !== undefined
      ? stop.arrival
      : undefined;
}
/** A time off the feed's own scheduled time shows a delay as surely as the delay field. */
function missesPublishedSchedule(event: ReturnType<typeof readLiveStopUpdate>["arrival"]) {
  return (
    event?.predictedTime !== undefined &&
    event.scheduledTime !== undefined &&
    Math.abs(event.predictedTime - event.scheduledTime) > SCHEDULE_ECHO_TOLERANCE_MS
  );
}
/** Neither a vehicle nor either event's delay shows that this call is live. */
function lacksLiveEvidence(
  stop: ReturnType<typeof readLiveStopUpdate>,
  tripId: string | undefined,
  options: PredictionIdentityOptions,
): boolean {
  return (
    options.trackedTripIds !== undefined &&
    !(tripId && options.trackedTripIds.has(tripId)) &&
    !statesDelay(stop) &&
    !missesPublishedSchedule(stop.arrival) &&
    !missesPublishedSchedule(stop.departure)
  );
}
/** True for a repeat of the timetable, or a call no published timetable could rule one out for. */
function mayRepeatTimetable(
  stop: ReturnType<typeof readLiveStopUpdate>,
  event: NonNullable<ReturnType<typeof absoluteEvent>>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): boolean {
  let scheduledTime = event.scheduledTime;
  if (scheduledTime === undefined && trip.tripId && trip.routeId) {
    const scheduled = options.scheduledStops?.get(
      scheduledStopKey({
        ...trip,
        tripId: trip.tripId,
        routeId: trip.routeId,
        stopSequence: stop.stopSequence,
        stopId: stop.stopId,
      }),
    );
    scheduledTime =
      event === stop.departure
        ? (scheduled?.departureTime ?? scheduled?.arrivalTime)
        : (scheduled?.arrivalTime ?? scheduled?.departureTime);
  }
  return (
    options.coversServiceDate?.(event.predictedTime!, trip.startDate, scheduledTime) === false ||
    (scheduledTime !== undefined &&
      Math.abs(event.predictedTime! - scheduledTime) <= SCHEDULE_ECHO_TOLERANCE_MS)
  );
}
export function liveStopPrediction(
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
) {
  if (stop.relationship !== "SCHEDULED") return undefined;
  const origin =
    options.stopSequenceZero === "published" && stop.hasStopSequence && stop.stopSequence === 0
      ? { statedZeroSequence: true as const }
      : {};
  const absolute = absoluteEvent(stop);
  if (absolute) {
    if (
      lacksLiveEvidence(stop, trip.tripId, options) &&
      (options.dropUntrackedCalls || mayRepeatTimetable(stop, absolute, trip, options))
    )
      return undefined;
    return {
      predictedTime: absolute.predictedTime!,
      delaySeconds: absolute.delaySeconds,
      stopId: stop.stopId,
      ...origin,
    };
  }
  if (!trip.tripId || !trip.routeId || lacksLiveEvidence(stop, trip.tripId, options))
    return undefined;
  const scheduled = options.scheduledStops?.get(
    scheduledStopKey({
      ...trip,
      tripId: trip.tripId,
      routeId: trip.routeId,
      stopSequence: stop.stopSequence,
      stopId: stop.stopId,
    }),
  );
  if (!scheduled || (stop.stopId && scheduled.stopId !== stop.stopId)) return undefined;
  const event =
    stop.departure?.hasDelay && scheduled.departureTime !== undefined
      ? { live: stop.departure, time: scheduled.departureTime }
      : stop.arrival?.hasDelay && scheduled.arrivalTime !== undefined
        ? { live: stop.arrival, time: scheduled.arrivalTime }
        : undefined;
  return event
    ? {
        predictedTime: event.time + event.live.delaySeconds * 1000,
        delaySeconds: event.live.delaySeconds,
        stopId: scheduled.stopId,
        ...origin,
      }
    : undefined;
}
export interface SchedulePreparationOptions extends PredictionIdentityOptions {
  readonly scheduleOnlyPredictions?: "drop" | "drop-untracked" | "drop-undelayed-trips";
  readonly dropOutsideScheduleDates?: true;
  readonly tripDirectionExtension?: import("~/agencies/types").TripDirectionExtension;
  readonly emptyTripUpdates?: "error";
  readonly tripRoutes?: ReadonlyMap<string, import("~/domain/surface/boarding").TripRoute>;
  readonly idNamespace?: string;
  readonly predictionTimeSource?: "static-with-delay";
  readonly stopIdAliases?: "static-code";
  readonly stopIdOverrides?: Readonly<Record<string, string>>;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  readonly stopIds?: ReadonlySet<string>;
  readonly routeIds?: ReadonlySet<string>;
}
/** Look up only the calls at requested stops that need the timetable to be judged. */
export function prepareScheduledPredictions(
  bytes: Uint8Array,
  options: SchedulePreparationOptions,
): Effect.Effect<PredictionIdentityOptions, unknown> {
  return Effect.gen(function* () {
    if (options.emptyTripUpdates === "error")
      yield* Effect.try({
        try: () => {
          let found = false;
          walkFeedMessage(bytes, {
            onEntity(entity) {
              while (entity.hasMore()) {
                const tag = entity.readTag();
                if (!tag) break;
                if (tag[0] === 3 && tag[1] === 2) {
                  entity.readSubReader();
                  found = true;
                } else entity.skip(tag[1]);
              }
            },
          });
          if (!found) throw new Error("Trip updates unavailable: upstream feed is empty");
        },
        catch: (cause) => cause,
      });
    const stopAliases = new Map<string, string>();
    if (options.stopIdAliases) {
      if (!options.getSourceAgencyScope)
        return yield* Effect.fail(new Error("Stop identity assets unavailable"));
      const scope = yield* options.getSourceAgencyScope();
      for (const [code, ids] of scope.stopsByCode ?? []) {
        const candidates = options.idNamespace
          ? ids.filter((id) => id.startsWith(options.idNamespace + ":"))
          : ids;
        const alias = namespaceFeedId(code, options.idNamespace);
        if (candidates.length === 1 && !scope.stopIds.has(alias))
          stopAliases.set(alias, candidates[0]);
      }
    }
    // An explicit override outranks a public stop code that happens to match.
    for (const [published, stopId] of Object.entries(options.stopIdOverrides ?? {}))
      stopAliases.set(
        namespaceFeedId(published, options.idNamespace),
        namespaceFeedId(stopId, options.idNamespace),
      );
    const identity = {
      completeTripUpdates: options.completeTripUpdates,
      stopSequenceZero: options.stopSequenceZero,
      stopLocations: options.stopLocations,
      routeInterpretation: options.routeInterpretation,
      idNamespace: options.idNamespace,
      stopAliases,
      tripDirectionExtension: options.tripDirectionExtension,
      trackedTripIds: options.trackedTripIds,
      coversServiceDate: options.dropOutsideScheduleDates
        ? options.getScheduledStopTimes?.coversServiceDate
        : undefined,
      ...(options.scheduleOnlyPredictions === "drop-undelayed-trips"
        ? { dropUndelayedTrips: true as const }
        : {}),
      ...(options.scheduleOnlyPredictions === "drop-untracked"
        ? { dropUntrackedCalls: true as const }
        : {}),
    };
    const delayOnly = options.predictionTimeSource === "static-with-delay";
    const comparesTimetable = options.trackedTripIds !== undefined && !identity.dropUntrackedCalls;
    if (!delayOnly && !comparesTimetable) return identity;
    if (delayOnly && !options.getScheduledStopTimes)
      return yield* Effect.fail(new Error("Static schedule resolver unavailable"));
    const requests = yield* Effect.try(() => {
      const found = new Map<string, ScheduledStopRequest>();
      walkFeedMessage(bytes, {
        onEntity(entity) {
          const pending: ScheduledStopRequest[] = [];
          while (entity.hasMore()) {
            const tag = entity.readTag();
            if (!tag) break;
            if (tag[0] !== 3 || tag[1] !== 2) {
              entity.skip(tag[1]);
              continue;
            }
            const update = entity.readSubReader(),
              stops: ReturnType<typeof readLiveStopUpdate>[] = [];
            let trip: ReturnType<typeof decodeTripDescriptor> | undefined;
            while (update.hasMore()) {
              const field = update.readTag();
              if (!field) break;
              if (field[0] === 1 && field[1] === 2)
                trip = decodeTripDescriptor(
                  update.readSubReader(),
                  options.tripRoutes,
                  options.idNamespace,
                );
              else if (field[0] === 2 && field[1] === 2)
                stops.push(readLiveStopUpdate(update.readSubReader(), identity));
              else update.skip(field[1]);
            }
            if (!trip?.tripId || !trip.routeId || trip.canceled) continue;
            const routeId = trip.routeId;
            // Echo checks match routes as loosely as the decoders, so no admitted call skips one.
            if (
              options.routeIds &&
              !options.routeIds.has(routeId) &&
              !(
                options.trackedTripIds &&
                [...options.routeIds].some((wanted) => routeIdsMatch(wanted, routeId))
              )
            )
              continue;
            for (const stop of stops) {
              if (stop.relationship !== "SCHEDULED") continue;
              const absolute = absoluteEvent(stop);
              const needsTimetable = absolute
                ? comparesTimetable &&
                  absolute.scheduledTime === undefined &&
                  lacksLiveEvidence(stop, trip.tripId, identity)
                : delayOnly && (stop.arrival?.hasDelay || stop.departure?.hasDelay);
              if (!needsTimetable) continue;
              if (options.stopIds && stop.stopId && !options.stopIds.has(stop.stopId)) continue;
              pending.push({
                ...trip,
                tripId: trip.tripId,
                routeId: trip.routeId,
                stopId: stop.stopId,
                stopSequence: stop.stopSequence,
              });
            }
          }
          for (const request of pending) found.set(scheduledStopKey(request), request);
        },
      });
      return [...found.values()];
    });
    if (!requests.length) return { ...identity, scheduledStops: new Map() };
    if (!options.getScheduledStopTimes)
      return yield* Effect.fail(new Error("Static schedule resolver unavailable"));
    return { ...identity, scheduledStops: yield* options.getScheduledStopTimes(requests) };
  });
}
