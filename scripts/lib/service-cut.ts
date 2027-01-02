/**
 * Evidence that a much smaller feed is a real cut and not a partial export: the operator's live
 * trips all fit it, day after day. Anything that can't be read or matched by ID proves nothing.
 */
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import type { AgencyProvider, RealtimeFeedConfig, Schematic } from "~/agencies/types";
import { idSuffixStripper } from "~/infrastructure/gtfs/feedIdentity";
import { readServiceDays } from "~/infrastructure/gtfs/serviceDays";
import { walkFeedMessage } from "~/infrastructure/realtime/feedMessageWalk";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { decodeTripDescriptor } from "~/infrastructure/realtime/gtfsTripDescriptor";
import type { ProtobufReader } from "~/infrastructure/realtime/ProtobufReader";
import {
  canonicalFeedStopId,
  readLiveStopUpdate,
  readStopAliases,
} from "~/infrastructure/realtime/scheduledPredictions";
import { feedLoginFetch } from "./feed-logins";

/** From this UTC hour, when every time zone is in service, a run may count a day as agreeing. */
const AGREE_HOUR = 18;
/** Only the day's last run accepts, so an earlier one can still be contradicted. */
const ACCEPT_HOUR = 22;

const AGREEING_DAYS = 5;
const AGREEING_WEEKDAYS = 3;
const MIN_DAYS = 7;
/** Older days say little about the service now. */
const MAX_AGREED_AGE_DAYS = 21;
/** How much of the stored calendar shows which weekdays a route ran. */
const SERVICE_DAYS = 28;
const MIN_LIVE_TRIPS = 5;
const MIN_MATCHED_SHARE = 0.9;
const MIN_ROUTE_SHARE = 0.5;
const DAY_MS = 86_400_000;
/** A file or vehicle stating a time further off, either way, shows nothing about now. */
const MAX_AGE_MS = 15 * 60_000;

/** A smaller feed held back, and the days (YYYYMMDD, local) live trips agreed with it. */
export interface ServiceCut {
  /** What the feed serves, since publishers re-zip the same timetable daily. */
  readonly digest: string;
  /** The day it was first seen, or live trips last contradicted it. */
  readonly since: string;
  readonly agreed: readonly string[];
}

/** Fixed words, since an error's text could hold a feed's key. */
type Contradiction = "lost-trip" | "lost-route" | "dropped-station" | "unknown-trips";
type NoEvidence =
  | "first-seen"
  | "stored-timetable-differs"
  | "feeds-not-comparable"
  | "feed-unread"
  | "lost-route-without-service"
  | "few-trips"
  | "few-routes"
  | "mode-unseen";
export type CutEvidence =
  | { readonly verdict: "agrees"; readonly reason: "live-trips-fit" }
  | { readonly verdict: "disagrees"; readonly reason: Contradiction }
  | { readonly verdict: "none"; readonly reason: NoEvidence };

export interface LiveTrip {
  /** Absent for a vehicle or update that names no trip. */
  readonly tripId?: string;
  readonly routeId?: string;
  readonly stopIds: readonly string[];
  /** False for a trip that may only repeat the timetable, or whose vehicle was heard at another time. */
  readonly isTracked: boolean;
  /** Cancelled or deleted: it shows the operator still plans the trip, and nothing runs. */
  readonly isWithdrawn: boolean;
}

type TripFeed = Extract<RealtimeFeedConfig, { kind: "trip_updates" | "vehicle_positions" }>;

/** Boards that only add predictions for the buses the same agency's position feed shows. */
const PREDICTION_BOARDS = new Set<string>(["passio_boards", "connexionz_boards", "etaspot_boards"]);

/** The feeds that show every bus by its timetable trip, or none when some bus could go unseen. */
function comparableFeeds(provider: AgencyProvider): readonly TripFeed[] {
  const feeds = provider.realtime?.feeds ?? [];
  const trips = feeds.filter(
    (feed): feed is TripFeed => feed.kind === "trip_updates" || feed.kind === "vehicle_positions",
  );
  const others = feeds.filter((feed) => !trips.includes(feed as TripFeed));
  const isComplete =
    others.every(({ kind }) => PREDICTION_BOARDS.has(kind)) &&
    (!others.length || trips.some(({ kind }) => kind === "vehicle_positions"));
  const hasTimetableIds = trips.every(
    (feed) =>
      !feed.stopIdAliases &&
      (feed.kind === "vehicle_positions" || (!feed.tripJoin && !feed.stopJoin)),
  );
  return isComplete && hasTimetableIds ? trips : [];
}

/** What the agency's live feeds show, or why they can't be compared. All must be read whole. */
export async function readLiveTrips(
  provider: AgencyProvider,
  /** Read per feed, since a run can take longer than a feed stays current. */
  clock: () => number,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<readonly LiveTrip[] | "feeds-not-comparable" | "feed-unread"> {
  const feeds = comparableFeeds(provider);
  if (!feeds.length) return "feeds-not-comparable";
  const { usable } = await Effect.runPromise(
    fetchDecodedFeeds(
      feeds.map((feed) => ({
        url: feed.url,
        auth: feed.auth,
        format: feed.format,
        accept: feed.accept,
        decode: (body: Uint8Array) =>
          Effect.gen(function* () {
            const bytes = yield* gtfsRealtimeBytes(feed, body);
            const stopAliases = yield* readStopAliases(feed);
            return yield* Effect.try(() => decodeLiveTrips(bytes, feed, stopAliases, clock()));
          }),
        mapError: (cause: unknown) => cause,
      })),
      {
        fetch: feedLoginFetch(feeds, fetch),
        getSecret: (name) => process.env[name],
        timeoutMs: 20_000,
        // Some hosts refuse requests sent together.
        concurrency: 1,
      },
    ),
  );
  return usable.length === feeds.length ? usable.flat() : "feed-unread";
}

function decodeLiveTrips(
  bytes: Uint8Array,
  feed: TripFeed,
  stopAliases: ReadonlyMap<string, string>,
  now: number,
): readonly LiveTrip[] {
  const options = { idNamespace: feed.idNamespace, stopAliases };
  const suffixes = [
    feed.stripTripIdSuffixPattern,
    "duplicateTripIdSuffixPattern" in feed ? feed.duplicateTripIdSuffixPattern : undefined,
  ].flatMap((pattern) => (pattern ? [idSuffixStripper(pattern)] : []));
  const staticId = (tripId: string) => suffixes.reduce((id, strip) => strip(id), tripId);
  const repeatsTimetable = feed.kind === "trip_updates" && !!feed.scheduleOnlyPredictions;
  let statedAt = 0;
  const trips: LiveTrip[] = [];

  /** A trip update or a vehicle, which number the same facts differently. */
  const readTrip = (reader: ProtobufReader, isVehicle: boolean) => {
    let trip: ReturnType<typeof decodeTripDescriptor> | undefined;
    let heardAt = now;
    const stopIds: string[] = [];
    while (reader.hasMore()) {
      const tag = reader.readTag();
      if (!tag) break;
      const [field, wire] = tag;
      if (field === 1 && wire === 2)
        trip = decodeTripDescriptor(reader.readSubReader(), undefined, feed.idNamespace);
      else if (isVehicle && field === 5 && wire === 0) heardAt = reader.readVarint() * 1000;
      else if (isVehicle && field === 7 && wire === 2)
        stopIds.push(canonicalFeedStopId(reader.readString(), options));
      else if (!isVehicle && field === 2 && wire === 2) {
        const stop = readLiveStopUpdate(reader.readSubReader(), options);
        if (stop.stopId && stop.relationship !== "SKIPPED") stopIds.push(stop.stopId);
      } else reader.skip(wire);
    }
    trips.push({
      ...(trip?.tripId ? { tripId: staticId(trip.tripId) } : {}),
      routeId: trip?.routeId,
      stopIds,
      isTracked: isVehicle ? Math.abs(now - heardAt) <= MAX_AGE_MS : !repeatsTimetable,
      isWithdrawn: !!trip?.canceled || !!trip?.deleted,
    });
  };

  const { droppedEntities } = walkFeedMessage(bytes, {
    onHeader: (header) => {
      while (header.hasMore()) {
        const tag = header.readTag();
        if (!tag) break;
        if (tag[0] === 3 && tag[1] === 0) statedAt = header.readVarint() * 1000;
        else header.skip(tag[1]);
      }
    },
    onEntity: (entity) => {
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        if ((tag[0] === 3 || tag[0] === 4) && tag[1] === 2)
          readTrip(entity.readSubReader(), tag[0] === 4);
        else entity.skip(tag[1]);
      }
    },
  });
  if (droppedEntities) throw new Error("live feed is cut short or damaged");
  if (Math.abs(now - statedAt) > MAX_AGE_MS) throw new Error("live feed is out of date");
  return trips;
}

type Rows = readonly Readonly<Record<string, unknown>>[];

/** One feed's rows, as D1 and a projection both hold them. */
export interface Timetable {
  readonly route_direction_trips: Rows;
  readonly routes: Rows;
  readonly route_service_days: Rows;
}

const tripsByRoute = ({ route_direction_trips }: Pick<Timetable, "route_direction_trips">) => {
  const routes = new Map<string, Set<string>>();
  for (const row of route_direction_trips) {
    const trips = routes.get(String(row.route_id)) ?? new Set();
    for (const id of JSON.parse(String(row.trip_ids)) as string[]) trips.add(id);
    routes.set(String(row.route_id), trips);
  }
  return routes;
};
const modes = ({ routes }: Timetable) =>
  new Map(routes.map((row) => [String(row.id), String(row.route_type)]));
const serviceDays = ({ route_service_days: [row] }: Timetable) =>
  readServiceDays(row ? String(row.days) : '{"calendars":[],"routes":{}}');

const asDate = (day: string) =>
  new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T00:00:00Z`);
const daysBefore = (day: string, count: number) =>
  new Date(asDate(day).getTime() - count * DAY_MS).toISOString().slice(0, 10).replaceAll("-", "");
const weekday = (day: string) => asDate(day).getUTCDay();

/**
 * The weekdays each route the smaller feed lost ran on, in the last days its stored calendar
 * covers, which has often ended by now. A school or seasonal route may have none.
 */
export function lostRouteWeekdays(
  stored: Timetable,
  published: Timetable,
  today: string,
): ReadonlyMap<string, ReadonlySet<number>> {
  const kept = tripsByRoute(published);
  const days = serviceDays(stored);
  const past = Array.from({ length: 366 }, (_, count) => daysBefore(today, count));
  const last = past.findIndex((day) => [...days.values()].some((runsOn) => runsOn(day) === true));
  const covered = last < 0 ? [] : past.slice(last).slice(0, SERVICE_DAYS);
  return new Map(
    [...tripsByRoute(stored).keys()]
      .filter((id) => !kept.has(id))
      .map((id) => [
        id,
        new Set(covered.filter((day) => days.get(id)?.(day) === true).map(weekday)),
      ]),
  );
}

/** Whether what runs now fits the smaller feed, in which every lost route would be missed. */
export function compareLiveTrips(
  live: readonly LiveTrip[],
  stored: Timetable,
  published: Timetable,
  /** Platforms of the stations the smaller feed no longer serves. */
  droppedStopIds: ReadonlySet<string>,
  today: string,
): CutEvidence {
  const disagrees = (reason: Contradiction) => ({ verdict: "disagrees", reason }) as const;
  const none = (reason: NoEvidence) => ({ verdict: "none", reason }) as const;
  const keptTrips = tripsByRoute(published);
  const routeOf = new Map(
    [...keptTrips].flatMap(([routeId, trips]) => [...trips].map((id) => [id, routeId] as const)),
  );
  const storedTrips = tripsByRoute(stored);
  const storedIds = new Set([...storedTrips.values()].flatMap((trips) => [...trips]));
  const lost = lostRouteWeekdays(stored, published, today);
  if (!storedIds.size) return none("stored-timetable-differs");

  if (live.some(({ tripId }) => tripId && storedIds.has(tripId) && !routeOf.has(tripId)))
    return disagrees("lost-trip");
  if (live.some(({ routeId }) => routeId && lost.has(routeId))) return disagrees("lost-route");
  if (live.some(({ stopIds }) => stopIds.some((id) => droppedStopIds.has(id))))
    return disagrees("dropped-station");

  // A vehicle naming neither trip nor route is parked or between trips.
  const unknown = live.filter(({ tripId, routeId }) =>
    tripId ? !routeOf.has(tripId) : routeId !== undefined,
  );
  const running = live.filter(
    (trip) => trip.tripId && routeOf.has(trip.tripId) && !trip.isWithdrawn,
  );
  const matched = new Set(running.map(({ tripId }) => tripId!));
  const total =
    matched.size +
    new Set(unknown.flatMap(({ tripId }) => tripId ?? [])).size +
    unknown.filter(({ tripId }) => !tripId).length;
  if (
    unknown.some(({ routeId }) => !routeId || !keptTrips.has(routeId)) ||
    (total >= MIN_LIVE_TRIPS && matched.size < total * MIN_MATCHED_SHARE)
  )
    return disagrees("unknown-trips");

  if ([...lost.values()].some((weekdays) => !weekdays.size))
    return none("lost-route-without-service");
  const tracked = new Set(running.flatMap((trip) => (trip.isTracked ? [trip.tripId!] : [])));
  if (tracked.size < MIN_LIVE_TRIPS) return none("few-trips");
  const liveRoutes = new Set([...tracked].map((id) => routeOf.get(id)!));
  const runsOn = serviceDays(published);
  const expected = [...keptTrips.keys()].filter((id) => runsOn.get(id)?.(today) === true);
  const seen = expected.filter((id) => liveRoutes.has(id));
  if (!expected.length || seen.length < expected.length * MIN_ROUTE_SHARE)
    return none("few-routes");
  const [storedModes, keptModes] = [modes(stored), modes(published)];
  const liveModes = new Set([...liveRoutes].map((id) => keptModes.get(id)));
  return [...lost.keys()].every((id) => liveModes.has(storedModes.get(id)))
    ? { verdict: "agrees", reason: "live-trips-fit" }
    : none("mode-unseen");
}

const servedStations = (schematic: Schematic) =>
  (schematic.stationIndex ?? []).filter((station) => station.platformIds.length > 0);
const stationId = (station: ReturnType<typeof servedStations>[number]) =>
  station.schematicId ?? station.id;

/** Platforms on the map now that no station of the smaller network has. */
export function droppedStops(before: Schematic, after: Schematic): ReadonlySet<string> {
  const kept = new Set(servedStations(after).map(stationId));
  const platforms = new Set(servedStations(after).flatMap((station) => station.platformIds));
  return new Set(
    servedStations(before)
      .filter((station) => !kept.has(stationId(station)))
      .flatMap((station) => [...station.platformIds, ...(station.departureStopIds ?? [])])
      .filter((id) => !platforms.has(id)),
  );
}

/** Names what a feed serves. Trips count by route, since some publishers renumber them daily. */
export function servedDigest(schematic: Schematic, timetable: Timetable): string {
  const trips = [...tripsByRoute(timetable)].map(([id, { size }]) => [id, size] as const);
  const served = [
    servedStations(schematic).map(stationId).sort(),
    trips.sort(([a], [b]) => (a < b ? -1 : 1)),
  ];
  return createHash("sha256").update(JSON.stringify(served)).digest("hex");
}

/** The record after one run; another network or a contradiction starts it again. */
export function followCut(
  previous: ServiceCut | undefined,
  digest: string,
  { verdict }: CutEvidence,
  today: string,
  now: number,
): ServiceCut {
  if (previous?.digest !== digest || verdict === "disagrees")
    return { digest, since: today, agreed: [] };
  // The day a count began never counts, so a later run can't outvote that day's contradiction.
  if (verdict !== "agrees" || new Date(now).getUTCHours() < AGREE_HOUR || today <= previous.since)
    return previous;
  const oldest = daysBefore(today, MAX_AGREED_AGE_DAYS);
  const earlier = previous.agreed.filter((day) => day !== today && day > oldest);
  return { ...previous, agreed: [...earlier, today] };
}

/** Live trips agreed on enough days, now among them, and each lost route was due on one. */
export function isLastingCut(
  { since, agreed }: ServiceCut,
  { verdict }: CutEvidence,
  lost: ReturnType<typeof lostRouteWeekdays>,
  today: string,
  now: number,
): boolean {
  const weekdays = agreed.map(weekday);
  return (
    verdict === "agrees" &&
    new Date(now).getUTCHours() >= ACCEPT_HOUR &&
    agreed.length >= AGREEING_DAYS &&
    weekdays.filter((day) => day !== 0 && day !== 6).length >= AGREEING_WEEKDAYS &&
    since <= daysBefore(today, MIN_DAYS) &&
    [...lost.values()].every((days) => weekdays.some((day) => days.has(day)))
  );
}
