import * as Effect from "effect/Effect";
import type { SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopTime,
  type ScheduledStopRequest,
} from "~/domain/surface/scheduledStopTimes";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import { namespaceFeedId } from "../gtfs/feedIdentity";
import { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";
import { decodeTripDescriptor, decodeStopTimeEvent } from "./gtfsTripDescriptor";
import { resolveStopJoin } from "./tripSequenceStopJoin";

export interface PredictionIdentityOptions {
  readonly completeTripUpdates?: true;
  readonly stopSequenceZero?: "published";
  /** Present only for a feed whose unstarted trips mark a first call SKIPPED as a placeholder. */
  readonly skippedOriginIsPlaceholder?: true;
  /** Present only for a feed whose NO_DATA calls are a held-up vehicle's. */
  readonly noDataIsDelayed?: true;
  /** Calls at or after this time carry their timetable time, not a prediction. */
  readonly timetableFrom?: number;
  /** Newest stop sequence of each vehicle on a trip; unset where the vehicle states none. */
  readonly vehicleStopSequences?: ReadonlyMap<string, number | undefined>;
  readonly stopLocations?: ReadonlyMap<
    string,
    {
      readonly name: string;
      readonly lat: number;
      readonly lon: number;
      readonly lines?: readonly string[];
    }
  >;
  readonly routeInterpretation?: import("~/agencies/types").RouteInterpretationConfig;
  readonly tripDirectionExtension?: import("~/agencies/types").TripDirectionExtension;
  readonly tripDirectionCodes?: import("~/agencies/types").TripDirectionCodes;
  readonly idNamespace?: string;
  readonly stopAliases?: ReadonlyMap<string, string>;
  /** Static stops a `stopJoin` feed may serve with a call it couldn't place. */
  readonly unplacedStopIds?: ReadonlySet<string>;
  /** Static trip by feed trip ID, present only for a feed declaring `tripJoin`. */
  readonly staticTripIds?: ReadonlyMap<string, string>;
  /** Updates run to the trip's end, and `staticTripIds` holds only lone calls that are departures. */
  readonly loneCallJoin?: { readonly timeZone: string };
  readonly scheduledStops?: ReadonlyMap<string, ScheduledStopTime>;
  /** Present only for a feed that drops unproven trips absent from this set. */
  readonly trackedTripIds?: ReadonlySet<string>;
  /** When the feeds were read, to tell a vehicle working a trip from one assigned early. */
  readonly readAt?: number;
  /** How far after the timetable a time still repeats it, for a publisher that pads its echoes. */
  readonly scheduleEchoLateSeconds?: number;
  readonly coversServiceDate?: ScheduledStopLookup["coversServiceDate"];
  /** Present only for a feed whose unproven trips drop without a timetable comparison. */
  readonly dropUntrackedCalls?: true;
  /** Present only for a feed whose dropped timetable repeats its station boards still list. */
  readonly listsTimetableRepeats?: true;
  /** Present only for a feed whose trips need a stated delay to count as live. */
  readonly dropUndelayedTrips?: true;
  /** Trips kept while still at their first stop: every one, or those whose update names a vehicle. */
  readonly unstartedTripIds?: ReadonlySet<string> | "all";
  readonly undelayedOrigins?: UndelayedOrigins;
  readonly unlistedTripPatterns?: readonly UnlistedTripPattern[];
}
interface UndelayedOrigins {
  readonly stopIds: readonly string[];
  readonly withinMinutes: number;
}
interface UnlistedTripPattern {
  readonly stopIds: readonly string[];
  readonly routeId: string;
  readonly directionId: number;
  readonly endStopId: string;
  readonly withinMinutes: number;
}
/** Producers round an echoed timetable time, so exact equality would miss some. */
const SCHEDULE_ECHO_TOLERANCE_MS = 30_000;
/** A vehicle named on a trip starting later than this is assigned to it, not yet working it. */
const TRACKING_LEAD_MS = 30 * 60_000;
export function statesDelay(stop: ReturnType<typeof readLiveStopUpdate>): boolean {
  return Boolean(stop.arrival?.statedDelaySeconds || stop.departure?.statedDelaySeconds);
}
/** Marks a joined feed's trip with its static counterpart, or with null when none fits. */
export function staticTripField(tripId: string, options: PredictionIdentityOptions) {
  const staticTripId = options.staticTripIds?.get(tripId);
  // A joined lone call leaves its stop, even where a loop also ends there.
  if (options.loneCallJoin) return staticTripId ? { staticTripId, departureConfirmed: true } : {};
  return options.staticTripIds ? { staticTripId: staticTripId ?? null } : {};
}
export function canonicalFeedStopId(value: string, options: PredictionIdentityOptions): string {
  const id = namespaceFeedId(value, options.idNamespace);
  return options.stopAliases?.size ? (options.stopAliases.get(id) ?? id) : id;
}
/** Whether a feed's settings read the times of a trip's other calls to judge one of them. */
export function judgesWholeTrips(options: PredictionIdentityOptions): boolean {
  return Boolean(
    options.dropUndelayedTrips ||
    options.trackedTripIds ||
    options.unlistedTripPatterns ||
    options.skippedOriginIsPlaceholder,
  );
}
export function readLiveStopUpdate(
  reader: ProtobufReader,
  options: PredictionIdentityOptions,
  /** The only stops whose times are wanted; a call elsewhere then reads as having none. */
  timedStopIds?: ReadonlySet<string>,
) {
  let stopSequence = 0,
    hasStopSequence = false,
    stopId: string | undefined,
    relationship: "SCHEDULED" | "SKIPPED" | "NO_DATA" = "SCHEDULED",
    headsign: string | undefined;
  let arrivalReader: ProtobufReader | undefined, departureReader: ProtobufReader | undefined;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    const [field, wire] = tag;
    if (field === 1 && wire === 0) {
      const value = reader.readVarint();
      if (!Number.isSafeInteger(value)) continue;
      stopSequence = value;
      hasStopSequence = true;
    } else if (field === 4 && wire === 2)
      stopId = canonicalFeedStopId(reader.readString(), options) || undefined;
    else if (field === 2 && wire === 2) {
      // Every copy must be readable, though only the last counts.
      if (arrivalReader) decodeStopTimeEvent(arrivalReader);
      arrivalReader = reader.readSubReader();
    } else if (field === 3 && wire === 2) {
      if (departureReader) decodeStopTimeEvent(departureReader);
      departureReader = reader.readSubReader();
    } else if (field === 5 && wire === 0) {
      const value = reader.readVarint();
      if (value === 1) relationship = "SKIPPED";
      else if (value === 2) relationship = "NO_DATA";
    } else if (field === 7 && wire === 2) headsign = reader.readString().trim() || undefined;
    else reader.skip(wire);
  }
  const isTimed = !timedStopIds || !stopId || timedStopIds.has(stopId);
  // An unwanted time is passed over only if it is whole. Decoding any other one fails the trip.
  const arrival =
    arrivalReader && (isTimed || !arrivalReader.isFramed())
      ? decodeStopTimeEvent(arrivalReader)
      : undefined;
  const departure =
    departureReader && (isTimed || !departureReader.isFramed())
      ? decodeStopTimeEvent(departureReader)
      : undefined;
  return { stopSequence, hasStopSequence, stopId, relationship, headsign, arrival, departure };
}
/** A departure earlier than its own arrival is a placeholder, so the arrival stands in for it. */
function usableDeparture(stop: ReturnType<typeof readLiveStopUpdate>) {
  const { arrival, departure } = stop;
  return departure?.predictedTime !== undefined &&
    arrival?.predictedTime !== undefined &&
    departure.predictedTime < arrival.predictedTime
    ? undefined
    : departure;
}
/** Absolute times always win; departure wins over arrival regardless of field order. */
function absoluteEvent(stop: ReturnType<typeof readLiveStopUpdate>) {
  const departure = usableDeparture(stop);
  return departure?.predictedTime !== undefined
    ? departure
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
  const departureTime = usableDeparture(stop)?.predictedTime;
  const departed =
    options.readAt !== undefined && departureTime !== undefined && departureTime < options.readAt;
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
/** Still at its first stop and about to leave, on a feed whose such trips were seen to run. */
function isAboutToStart(
  [origin]: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  { unstartedTripIds, readAt }: PredictionIdentityOptions,
): boolean {
  if (!unstartedTripIds || readAt === undefined || !trip.tripId) return false;
  if (unstartedTripIds !== "all" && !unstartedTripIds.has(trip.tripId)) return false;
  // Feeds drop calls already made, so a later sequence listed first means the trip is underway.
  if (!origin?.hasStopSequence || origin.stopSequence > 1) return false;
  const leaves = absoluteEvent(origin)?.predictedTime;
  return leaves !== undefined && leaves > readAt && leaves <= readAt + TRACKING_LEAD_MS;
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
  let scheduledTime = event.scheduledTime;
  if (scheduledTime === undefined) {
    const scheduled = scheduledCall(stop, trip, options);
    scheduledTime =
      event === stop.departure
        ? (scheduled?.departureTime ?? scheduled?.arrivalTime)
        : (scheduled?.arrivalTime ?? scheduled?.departureTime);
  }
  // No published timetable could rule out a repeat on a date none covers.
  if (options.coversServiceDate?.(event.predictedTime!, trip.startDate, scheduledTime) === false)
    return "repeats";
  if (scheduledTime === undefined) return "unknown";
  return repeatsTime(event.predictedTime!, scheduledTime, options) ? "repeats" : "moved";
}
/** A trip waiting at a declared terminal has no delay to state until it leaves. */
function startsSoon(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  { undelayedOrigins, readAt }: PredictionIdentityOptions,
): boolean {
  const [origin] = stops;
  // A lone call is the end of a trip, not its start.
  if (!undelayedOrigins || readAt === undefined || !origin?.stopId || stops.length < 2)
    return false;
  const leaves = absoluteEvent(origin)?.predictedTime;
  return (
    leaves !== undefined &&
    leaves <= readAt + undelayedOrigins.withinMinutes * 60_000 &&
    undelayedOrigins.stopIds.includes(origin.stopId)
  );
}
/**
 * The declared pattern whose last calls are exactly this trip's, once the trip is about to run.
 * A trip that lists any other call stays unplaced, since a wrong line is worse than none.
 */
export function placeUnlistedTrip(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  { unlistedTripPatterns, readAt }: PredictionIdentityOptions,
): UnlistedTripPattern | undefined {
  const next = stops[0] && absoluteEvent(stops[0])?.predictedTime;
  if (!unlistedTripPatterns || readAt === undefined || next === undefined) return undefined;
  const matches = unlistedTripPatterns.filter(
    ({ stopIds, withinMinutes }) =>
      next <= readAt + withinMinutes * 60_000 &&
      stops.length <= stopIds.length &&
      stops.every(({ stopId }, index) => stopId === stopIds.at(index - stops.length)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
/** Index of the last of several listed calls. A lone one may be only the next stop: -1. */
export function lastListedIndex(stopUpdates: readonly { readonly relationship: string }[]): number {
  let listed = 0;
  let last = -1;
  for (const [index, { relationship }] of stopUpdates.entries()) {
    if (relationship === "SKIPPED") continue;
    listed += 1;
    last = index;
  }
  return listed > 1 ? last : -1;
}

/**
 * Where a trip the timetable lacks ends, on a feed declaring `tripDirectionCodes`, which lists each
 * trip to its last call. That stop also gives the direction on a route whose codes don't. A lone
 * call may be a bus leaving, so its index is -1.
 */
export function unlistedTripEnd(
  stopUpdates: readonly { readonly relationship: string; readonly stopId?: string }[],
  trip: { readonly isUnlisted: boolean; readonly routeId?: string } | undefined,
  { tripDirectionCodes }: PredictionIdentityOptions,
): { readonly index: number; readonly directionId?: 0 | 1 } | undefined {
  if (!trip?.isUnlisted) return undefined;
  const index = lastListedIndex(stopUpdates);
  const directionId =
    tripDirectionCodes?.byLastStop?.[trip.routeId ?? ""]?.[stopUpdates[index]?.stopId ?? ""];
  return { index, ...(directionId === undefined ? {} : { directionId }) };
}

/** Judged over the whole update, so no board loses a call of a kept trip and skips the next bus. */
export function isScheduleOnlyTrip(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
): boolean {
  if (options.dropUndelayedTrips) return !stops.some(statesDelay) && !startsSoon(stops, options);
  if (options.trackedTripIds === undefined) return false;
  if (
    stops.some((stop) => statesLiveEvidence(stop, options)) ||
    isTracked(stops, trip, options) ||
    isAboutToStart(stops, trip, options)
  )
    return false;
  if (options.dropUntrackedCalls) return true;
  const compared = stops
    .filter((stop) => stop.relationship === "SCHEDULED")
    .map((stop) => compareWithTimetable(stop, trip, options));
  // A trip no call of which can be compared stays, as nothing shows it repeats the timetable.
  return compared.includes("repeats") && !compared.includes("moved");
}
/**
 * A call of a trip that only repeats the timetable, at the timetable's own time. A call the
 * timetable can't place gives nothing, nor does a deleted trip or a day no calendar reaches.
 */
export function timetableCall(
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
) {
  if (!options.listsTimetableRepeats || trip.deleted || stop.relationship !== "SCHEDULED")
    return undefined;
  const scheduled = scheduledCall(stop, trip, options);
  const { arrival, departure } = stop;
  const predictedTime =
    departure?.scheduledTime ??
    scheduled?.departureTime ??
    arrival?.scheduledTime ??
    scheduled?.arrivalTime;
  if (predictedTime === undefined || options.readAt === undefined) return undefined;
  if (options.coversServiceDate?.(predictedTime, trip.startDate, predictedTime) === false)
    return undefined;
  if (predictedTime <= options.readAt || predictedTime > options.readAt + TIMETABLE_HORIZON_MS)
    return undefined;
  return {
    predictedTime,
    delaySeconds: 0,
    stopId: stop.stopId ?? scheduled?.stopId,
    isTimetabled: true as const,
    ...statedZeroOrigin(stop, options),
  };
}
function statedZeroOrigin(
  stop: ReturnType<typeof readLiveStopUpdate>,
  options: PredictionIdentityOptions,
) {
  return options.stopSequenceZero === "published" && stop.hasStopSequence && stop.stopSequence === 0
    ? { statedZeroSequence: true as const }
    : {};
}
/**
 * A trip not yet started lists its first call SKIPPED without times and the next call timed.
 * That first call is where the trip departs, so it is a placeholder, not a skipped stop.
 */
export function placeholderOrigin(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
) {
  if (!options.skippedOriginIsPlaceholder || !trip.tripId) return undefined;
  const [origin, next] = stops;
  if (!origin || !next || origin.relationship !== "SKIPPED" || absoluteEvent(origin))
    return undefined;
  const later = next.relationship === "SCHEDULED" ? absoluteEvent(next) : undefined;
  // A next call already made, or a vehicle beyond the origin, means the trip is underway.
  if (!later || (options.readAt !== undefined && later.predictedTime! <= options.readAt))
    return undefined;
  const originSequence = origin.hasStopSequence ? origin.stopSequence : 1;
  const vehicleSequence = options.vehicleStopSequences?.get(trip.tripId);
  if (vehicleSequence !== undefined && vehicleSequence > originSequence) return undefined;
  return { origin, later };
}
/** The origin's timetable time moved by the next call's delay, as GTFS-RT propagates a delay. */
export function placeholderOriginPrediction(
  stops: readonly ReturnType<typeof readLiveStopUpdate>[],
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
) {
  const placeholder = placeholderOrigin(stops, trip, options);
  if (!placeholder) return undefined;
  const { origin, later } = placeholder;
  const scheduled = scheduledCall(origin, trip, options);
  if (!scheduled || (origin.stopId && scheduled.stopId !== origin.stopId)) return undefined;
  const time = scheduled.departureTime ?? scheduled.arrivalTime;
  if (time === undefined) return undefined;
  return {
    predictedTime: time + later.delaySeconds * 1000,
    delaySeconds: later.delaySeconds,
    stopId: scheduled.stopId,
    scheduleRelationship: "SCHEDULED" as const,
    ...statedZeroOrigin(origin, options),
  };
}
/** How long a kept read may still call a vehicle delayed. */
export const DELAYED_CALL_MAX_AGE_MS = 5 * 60_000;
/**
 * A call the operator lists as delayed, with no time to give. It carries when the feed was read,
 * a millisecond apart along the trip, so it sorts and expires without passing for a prediction.
 */
export function delayedCall(
  stop: ReturnType<typeof readLiveStopUpdate>,
  index: number,
  vehicleId: string | undefined,
  { noDataIsDelayed, readAt }: PredictionIdentityOptions,
) {
  // Without a named vehicle, NO_DATA only says that nothing tracks the trip.
  if (!noDataIsDelayed || readAt === undefined || !vehicleId) return undefined;
  if (stop.relationship !== "NO_DATA" || absoluteEvent(stop)) return undefined;
  return {
    predictedTime: readAt + index,
    delaySeconds: 0,
    stopId: stop.stopId,
    isDelayed: true as const,
  };
}
/** Marks a call too far ahead for its publisher to have predicted. */
export function timetabledField(
  { predictedTime }: { readonly predictedTime: number },
  { timetableFrom }: PredictionIdentityOptions,
) {
  return timetableFrom !== undefined && predictedTime >= timetableFrom
    ? { isTimetabled: true as const }
    : {};
}
/** When the feed was published, which can be well before it was read. */
function readFeedTimestamp(bytes: Uint8Array): number | undefined {
  const feed = new ProtobufReader(bytes);
  while (feed.hasMore()) {
    const tag = feed.readTag();
    if (!tag) break;
    if (tag[0] !== 1 || tag[1] !== 2) {
      feed.skip(tag[1]);
      continue;
    }
    const header = feed.readSubReader();
    while (header.hasMore()) {
      const field = header.readTag();
      if (!field) break;
      if (field[0] === 3 && field[1] === 0) return header.readVarint() * 1000 || undefined;
      header.skip(field[1]);
    }
    break;
  }
  return undefined;
}
function timetableStart(
  bytes: Uint8Array,
  minutes: number | undefined,
  readAt = Date.now(),
): number | undefined {
  if (minutes === undefined) return undefined;
  // A fast publisher clock must not make a timetable time look predicted.
  return Math.min(readFeedTimestamp(bytes) ?? readAt, readAt) + minutes * 60_000;
}
export function liveStopPrediction(
  stop: ReturnType<typeof readLiveStopUpdate>,
  trip: ReturnType<typeof decodeTripDescriptor>,
  options: PredictionIdentityOptions,
) {
  if (stop.relationship !== "SCHEDULED") return undefined;
  const origin = statedZeroOrigin(stop, options);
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
  readonly untrackedTrips?: "timetable" | "hide";
  readonly unstartedTrips?: "named-vehicle" | "all";
  readonly dropOutsideScheduleDates?: true;
  readonly tripDirectionExtension?: import("~/agencies/types").TripDirectionExtension;
  readonly emptyTripUpdates?: "error" | "momentary";
  readonly timetableBeyondMinutes?: number;
  readonly tripRoutes?: ReadonlyMap<string, import("~/domain/surface/boarding").TripRoute>;
  readonly idNamespace?: string;
  readonly predictionTimeSource?: "static-with-delay";
  readonly ignoreCalendarRemovals?: true;
  readonly stopIdAliases?: "static-code";
  readonly stopJoin?: "trip-sequence";
  readonly stopIdOverrides?: Readonly<Record<string, string>>;
  /** Vehicles with a current fix. A trip that names one is tracked before the fix names the trip. */
  readonly trackedVehicleIds?: ReadonlySet<string>;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  readonly stopIds?: ReadonlySet<string>;
  readonly routeIds?: ReadonlySet<string>;
}
/** Published stop ID → static stop ID, from the feed's declared aliases and overrides. */
export function readStopAliases(
  options: Pick<
    SchedulePreparationOptions,
    "stopIdAliases" | "stopIdOverrides" | "idNamespace" | "getSourceAgencyScope"
  >,
): Effect.Effect<ReadonlyMap<string, string>, unknown> {
  return Effect.gen(function* () {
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
        // A code that is another stop's ID could mean either, but one that is its own can't.
        if (candidates.length === 1 && (candidates[0] === alias || !scope.stopIds.has(alias)))
          stopAliases.set(alias, candidates[0]);
      }
    }
    // An explicit override outranks a public stop code that happens to match.
    for (const [published, stopId] of Object.entries(options.stopIdOverrides ?? {}))
      stopAliases.set(
        namespaceFeedId(published, options.idNamespace),
        namespaceFeedId(stopId, options.idNamespace),
      );
    return stopAliases;
  });
}
/**
 * Adds the trips whose update names a tracked vehicle. A fix names only the trip a bus is working,
 * so its next departure, still on time, would otherwise pass for a timetable repeat.
 */
function withAssignedTrips(
  bytes: Uint8Array,
  { trackedTripIds, trackedVehicleIds, idNamespace, unstartedTrips }: SchedulePreparationOptions,
): Pick<PredictionIdentityOptions, "trackedTripIds" | "unstartedTripIds"> {
  const named = unstartedTrips === "named-vehicle" ? new Set<string>() : undefined;
  const unstartedTripIds = unstartedTrips === "all" ? "all" : named;
  if (!trackedTripIds || (!trackedVehicleIds?.size && !named))
    return { trackedTripIds, unstartedTripIds };
  const tracked = new Set(trackedTripIds);
  walkFeedMessage(bytes, {
    onEntity(entity) {
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        if (tag[0] !== 3 || tag[1] !== 2) {
          entity.skip(tag[1]);
          continue;
        }
        const update = entity.readSubReader();
        let tripId: string | undefined, vehicleId: string | undefined;
        while (update.hasMore()) {
          const field = update.readTag();
          if (!field) break;
          if (field[0] === 1 && field[1] === 2)
            tripId = decodeTripDescriptor(update.readSubReader(), undefined, idNamespace).tripId;
          else if (field[0] === 3 && field[1] === 2) {
            const vehicle = update.readSubReader();
            while (vehicle.hasMore()) {
              const part = vehicle.readTag();
              if (!part) break;
              if (part[0] === 1 && part[1] === 2)
                vehicleId = namespaceFeedId(vehicle.readString(), idNamespace).trim();
              else vehicle.skip(part[1]);
            }
          } else update.skip(field[1]);
        }
        if (!tripId || !vehicleId) continue;
        named?.add(tripId);
        if (trackedVehicleIds?.has(vehicleId)) tracked.add(tripId);
      }
    },
  });
  return { trackedTripIds: tracked, unstartedTripIds };
}
/** A declared feed answered without a single trip. */
export class EmptyTripFeedError extends Error {
  constructor() {
    super("Trip updates unavailable: upstream feed is empty");
  }
}
/** Look up only the calls at requested stops that need the timetable to be judged. */
export function prepareScheduledPredictions(
  bytes: Uint8Array,
  options: SchedulePreparationOptions,
): Effect.Effect<PredictionIdentityOptions, unknown> {
  return Effect.gen(function* () {
    if (options.emptyTripUpdates)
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
          if (!found) throw new EmptyTripFeedError();
        },
        catch: (cause) => cause,
      });
    const joined = options.stopJoin ? yield* resolveStopJoin(bytes, options) : undefined;
    const stopAliases = new Map([
      ...(joined?.stopAliases ?? []),
      ...(yield* readStopAliases(options)),
    ]);
    const { trackedTripIds, unstartedTripIds } = yield* Effect.try(() =>
      withAssignedTrips(bytes, options),
    );
    const timetableFrom = yield* Effect.try(() =>
      timetableStart(bytes, options.timetableBeyondMinutes, options.readAt),
    );
    const identity = {
      completeTripUpdates: options.completeTripUpdates,
      loneCallJoin: options.loneCallJoin,
      stopSequenceZero: options.stopSequenceZero,
      skippedOriginIsPlaceholder: options.skippedOriginIsPlaceholder,
      noDataIsDelayed: options.noDataIsDelayed,
      timetableFrom,
      vehicleStopSequences: options.vehicleStopSequences,
      stopLocations: options.stopLocations,
      routeInterpretation: options.routeInterpretation,
      idNamespace: options.idNamespace,
      stopAliases,
      unplacedStopIds: joined?.unplacedStopIds,
      staticTripIds: options.staticTripIds,
      tripDirectionExtension: options.tripDirectionExtension,
      tripDirectionCodes: options.tripDirectionCodes,
      trackedTripIds,
      unstartedTripIds,
      readAt: options.readAt,
      scheduleEchoLateSeconds: options.scheduleEchoLateSeconds,
      unlistedTripPatterns: options.unlistedTripPatterns,
      coversServiceDate: options.dropOutsideScheduleDates
        ? options.getScheduledStopTimes?.coversServiceDate
        : undefined,
      ...(options.scheduleOnlyPredictions === "drop-undelayed-trips"
        ? { dropUndelayedTrips: true as const, undelayedOrigins: options.undelayedOrigins }
        : {}),
      ...(options.scheduleOnlyPredictions === "drop-untracked"
        ? { dropUntrackedCalls: true as const }
        : {}),
      ...(options.scheduleOnlyPredictions === "drop" && options.untrackedTrips !== "hide"
        ? { listsTimetableRepeats: true as const }
        : {}),
    };
    const delayOnly = options.predictionTimeSource === "static-with-delay";
    const comparesTimetable = trackedTripIds !== undefined && !identity.dropUntrackedCalls;
    const placesOrigin = identity.skippedOriginIsPlaceholder === true;
    if (!delayOnly && !comparesTimetable && !placesOrigin) return identity;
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
                trackedTripIds &&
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
              !isTracked(stops, trip, identity) &&
              !isAboutToStart(stops, trip, identity);
            // A vehicle named on a far call needs the published start, whatever the feed states.
            const needsStart = judged && trackedTripIds?.has(trip.tripId);
            const placeholder = placesOrigin ? placeholderOrigin(stops, trip, identity) : undefined;
            if (placeholder && options.getScheduledStopTimes && requested(placeholder.origin))
              pending.push({
                ...trip,
                tripId: trip.tripId,
                routeId: trip.routeId,
                stopId: placeholder.origin.stopId,
                stopSequence: placeholder.origin.stopSequence,
              });
            for (const stop of stops) {
              if (stop.relationship !== "SCHEDULED") continue;
              const absolute = absoluteEvent(stop);
              const needsTimetable = absolute
                ? needsStart || (judged && absolute.scheduledTime === undefined)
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
                // Only a stated delay vouches that a removed trip is running.
                ...(options.ignoreCalendarRemovals && !absolute
                  ? { ignoreCalendarRemovals: true as const }
                  : {}),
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
