import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RouteRunsOn } from "~/domain/surface/scheduledStopTimes";
import type { GtfsRouteScope } from "../routeScope";
import { VersionedAssetReferenceSchema } from "../../staticAssets/versionedAssetReference";
export const MAX_SCHEDULE_ASSET_BYTES = 384 * 1024;
/** Most packs one lookup reads cold; each read spends one of a Free invocation's 50 subrequests. */
export const MAX_NEW_PACK_READS = 24;
/** Most assets a cold refresh reads in all, as feeds and caching measured 8 to 12 of the 50 more. */
export const MAX_REFRESH_ASSET_READS = 32;
const Id = Schema.String.check(Schema.isMinLength(1));
const Seconds = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(604800),
);
const DateId = Schema.String.check(Schema.isPattern(/^\d{8}$/));
export const CalendarSchema = Schema.Struct({
  start: Schema.optional(DateId),
  end: Schema.optional(DateId),
  days: Schema.String.check(Schema.isPattern(/^[01]{7}$/)),
  exceptions: Schema.Record(DateId, Schema.Literals([1, 2])),
});
/** One trip's timetable as compiled from a feed, before it is packed for publication. */
export interface ScheduleVariant {
  readonly service: string;
  /** sequence, stop id, arrival seconds, departure seconds, pickup permitted */
  readonly calls: readonly (readonly [number, string, number | null, number | null, boolean])[];
  /** from, to, headway seconds, exact times */
  readonly frequencies: readonly (readonly [number, number, number, boolean])[];
}
/** What compiling one route yields: its trips and the calendars they run on. */
export interface CompiledRoute {
  readonly services: Record<string, ServiceCalendar>;
  readonly trips: Record<string, ScheduleVariant[]>;
}
const Delta = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(-604800),
  Schema.isLessThanOrEqualTo(604800),
);
const Index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** Several routes in one asset, with stop lists and timings shared so repeated trips cost little. */
export const SchedulePackSchema = Schema.Struct({
  version: Schema.Literal(2),
  agencyId: Id,
  calendars: Schema.Array(CalendarSchema),
  // sequence, stop id, pickup permitted (1) or not (0)
  stops: Schema.Array(Schema.Array(Schema.Tuple([Schema.Int, Id, Schema.Literals([0, 1])]))),
  timings: Schema.Array(
    Schema.Struct({
      /** Index of the stop list these times belong to. */
      stops: Index,
      /** Arrival then departure per call, each in seconds after the last time before it, null if unpublished. */
      times: Schema.Array(Schema.NullOr(Delta)),
      /** from, to, headway seconds, exact times */
      frequencies: Schema.Array(Schema.Tuple([Seconds, Seconds, Seconds, Schema.Boolean])),
    }),
  ),
  routes: Schema.Array(
    Schema.Struct({
      route: Id,
      /** The route's trips split by `scheduleBucket(trip, count)`, and the one held here. */
      count: Index,
      bucket: Index,
      /** Trip id to each variant's calendar index, base seconds and timing index. */
      trips: Schema.Record(Id, Schema.Array(Schema.Tuple([Index, Seconds, Index]))),
    }),
  ),
});
export const ScheduleCatalogSchema = Schema.Struct({
  version: Schema.Literal(2),
  agencies: Schema.Record(
    Id,
    Schema.Struct({
      sourceHash: Id,
      /** First and last date any published calendar runs; outside them nothing can be matched. */
      serviceDates: Schema.Struct({ from: DateId, to: DateId }),
      /** Packs in publication order; a refresh reads at most this many assets. */
      packs: Schema.Array(VersionedAssetReferenceSchema),
      /** Each raw route's pack index per trip bucket; the count of buckets is a power of two. */
      routes: Schema.Record(Id, Schema.Array(Index)),
      /** Topology route ids a trip feed may name, each with its raw ids in `routes`. */
      routeAliases: Schema.optional(Schema.Record(Id, Schema.Array(Id))),
    }),
  ),
});
/** The feeds whose station boards also list calls straight from the published static schedules. */
export function listsTimetableCalls(feed: RealtimeFeedConfig): boolean {
  return (
    ("timetableDuringOutage" in feed && feed.timetableDuringOutage === true) ||
    ("untrackedTrips" in feed &&
      (feed.untrackedTrips === "timetable-unnamed" ||
        // Swiftly's own setting keeps rows the vendor sends, so it reads no timetable.
        (feed.untrackedTrips === "timetable" && feed.kind !== "swiftly")))
  );
}
/** The feeds whose predictions are read against published static schedules. */
export function readsStaticSchedules(feed: RealtimeFeedConfig): boolean {
  return (
    listsTimetableCalls(feed) ||
    feed.kind === "connexionz" ||
    feed.kind === "buswhere" ||
    feed.kind === "infoweb" ||
    feed.kind === "coachtracker_boards" ||
    feed.kind === "arrival_pages" ||
    feed.kind === "route_stop_etas" ||
    feed.kind === "rt_predictions" ||
    feed.kind === "webwatch" ||
    feed.kind === "etaspot" ||
    feed.kind === "etaspot_boards" ||
    feed.kind === "connexionz_boards" ||
    ((feed.kind === "downtowner" ||
      feed.kind === "peak_transit" ||
      feed.kind === "transloc" ||
      feed.kind === "swiftly") &&
      feed.liveWithinMinutes !== undefined) ||
    (feed.kind === "passio_boards" && feed.maxEarlyMinutes !== undefined) ||
    (feed.kind === "trip_updates" &&
      (feed.predictionTimeSource === "static-with-delay" ||
        feed.scheduleOnlyPredictions === "drop" ||
        feed.skippedOriginIsPlaceholder === true ||
        feed.untrackedTrips !== undefined ||
        feed.timetableRouteIds !== undefined ||
        feed.tripJoin !== undefined ||
        feed.stopJoin !== undefined))
  );
}
/** What to publish schedules for: only the named routes, when the feeds never list another's calls. */
export function scheduleScope<Scope extends object>(
  scope: Scope,
  feeds: readonly RealtimeFeedConfig[],
): Scope & Pick<GtfsRouteScope, "topologyRouteIds"> {
  const named = new Set<string>();
  for (const feed of feeds.filter(readsStaticSchedules)) {
    if (
      !("untrackedTripRouteIds" in feed) ||
      !feed.untrackedTripRouteIds ||
      readsStaticSchedules({ ...feed, untrackedTrips: undefined })
    )
      return scope;
    for (const id of feed.untrackedTripRouteIds) named.add(id);
  }
  return named.size === 0 ? scope : { ...scope, topologyRouteIds: [...named] };
}
export type SchedulePackData = Schema.Schema.Type<typeof SchedulePackSchema>;
export type ScheduleCatalog = Schema.Schema.Type<typeof ScheduleCatalogSchema>;
export type ServiceCalendar = Schema.Schema.Type<typeof CalendarSchema>;
export function scheduleBucket(tripId: string, count: number): number {
  let hash = 2166136261;
  for (let i = 0; i < tripId.length; i++) hash = Math.imul(hash ^ tripId.charCodeAt(i), 16777619);
  return (hash >>> 0) % count;
}
export function scheduleAssetPath(agencyId: string, hash: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agencyId) || !/^[a-f0-9]{64}$/.test(hash))
    throw new Error("Invalid schedule asset identity");
  return `/generated/gtfs-schedules/${agencyId}/${hash}.json`;
}
export function serviceDate(id: string): Date | undefined {
  if (!/^\d{8}$/.test(id)) return undefined;
  const date = new Date(`${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && dateId(date) === id ? date : undefined;
}
export function dateId(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}
const weekdays = new Map<string, number | undefined>();
/** One panel asks about the same few dates for thousands of trips. */
function serviceWeekday(id: string): number | undefined {
  if (!weekdays.has(id)) {
    if (weekdays.size >= 1_000) weekdays.clear();
    weekdays.set(id, serviceDate(id)?.getUTCDay());
  }
  return weekdays.get(id);
}
export function serviceRunsOn(calendar: ServiceCalendar, id: string): boolean {
  const weekday = serviceWeekday(id);
  if (weekday === undefined) return false;
  const exception = calendar.exceptions[id];
  if (exception) return exception === 1;
  return (
    !!calendar.start &&
    !!calendar.end &&
    id >= calendar.start &&
    id <= calendar.end &&
    calendar.days[(weekday + 6) % 7] === "1"
  );
}
export function publishedServiceDates(
  calendars: Iterable<ServiceCalendar>,
): { readonly from: string; readonly to: string } | undefined {
  const dates: string[] = [];
  for (const { start, end, days, exceptions } of calendars) {
    if (start && end && days.includes("1")) dates.push(start, end);
    for (const [date, type] of Object.entries(exceptions)) if (type === 1) dates.push(date);
  }
  dates.sort();
  return dates.length ? { from: dates[0], to: dates[dates.length - 1] } : undefined;
}
/** The days any of these calendars runs, unknown outside the dates they cover. */
export function runsOnCalendars(calendars: readonly ServiceCalendar[]): RouteRunsOn {
  const dates = publishedServiceDates(calendars);
  return (date) => {
    const id = date.replaceAll("-", "");
    if (!dates || id < dates.from || id > dates.to) return undefined;
    return calendars.some((calendar) => serviceRunsOn(calendar, id));
  };
}
/** The dates of the every-day calendar we write for a vendor that publishes none. */
export const INVENTED_CALENDAR_DATES = ["20000101", "20991231"] as const;
export function gtfsSeconds(value: string): number | undefined {
  if (!/^\d{1,3}:[0-5]\d:[0-5]\d$/.test(value)) return undefined;
  const [h, m, s] = value.split(":").map(Number);
  const seconds = h * 3600 + m * 60 + s;
  return seconds <= 604800 ? seconds : undefined;
}
