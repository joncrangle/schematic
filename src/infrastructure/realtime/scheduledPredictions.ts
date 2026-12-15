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
  /** Present only for a feed that drops unproven trips absent from this set. */
  readonly trackedTripIds?: ReadonlySet<string>;
  /** When the feeds were read, to tell a vehicle working a trip from one assigned early. */
  readonly readAt?: number;
  /** How far after the timetable a time still repeats it, for a publisher that pads its echoes. */
  readonly scheduleEchoLateSeconds?: number;
  /** How far off the timetable a call still ahead may be before its whole trip drops. */
  readonly maxScheduleDeviationSeconds?: number;
  readonly coversServiceDate?: ScheduledStopLookup["coversServiceDate"];
  /** Present only for a feed whose unproven trips drop without a timetable comparison. */
  readonly dropUntrackedCalls?: true;
  /** Present only for a feed whose trips need a stated delay to count as live. */
  readonly dropUndelayedTrips?: true;
}
/** Producers round an echoed timetable time, so exact equality would miss some. */
const SCHEDULE_ECHO_TOLERANCE_MS = 30_000;
/** A vehicle named on a trip starting later than this is assigned to it, not yet working it. */
const TRACKING_LEAD_MS = 30 * 60_000;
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
/** Within rounding or declared padding of the timetable, or that time cut to the whole minute. */
function repeatsTime(predicted: number, scheduled: number, options: PredictionIdentityOptions) {
  const offset = predicted - scheduled;
  const lateTolerance =
    options.scheduleEchoLateSeconds === undefined
      ? SCHEDULE_ECHO_TOLERANCE_MS
      : options.scheduleEchoLateSeconds * 1000;
  return (
    (offset >= -SCHEDULE_ECHO_TOLERANCE_MS && offset <= lateTolerance) ||
    predicted === scheduled - (scheduled % 60_000)
  );
}
/** A time off the feed's own scheduled time shows a delay as surely as the delay field. */
function missesPublishedSchedule(
  event: ReturnType<typeof readLiveStopUpdate>["arrival"],
  options: PredictionIdentityOptions,
) {
  return (
    event?.predictedTime !== undefined &&
    event.scheduledTime !== undefined &&
    !repeatsTime(event.predictedTime, event.scheduledTime, options)
  );
}
/** The feed itself shows this call is live, with no vehicle or timetable. */
function statesLiveEvidence(
  stop: ReturnType<typeof readLiveStopUpdate>,
  options: PredictionIdentityOptions,
): boolean {
  if (stop.relationship !== "SCHEDULED") return false;
  const shows = (event: typeof stop.arrival) =>
    Boolean(event?.statedDelaySeconds) || missesPublishedSchedule(event, options);
  // Once a call has departed, how its vehicle arrived says nothing about the calls ahead.
  const departed =
    options.readAt !== undefined &&
    stop.departure?.predictedTime !== undefined &&
    stop.departure.predictedTime < options.readAt;
  return shows(stop.departure) || (!departed && shows(stop.arrival));
}
function scheduledCall(
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): ScheduledStopTime | undefined {
  if (!trip.tripId || !trip.routeId) return undefined;
  return options.scheduledStops?.get(
    scheduledStopKey({
      ...trip,
      tripId: trip.tripId,
      routeId: trip.routeId,
      stopSequence: stop.stopSequence,
      stopId: stop.stopId,
    }),
  );
}
/** Feeds drop calls already made, so any listed call or the published start can show nearness. */
function isTracked(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): boolean {
  if (!trip.tripId || !options.trackedTripIds?.has(trip.tripId)) return false;
  if (options.readAt === undefined) return true;
  const times = stops.flatMap((stop) => {
    const scheduled = scheduledCall(stop, trip, options);
    return [absoluteEvent(stop)?.predictedTime, scheduled?.tripStartTime].filter(
      (time) => time !== undefined,
    );
  });
  const latestStart = options.readAt + TRACKING_LEAD_MS;
  return times.length === 0 || times.some((time) => time <= latestStart);
}
function scheduledTimeOf(
  event: NonNullable<ReturnType<typeof absoluteEvent>>,
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): number | undefined {
  if (event.scheduledTime !== undefined) return event.scheduledTime;
  const scheduled = scheduledCall(stop, trip, options);
  return event === stop.departure
    ? (scheduled?.departureTime ?? scheduled?.arrivalTime)
    : (scheduled?.arrivalTime ?? scheduled?.departureTime);
}
/** A bus logged onto a trip it isn't working is predicted far from that trip's timetable. */
function strandsFromTimetable(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): boolean {
  const limit = options.maxScheduleDeviationSeconds;
  if (limit === undefined) return false;
  return stops.some((stop) => {
    const event = absoluteEvent(stop);
    if (!event || stop.relationship !== "SCHEDULED") return false;
    const predicted = event.predictedTime!;
    if (options.readAt !== undefined && predicted < options.readAt) return false;
    const scheduled = scheduledTimeOf(event, stop, trip, options);
    return scheduled !== undefined && Math.abs(predicted - scheduled) > limit * 1000;
  });
}
/** How one call without live evidence of its own compares with the timetable. */
function compareWithTimetable(
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): "repeats" | "moved" | "unknown" {
  const event = absoluteEvent(stop);
  // A zero delay without a time is the timetable by definition.
  if (!event) return stop.arrival?.hasDelay || stop.departure?.hasDelay ? "repeats" : "unknown";
  const scheduledTime = scheduledTimeOf(event, stop, trip, options);
  // No published timetable could rule out a repeat on a date none covers.
  if (options.coversServiceDate?.(event.predictedTime!, trip.startDate, scheduledTime) === false)
    return "repeats";
  if (scheduledTime === undefined) return "unknown";
  return repeatsTime(event.predictedTime!, scheduledTime, options) ? "repeats" : "moved";
}
/** Judged over the whole update, so no board loses a call of a kept trip and skips the next bus. */
export function isScheduleOnlyTrip(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): boolean {
  if (options.dropUndelayedTrips) return !stops.some(statesDelay);
  if (options.trackedTripIds === undefined) return false;
  if (strandsFromTimetable(stops, trip, options)) return true;
  if (stops.some((stop) => statesLiveEvidence(stop, options)) || isTracked(stops, trip, options))
    return false;
  if (options.dropUntrackedCalls) return true;
  const compared = stops
    .filter((stop) => stop.relationship === "SCHEDULED")
    .map((stop) => compareWithTimetable(stop, trip, options));
  // A trip no call of which can be compared stays, as nothing shows it repeats the timetable.
  return compared.includes("repeats") && !compared.includes("moved");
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
  if (absolute)
    return {
      predictedTime: absolute.predictedTime!,
      delaySeconds: absolute.delaySeconds,
      stopId: stop.stopId,
      ...origin,
    };
  const scheduled = scheduledCall(stop, trip, options);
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
      readAt: options.readAt,
      scheduleEchoLateSeconds: options.scheduleEchoLateSeconds,
      maxScheduleDeviationSeconds: options.maxScheduleDeviationSeconds,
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
            const requested = (stop: ReturnType<typeof readLiveStopUpdate>) =>
              !options.stopIds || !stop.stopId || options.stopIds.has(stop.stopId);
            // Only a trip nothing else vouches for needs its calls, at any stop, compared.
            const judged =
              comparesTimetable &&
              stops.some(requested) &&
              !stops.some((stop) => statesLiveEvidence(stop, identity)) &&
              !isTracked(stops, trip, identity);
            // A deviation limit applies to tracked and delayed trips too.
            const capped =
              comparesTimetable &&
              identity.maxScheduleDeviationSeconds !== undefined &&
              stops.some(requested);
            // A vehicle named on a far call needs the published start, whatever the feed states.
            const needsStart = judged && options.trackedTripIds?.has(trip.tripId);
            for (const stop of stops) {
              if (stop.relationship !== "SCHEDULED") continue;
              const absolute = absoluteEvent(stop);
              const needsTimetable = absolute
                ? needsStart || ((judged || capped) && absolute.scheduledTime === undefined)
                : delayOnly &&
                  requested(stop) &&
                  (stop.arrival?.hasDelay || stop.departure?.hasDelay);
              if (!needsTimetable) continue;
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
