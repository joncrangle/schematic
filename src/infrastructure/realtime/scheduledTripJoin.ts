import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig, TripDirectionExtension } from "~/agencies/types";
import type { BlockRunLookup, TripRoute, TripRouteLookup } from "~/domain/surface/boarding";
import type { ScheduledStopLookup, ScheduledTrip } from "~/domain/surface/scheduledStopTimes";
import type { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";
import { idSuffixStripper } from "../gtfs/feedIdentity";
import { decodeTripDescriptor, feedTripIds, resolveTripRoutes } from "./gtfsTripDescriptor";
import {
  readLiveStopUpdate,
  readStopAliases,
  type PredictionIdentityOptions,
  type SchedulePreparationOptions,
} from "./scheduledPredictions";
import { joinLoneCalls } from "./loneCallJoin";
import { logger } from "~/infrastructure/logging/logger";

/** How far ahead of or behind its timetable a bus may run and still be named by it. */
const MAX_EARLY_MS = 15 * 60_000;
const MAX_LATE_MS = 90 * 60_000;
/** Trips this close to their timetable are told apart by time alone. */
const ON_TIME_MS = 60_000;
/** The live feed may call at a few stops the published pattern has since renamed or dropped. */
const MIN_MATCHED_SHARE = 0.8;

export interface LiveTripCall {
  readonly stopId: string;
  readonly sequence?: number;
  readonly time?: number;
}
export interface LiveTrip {
  readonly tripId: string;
  readonly routeId: string;
  readonly calls: readonly LiveTripCall[];
}

interface Alignment {
  /** Live call index paired with the scheduled call index that makes it. */
  readonly pairs: readonly (readonly [live: number, scheduled: number])[];
  readonly sameSequence: number;
}

/** Longest common order of stops; feeds may number the same calls differently. */
function align(live: readonly LiveTripCall[], scheduled: ScheduledTrip["calls"]): Alignment {
  const columns = scheduled.length + 1;
  const lengths = new Uint16Array((live.length + 1) * columns);
  for (let i = live.length - 1; i >= 0; i--)
    for (let j = scheduled.length - 1; j >= 0; j--)
      lengths[i * columns + j] =
        live[i]!.stopId === scheduled[j]!.stopId
          ? lengths[(i + 1) * columns + j + 1]! + 1
          : Math.max(lengths[(i + 1) * columns + j]!, lengths[i * columns + j + 1]!);
  const pairs: [number, number][] = [];
  let sameSequence = 0;
  for (let i = 0, j = 0; i < live.length && j < scheduled.length;) {
    if (live[i]!.stopId === scheduled[j]!.stopId) {
      pairs.push([i, j]);
      if (live[i]!.sequence === scheduled[j]!.sequence) sameSequence++;
      i++;
      j++;
    } else if (lengths[(i + 1) * columns + j]! > lengths[i * columns + j + 1]!) i++;
    else j++;
  }
  return { pairs, sameSequence };
}

interface Fit {
  readonly trip: ScheduledTrip;
  readonly matched: number;
  readonly sameSequence: number;
  readonly offset: number;
  /** The next stop and the last one after the listed calls: which way the bus goes, and how far. */
  readonly ahead: string;
}

function fitTrip(
  live: LiveTrip,
  trip: ScheduledTrip,
  { pairs, sameSequence }: Alignment,
): Fit | undefined {
  const last = pairs.at(-1);
  // Without its last listed call, the pattern may end before the bus does.
  if (!last || last[0] !== live.calls.length - 1) return undefined;
  if (pairs.length < live.calls.length * MIN_MATCHED_SHARE) return undefined;
  for (const [liveIndex, index] of pairs) {
    const call = trip.calls[index]!;
    const seconds = call.departure ?? call.arrival;
    const time = live.calls[liveIndex]!.time;
    if (time === undefined || seconds === null) continue;
    const offset = time - (trip.startsAt + seconds * 1000);
    if (offset < -MAX_EARLY_MS || offset > MAX_LATE_MS) return undefined;
    const ahead = JSON.stringify([trip.calls[last[1] + 1]?.stopId, trip.calls.at(-1)!.stopId]);
    return { trip, matched: pairs.length, sameSequence, offset, ahead };
  }
  return undefined;
}

/**
 * Names the static trip each live trip runs as. Trips that differ in where they go next stay
 * unnamed unless one is on time, since a wrong destination is worse than none.
 */
export function matchScheduledTrips(
  live: readonly LiveTrip[],
  scheduled: readonly ScheduledTrip[],
): ReadonlyMap<string, string> {
  const byRoute = new Map<string, ScheduledTrip[]>();
  for (const trip of scheduled) {
    const trips = byRoute.get(trip.routeId);
    if (trips) trips.push(trip);
    else byRoute.set(trip.routeId, [trip]);
  }
  const patterns = new Map<ScheduledTrip["calls"], string>();
  const patternOf = (calls: ScheduledTrip["calls"]) => {
    const pattern =
      patterns.get(calls) ??
      JSON.stringify(calls.map(({ sequence, stopId }) => [sequence, stopId]));
    patterns.set(calls, pattern);
    return pattern;
  };
  const joined = new Map<string, string>();
  for (const trip of live) {
    const alignments = new Map<string, Alignment>();
    let best: Fit[] = [];
    for (const candidate of byRoute.get(trip.routeId) ?? []) {
      const pattern = patternOf(candidate.calls);
      const alignment = alignments.get(pattern) ?? align(trip.calls, candidate.calls);
      alignments.set(pattern, alignment);
      const fit = fitTrip(trip, candidate, alignment);
      if (!fit) continue;
      const gain = best[0]
        ? fit.matched - best[0].matched || fit.sameSequence - best[0].sameSequence
        : 1;
      if (gain > 0) best = [fit];
      else if (gain === 0) best.push(fit);
    }
    best.sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset));
    const nearest = best[0];
    if (!nearest) continue;
    const elsewhere = best.filter((fit) => fit.ahead !== nearest.ahead);
    // One unnumbered call can end a late trip or start a punctual one, so its time proves nothing.
    const provesTime = nearest.matched > 1 || nearest.sameSequence > 0;
    const isOnTime = (fit: Fit) => Math.abs(fit.offset) <= ON_TIME_MS;
    if (elsewhere.length > 0 && !(provesTime && isOnTime(nearest) && !elsewhere.some(isOnTime)))
      continue;
    joined.set(trip.tripId, nearest.trip.tripId);
  }
  return joined;
}

/** Trips the timetable could name: not cancelled, not added, with a route and calls. */
function readLiveTrips(
  bytes: Uint8Array,
  options: PredictionIdentityOptions,
  routeIds: ReadonlySet<string> | undefined,
): LiveTrip[] {
  const trips: LiveTrip[] = [];
  const readUpdate = (update: ProtobufReader): LiveTrip | undefined => {
    let trip: ReturnType<typeof decodeTripDescriptor> | undefined;
    const calls: LiveTripCall[] = [];
    while (update.hasMore()) {
      const tag = update.readTag();
      if (!tag) break;
      if (tag[0] === 1 && tag[1] === 2)
        trip = decodeTripDescriptor(update.readSubReader(), undefined, options.idNamespace);
      else if (tag[0] === 2 && tag[1] === 2) {
        const stop = readLiveStopUpdate(update.readSubReader(), options);
        if (!stop.stopId) continue;
        calls.push({
          stopId: stop.stopId,
          sequence: stop.hasStopSequence ? stop.stopSequence : undefined,
          time: stop.departure?.predictedTime ?? stop.arrival?.predictedTime,
        });
      } else update.skip(tag[1]);
    }
    if (!trip?.tripId || !trip.routeId || trip.canceled || trip.deleted || trip.added)
      return undefined;
    if (calls.length === 0 || (routeIds && !routeIds.has(trip.routeId))) return undefined;
    return { tripId: trip.tripId, routeId: trip.routeId, calls };
  };
  walkFeedMessage(bytes, {
    onEntity(entity) {
      const found: LiveTrip[] = [];
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        if (tag[0] !== 3 || tag[1] !== 2) {
          entity.skip(tag[1]);
          continue;
        }
        const trip = readUpdate(entity.readSubReader());
        if (trip) found.push(trip);
      }
      trips.push(...found);
    },
  });
  return trips;
}

export interface FeedTripIdentities {
  readonly tripRoutes?: ReadonlyMap<string, TripRoute>;
  readonly staticTripIds?: ReadonlyMap<string, string>;
}

/** Looks trips up under their static IDs and answers under the feed's own. */
function lookupByStaticId(
  lookup: TripRouteLookup,
  staticId: (tripId: string) => string,
): TripRouteLookup {
  return (tripIds, options) =>
    lookup([...new Set(tripIds.map(staticId))], options).pipe(
      Effect.map(
        (routes) =>
          new Map(
            tripIds.flatMap((id) => {
              const route = routes.get(staticId(id));
              return route ? [[id, route] as const] : [];
            }),
          ),
      ),
    );
}

/**
 * Whether a feed's vehicles take their direction from the timetable. A declared direction
 * extension is the feed's own word, and a vehicle that borrows its entity's trip states an ID
 * the timetable lacks. Boards join their arrivals to the timetable themselves.
 */
export function takesTimetableDirections(feed: {
  readonly kind?: RealtimeFeedConfig["kind"];
  readonly tripDirectionExtension?: TripDirectionExtension;
  readonly vehicleTripSource?: "entity-trip-update";
}): boolean {
  return (
    feed.kind === "vehicle_positions" && !feed.tripDirectionExtension && !feed.vehicleTripSource
  );
}

/**
 * The timetable's IDs for the trips a feed names, or none if they can't be told. A `tripJoin`
 * feed's own IDs usually match the timetable's until one of the two is republished. After that
 * a cancelled trip, which has no calls to join by, would pass for a scheduled one.
 */
export function timetableTripIds(
  feedIds: readonly string[],
  feed: {
    readonly kind?: RealtimeFeedConfig["kind"];
    readonly tripJoin?: "stops-and-time";
    readonly loneCallJoin?: object;
  },
  staticTripIds: ReadonlyMap<string, string> = new Map(),
): readonly string[] | undefined {
  if (!feed.tripJoin && !feed.loneCallJoin) return feedIds;
  const joined = [...staticTripIds];
  const same = joined.filter(([feedId, staticId]) => feedId === staticId).length;
  if (feed.tripJoin && feedIds.length > 0 && same * 2 <= joined.length) return undefined;
  return [...feedIds, ...staticTripIds.values()];
}

/** The static routes, directions and, for a feed declaring `tripJoin`, trips behind a feed's IDs. */
export function resolveFeedTrips(
  bytes: Uint8Array,
  feed: Pick<SchedulePreparationOptions, "idNamespace" | "stopIdAliases" | "stopIdOverrides"> & {
    readonly kind?: RealtimeFeedConfig["kind"];
    readonly tripDirectionSource?: "static";
    readonly tripDirectionExtension?: TripDirectionExtension;
    readonly vehicleTripSource?: "entity-trip-update";
    readonly routeIdSource?: "trip";
    readonly tripJoin?: "stops-and-time";
    readonly loneCallJoin?: { readonly timeZone: string };
    readonly stripTripIdSuffixPattern?: string;
    readonly duplicateTripIdSuffixPattern?: string;
  },
  context: {
    readonly agencyId: string;
    readonly now: () => number;
    readonly restrictToSeededTrips?: boolean;
    readonly getRoutesForTrips?: TripRouteLookup;
    readonly getScheduledStopTimes?: ScheduledStopLookup;
    readonly getSourceAgencyScope?: SchedulePreparationOptions["getSourceAgencyScope"];
    readonly routeIds?: ReadonlySet<string>;
    readonly routeLineMap?: Readonly<Record<string, string>>;
    readonly getBlockRuns?: BlockRunLookup;
    /** The only stops this read needs, when it needs no others. */
    readonly stopIds?: ReadonlySet<string>;
  },
): Effect.Effect<FeedTripIdentities, unknown> {
  const { stripTripIdSuffixPattern, duplicateTripIdSuffixPattern } = feed;
  if (stripTripIdSuffixPattern)
    return Effect.try(() => {
      const withoutSuffix = idSuffixStripper(stripTripIdSuffixPattern);
      return {
        withoutSuffix,
        staticTripIds: new Map(
          feedTripIds(bytes, feed.idNamespace).map((id) => [id, withoutSuffix(id)] as const),
        ),
      };
    }).pipe(
      Effect.flatMap(({ withoutSuffix, staticTripIds }) =>
        // Vehicles need the direction too: the index files trips without the suffix.
        takesTimetableDirections(feed) && context.getRoutesForTrips
          ? resolveTripRoutes(
              bytes,
              lookupByStaticId(context.getRoutesForTrips, withoutSuffix),
              undefined,
              feed.idNamespace,
              undefined,
              context,
            ).pipe(Effect.map((tripRoutes) => ({ staticTripIds, tripRoutes })))
          : Effect.succeed({ staticTripIds }),
      ),
    );
  if (!feed.tripJoin) {
    const staticId = duplicateTripIdSuffixPattern
      ? idSuffixStripper(duplicateTripIdSuffixPattern)
      : undefined;
    return resolveTripRoutes(
      bytes,
      staticId && context.getRoutesForTrips
        ? lookupByStaticId(context.getRoutesForTrips, staticId)
        : context.getRoutesForTrips,
      context.restrictToSeededTrips ? "static" : feed.tripDirectionSource,
      feed.idNamespace,
      feed.routeIdSource,
      takesTimetableDirections(feed) ? context : undefined,
    ).pipe(
      Effect.flatMap((tripRoutes): Effect.Effect<FeedTripIdentities, unknown> => {
        const { getBlockRuns, agencyId, stopIds } = context;
        if (!feed.loneCallJoin || !getBlockRuns) return Effect.succeed({ tripRoutes });
        return joinLoneCalls(
          bytes,
          feed.loneCallJoin.timeZone,
          tripRoutes,
          getBlockRuns,
          stopIds,
        ).pipe(
          // The call stays listed under the finished trip rather than failing the board.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logger.warn(`${agencyId} vehicle blocks could not be read`, {
                agencyId,
                cause: String(cause),
              });
              return { tripRoutes };
            }),
          ),
        );
      }),
      Effect.flatMap((identities) =>
        staticId
          ? Effect.try(() => ({
              ...identities,
              staticTripIds: new Map([
                ...feedTripIds(bytes, feed.idNamespace).map((id) => [id, staticId(id)] as const),
                ...(identities.staticTripIds ?? []),
              ]),
            }))
          : Effect.succeed(identities),
      ),
    );
  }
  return Effect.gen(function* () {
    const stopAliases = yield* readStopAliases({ ...feed, ...context });
    const live = yield* Effect.try(() =>
      readLiveTrips(bytes, { idNamespace: feed.idNamespace, stopAliases }, context.routeIds),
    );
    if (live.length === 0) return { staticTripIds: new Map<string, string>() };
    const tripsBetween = context.getScheduledStopTimes?.tripsBetween;
    if (!tripsBetween) throw new Error("Static schedule resolver unavailable");
    const times = live.flatMap(({ calls }) => calls.flatMap(({ time }) => time ?? []));
    const scheduled = yield* tripsBetween(
      [...new Set(live.map(({ routeId }) => routeId))],
      Math.min(context.now(), ...times) - MAX_LATE_MS,
      Math.max(context.now(), ...times) + MAX_EARLY_MS,
    );
    const staticTripIds = matchScheduledTrips(live, scheduled);
    const routes = context.getRoutesForTrips
      ? yield* context.getRoutesForTrips([...new Set(staticTripIds.values())])
      : new Map<string, TripRoute>();
    return {
      staticTripIds,
      tripRoutes: new Map(
        [...staticTripIds].flatMap(([tripId, staticTripId]) => {
          const route = routes.get(staticTripId);
          return route ? [[tripId, route] as const] : [];
        }),
      ),
    };
  }).pipe(
    // Departures stay listed without a destination rather than failing with the timetable.
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn(`${context.agencyId} live trips could not be joined to the timetable`, {
          agencyId: context.agencyId,
          cause: String(cause),
        });
        return { staticTripIds: new Map<string, string>() };
      }),
    ),
  );
}
