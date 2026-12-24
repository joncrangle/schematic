import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ProtobufReader } from "./ProtobufReader";
import { walkFeedMessage } from "./feedMessageWalk";
import { decodeTripDescriptor } from "./gtfsTripDescriptor";
import { readLiveStopUpdate, type PredictionIdentityOptions } from "./scheduledPredictions";

interface NumberedCall {
  readonly stopId: string;
  /** Absent when the feed doesn't state one, so only a known stop ID can place the call. */
  readonly sequence?: number;
  /** Whether a rider could still catch the call, so leaving it out loses a departure. */
  readonly isAhead: boolean;
}
export interface NumberedTrip {
  readonly tripId: string;
  readonly routeId: string;
  readonly calls: readonly NumberedCall[];
}
export interface StopJoin {
  /** Published stop ID → static stop ID, or blank for one that can't be placed. */
  readonly stopAliases: ReadonlyMap<string, string>;
  /** Static stops where a call that couldn't be placed may be due. */
  readonly unplacedStopIds: ReadonlySet<string>;
}

/**
 * Places a feed's own stop IDs by the sequence each trip's published calls give them. A detoured
 * trip can run on renumbered stops, which shows when it states a sequence the timetable lacks or
 * a stop the timetable has at another one. Such a trip teaches nothing, and an ID that two trips
 * place differently stays unplaced.
 */
export function joinStopsBySequence(
  live: readonly NumberedTrip[],
  timetable: ReadonlyMap<string, ReadonlyMap<number, string>>,
): StopJoin {
  // `null` marks an ID that trips place at different stops.
  const placed = new Map<string, string | null>();
  const place = (stopId: string, published: string) => {
    const known = placed.get(stopId);
    placed.set(stopId, known === undefined || known === published ? published : null);
  };
  const publishedStops = new Map<string, ReadonlySet<string>>();
  for (const { tripId, calls } of live) {
    const stops = timetable.get(tripId);
    if (!stops) continue;
    const ownStops = new Set(stops.values());
    publishedStops.set(tripId, ownStops);
    const agrees = calls.every(({ stopId, sequence }) => {
      if (sequence === undefined) return true;
      const published = stops.get(sequence);
      return published !== undefined && (!ownStops.has(stopId) || published === stopId);
    });
    for (const { stopId, sequence } of calls)
      if (ownStops.has(stopId)) place(stopId, stopId);
      else if (agrees && sequence !== undefined) place(stopId, stops.get(sequence)!);
  }

  const stopAliases = new Map<string, string>();
  for (const [stopId, published] of placed) if (published) stopAliases.set(stopId, published);
  const unplacedStopIds = new Set<string>();
  const unplaced = new Set<string>();
  for (const { tripId, routeId, calls } of live) {
    const missing = calls.filter(({ stopId }) => !stopAliases.has(stopId));
    for (const { stopId } of missing) unplaced.add(stopId);
    if (!missing.some((call) => call.isAhead)) continue;
    const named = new Set(calls.map(({ stopId }) => stopAliases.get(stopId)));
    const ownStops = publishedStops.get(tripId);
    // A trip the timetable lacks may call anywhere the route's other trips do.
    const candidates = ownStops
      ? [ownStops]
      : live.flatMap((trip) =>
          trip.routeId === routeId ? (publishedStops.get(trip.tripId) ?? []) : [],
        );
    for (const stops of candidates)
      for (const stopId of stops) if (!named.has(stopId)) unplacedStopIds.add(stopId);
  }
  // The published ID may also be an unrelated static stop, so an unplaced call names no stop.
  for (const stopId of unplaced) stopAliases.set(stopId, "");
  return { stopAliases, unplacedStopIds };
}

function readNumberedTrips(
  bytes: Uint8Array,
  options: PredictionIdentityOptions,
  routeIds: ReadonlySet<string> | undefined,
  now: number,
): NumberedTrip[] {
  const trips: NumberedTrip[] = [];
  const readUpdate = (update: ProtobufReader): NumberedTrip | undefined => {
    let trip: ReturnType<typeof decodeTripDescriptor> | undefined;
    const stops: ProtobufReader[] = [];
    while (update.hasMore()) {
      const tag = update.readTag();
      if (!tag) break;
      if (tag[0] === 1 && tag[1] === 2)
        trip = decodeTripDescriptor(update.readSubReader(), undefined, options.idNamespace);
      else if (tag[0] === 2 && tag[1] === 2) stops.push(update.readSubReader());
      else update.skip(tag[1]);
    }
    if (!trip?.tripId || !trip.routeId || trip.canceled || trip.deleted) return undefined;
    if (routeIds && !routeIds.has(trip.routeId)) return undefined;
    const calls = stops.flatMap((reader): NumberedCall[] => {
      const stop = readLiveStopUpdate(reader, options);
      if (!stop.stopId) return [];
      const time = stop.departure?.predictedTime ?? stop.arrival?.predictedTime ?? 0;
      return [
        {
          stopId: stop.stopId,
          ...(stop.hasStopSequence ? { sequence: stop.stopSequence } : {}),
          isAhead: stop.relationship === "SCHEDULED" && time >= now,
        },
      ];
    });
    return { tripId: trip.tripId, routeId: trip.routeId, calls };
  };
  walkFeedMessage(bytes, {
    onEntity(entity) {
      const found: NumberedTrip[] = [];
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        if (tag[0] !== 3 || tag[1] !== 2) {
          entity.skip(tag[1]);
          continue;
        }
        const trip = readUpdate(entity.readSubReader());
        if (trip?.calls.length) found.push(trip);
      }
      trips.push(...found);
    },
  });
  return trips;
}

/** Reads the feed's trips on these routes and places their stops from the published timetable. */
export function resolveStopJoin(
  bytes: Uint8Array,
  options: PredictionIdentityOptions & {
    readonly routeIds?: ReadonlySet<string>;
    readonly getScheduledStopTimes?: ScheduledStopLookup;
  },
): Effect.Effect<StopJoin, unknown> {
  return Effect.gen(function* () {
    const live = yield* Effect.try(() =>
      readNumberedTrips(bytes, options, options.routeIds, options.readAt ?? Date.now()),
    );
    if (live.length === 0) return { stopAliases: new Map(), unplacedStopIds: new Set() };
    const stopsByTrip = options.getScheduledStopTimes?.stopsByTrip;
    if (!stopsByTrip) return yield* Effect.fail(new Error("Static schedule resolver unavailable"));
    return joinStopsBySequence(live, yield* stopsByTrip(live));
  });
}

export const joinsStops = (feed: RealtimeFeedConfig): boolean =>
  feed.kind === "trip_updates" && feed.stopJoin !== undefined;

/**
 * Adds the timetable's own route IDs to a joined feed's route map. Such a feed may renumber its
 * routes with every timetable, which a map written in the manifest would not follow.
 */
export function withPublishedRouteIds<
  T extends {
    readonly feeds: readonly RealtimeFeedConfig[];
    readonly routeLineMap?: Readonly<Record<string, string>>;
    readonly getScheduledStopTimes?: ScheduledStopLookup;
  },
>(opts: T): T {
  if (!opts.feeds.some(joinsStops)) return opts;
  return {
    ...opts,
    routeLineMap: { ...opts.getScheduledStopTimes?.routeIdAliases?.(), ...opts.routeLineMap },
  };
}
