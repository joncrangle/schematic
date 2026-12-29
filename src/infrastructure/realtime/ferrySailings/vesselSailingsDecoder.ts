import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { LiveVehiclePosition, SailingState } from "~/domain/surface/types";
import { parseWallClock } from "../wallClock";

export type FerryVesselSailingsFeed = Extract<
  RealtimeFeedConfig,
  { kind: "ferry_vessel_sailings" }
>;

const Maybe = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));
const VesselSchema = Schema.Struct({
  VesselID: Schema.Number,
  InService: Schema.Boolean,
  AtDock: Schema.Boolean,
  DepartingTerminalID: Maybe(Schema.Number),
  ArrivingTerminalID: Maybe(Schema.Number),
  ScheduledDeparture: Maybe(Schema.String),
  LeftDock: Maybe(Schema.String),
  Eta: Maybe(Schema.String),
  Latitude: Schema.Number,
  Longitude: Schema.Number,
  Speed: Maybe(Schema.Number),
  Heading: Maybe(Schema.Number),
  OpRouteAbbrev: Maybe(Schema.Array(Schema.String)),
  TimeStamp: Schema.String,
});
const SailingSchema = Schema.Struct({ DepartingTime: Schema.String, VesselID: Schema.Number });
const TimetableSchema = Schema.Struct({
  TerminalCombos: Schema.Array(
    Schema.Struct({
      DepartingTerminalID: Schema.Number,
      ArrivingTerminalID: Schema.Number,
      Times: Schema.Array(SailingSchema),
    }),
  ),
});
const AdjustmentSchema = Schema.Struct({
  JourneyID: Schema.Number,
  TerminalID: Schema.Number,
  TimeToAdj: Schema.String,
  AdjDateFrom: Schema.String,
  AdjDateThru: Schema.String,
  /** 1 adds a call and 2 cancels one. */
  AdjType: Schema.Number,
  /** 1 is a departure and 2 an arrival. */
  DepArrIndicator: Maybe(Schema.Number),
});

export interface Vessel {
  readonly id: number;
  readonly inService: boolean;
  readonly atDock: boolean;
  readonly from?: string;
  readonly to?: string;
  readonly scheduledDeparture?: number;
  readonly leftDock?: number;
  readonly eta?: number;
  readonly latitude: number;
  readonly longitude: number;
  readonly speed?: number;
  readonly heading?: number;
  readonly routes: readonly string[];
  readonly timestamp: number;
}
export interface TimetabledSailing {
  readonly from: string;
  readonly to: string;
  readonly time: number;
  readonly vesselId?: number;
}
/** A cancelled departure; the publisher does not always say where it was going. */
export interface CancelledSailing {
  readonly from: string;
  readonly to?: string;
  readonly time: number;
}
export interface ResolvedSailing {
  readonly from: string;
  readonly to?: string;
  readonly time: number;
  /** Absent while only the timetable speaks for this sailing. */
  readonly state?: SailingState;
  /** The boat's live arrival estimate, before which this sailing can't leave. */
  readonly notBefore?: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Sailings before this hour belong to the service day before. */
export const SERVICE_DAY_START_HOUR = 3;
/** Beyond this a boat's report says nothing about where it is now. */
const MAX_REPORT_AGE_MS = 10 * MINUTE;
/** A delayed sailing stays listed this long, but never a forgotten one. */
const MAX_OVERDUE_MS = 3 * HOUR;
/** How long a sailing past its time stays listed when no boat accounts for it. */
const MAX_UNCONFIRMED_MS = 30 * MINUTE;
/** Cancellations show as clock times without a date, so none is listed from further ahead. */
const MAX_CANCELLED_AHEAD_MS = 18 * HOUR;

const WCF_DATE = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/;
/** Reads `/Date(ms±hhmm)/`; `local` shifts it onto the publisher's own wall clock. */
function wcfDate(value: string): { readonly epoch: number; readonly local: number } {
  const match = WCF_DATE.exec(value);
  if (!match) throw new Error("Invalid ferry timestamp");
  const epoch = Number(match[1]);
  const zone = match[2] ?? "+0000";
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3));
  return { epoch, local: epoch + (zone.startsWith("-") ? -minutes : minutes) * MINUTE };
}
const instant = (value: string | null | undefined) => (value ? wcfDate(value).epoch : undefined);
const code = (value: number | null | undefined) =>
  value === null || value === undefined ? undefined : String(value);

/** Decodes a list row by row, so one malformed row can't hide the others. */
function rows<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  body: unknown,
): S["Type"][] {
  if (!Array.isArray(body)) throw new Error("Unrecognized ferry document");
  const decode = Schema.decodeUnknownSync(schema);
  const decoded = body.flatMap((row: unknown) => {
    try {
      return [decode(row)];
    } catch {
      return [];
    }
  });
  if (body.length > 0 && decoded.length === 0) throw new Error("Unrecognized ferry document");
  return decoded;
}

export function decodeVessels(body: unknown): readonly Vessel[] {
  return rows(VesselSchema, body).map((row) => ({
    id: row.VesselID,
    inService: row.InService,
    atDock: row.AtDock,
    from: code(row.DepartingTerminalID),
    to: code(row.ArrivingTerminalID),
    scheduledDeparture: instant(row.ScheduledDeparture),
    leftDock: instant(row.LeftDock),
    eta: instant(row.Eta),
    latitude: row.Latitude,
    longitude: row.Longitude,
    speed: row.Speed ?? undefined,
    heading: row.Heading ?? undefined,
    routes: row.OpRouteAbbrev ?? [],
    timestamp: wcfDate(row.TimeStamp).epoch,
  }));
}

export function decodeTimetable(body: unknown): readonly TimetabledSailing[] {
  return Schema.decodeUnknownSync(TimetableSchema)(body).TerminalCombos.flatMap((pair) =>
    pair.Times.map((sailing) => ({
      from: String(pair.DepartingTerminalID),
      to: String(pair.ArrivingTerminalID),
      time: wcfDate(sailing.DepartingTime).epoch,
      vesselId: sailing.VesselID,
    })),
  );
}

/**
 * Lists the departures the operator cancelled on one service day (`YYYY-MM-DD`). The
 * timetable drops them without a word, so this list is the only thing that names them.
 */
export function decodeCancellations(
  body: unknown,
  serviceDate: string,
  timeZone: string,
  routeTerminals: readonly string[],
): readonly CancelledSailing[] {
  const day = Date.parse(`${serviceDate}T00:00:00Z`);
  const calls = rows(AdjustmentSchema, body)
    .filter(
      (row) =>
        row.AdjType === 2 &&
        wcfDate(row.AdjDateFrom).local <= day &&
        wcfDate(row.AdjDateThru).local >= day,
    )
    .map((row) => {
      // The clock time rides on a placeholder date in 1899.
      const clock = ((wcfDate(row.TimeToAdj).local % DAY) + DAY) % DAY;
      const wall = day + clock + (clock < SERVICE_DAY_START_HOUR * HOUR ? DAY : 0);
      return {
        journey: row.JourneyID,
        from: String(row.TerminalID),
        isDeparture: row.DepArrIndicator !== 2,
        wall,
        time: parseWallClock(new Date(wall).toISOString().slice(0, 19).replace("T", " "), timeZone),
      };
    });
  return calls.flatMap((call): CancelledSailing[] => {
    if (!call.isDeparture) return [];
    const { from, time } = call;
    const later = calls.filter(
      (other) => other.journey === call.journey && other.wall > call.wall && other.from !== from,
    );
    const others = routeTerminals.filter((terminal) => terminal !== from);
    const destinations = later.length
      ? [...new Set(later.map((other) => other.from))]
      : others.length === 1
        ? others
        : [undefined];
    return destinations.map((to) => ({ from, to, time }));
  });
}

const isReporting = (vessel: Vessel, now: number) =>
  vessel.inService && Math.abs(now - vessel.timestamp) <= MAX_REPORT_AGE_MS;

/** Decides what is known about one timetabled sailing, or undefined once it has left. */
function resolve(
  sailing: TimetabledSailing,
  vessels: readonly Vessel[],
  now: number,
): ResolvedSailing | undefined {
  const { from, to, time } = sailing;
  const isPast = time < now;
  if (now - time > MAX_OVERDUE_MS) return undefined;
  const loading = vessels.find(
    (vessel) => vessel.from === from && vessel.scheduledDeparture === time,
  );
  if (loading) {
    if (loading.leftDock !== undefined) return undefined;
    if (!isPast) return { from, to, time };
    if (isReporting(loading, now)) return { from, to, time, state: "at-dock" };
  }
  const assigned = vessels.find((vessel) => vessel.id === sailing.vesselId);
  if (!loading && assigned && isReporting(assigned, now) && assigned.scheduledDeparture) {
    // A boat already on a later sailing has made this one.
    if (isPast && assigned.scheduledDeparture > time) return undefined;
    if (assigned.scheduledDeparture < time) {
      const { eta } = assigned;
      if (assigned.leftDock !== undefined && assigned.to === from && eta && eta > time && eta > now)
        return { from, to, time, state: "boat-late", notBefore: eta };
      if (isPast) return { from, to, time, state: "boat-away" };
    }
  }
  if (!isPast) return { from, to, time };
  return now - time <= MAX_UNCONFIRMED_MS ? { from, to, time, state: "unconfirmed" } : undefined;
}

/** Joins the timetable, its cancellations and the live fleet into what a rider can still board. */
export function resolveSailings(
  timetable: readonly TimetabledSailing[],
  cancellations: readonly CancelledSailing[],
  vessels: readonly Vessel[],
  now: number,
): readonly ResolvedSailing[] {
  const byLeg = new Map<string, TimetabledSailing>();
  // Yesterday's timetable and today's can both list an early sailing.
  for (const sailing of timetable)
    byLeg.set(JSON.stringify([sailing.from, sailing.to, sailing.time]), sailing);
  const running = [...byLeg.values()];
  const cancelled = new Map<string, ResolvedSailing>();
  for (const { from, to, time } of cancellations) {
    // A cancelled call can be added back at the same time, on another boat.
    const isReplaced = running.some(
      (other) => other.from === from && other.time === time && (!to || other.to === to),
    );
    if (!isReplaced && now - time <= MAX_UNCONFIRMED_MS && time - now <= MAX_CANCELLED_AHEAD_MS)
      cancelled.set(JSON.stringify([from, to, time]), { from, to, time, state: "cancelled" });
  }
  return [
    ...running.flatMap((sailing) => resolve(sailing, vessels, now) ?? []),
    ...cancelled.values(),
  ].sort((a, b) => a.time - b.time);
}

const METERS_PER_SECOND_PER_KNOT = 0.514444;

/** Every boat in service, placed on the crossing it is making or about to make. */
export function vesselPositions(
  vessels: readonly Vessel[],
  feed: Pick<FerryVesselSailingsFeed, "terminals" | "legs" | "routes">,
  now: number,
): readonly LiveVehiclePosition[] {
  return vessels.flatMap((vessel) => {
    if (!isReporting(vessel, now)) return [];
    const { from, to } = vessel;
    // A docked boat may not name its next terminal, so its route's other end stands in.
    const other = feed.routes
      .filter(({ vesselRoutes }) => vesselRoutes.some((name) => vessel.routes.includes(name)))
      .flatMap(({ terminals }) => (from && terminals.includes(from) ? terminals : []))
      .find((terminal) => terminal !== from);
    const leg = feed.legs[`${from}>${to ?? other}`];
    return [
      {
        vehicleId: String(vessel.id),
        routeId: leg?.routeId ?? "",
        directionId: leg?.directionId ?? 0,
        latitude: vessel.latitude,
        longitude: vessel.longitude,
        ...(vessel.atDock || vessel.heading === undefined ? {} : { bearing: vessel.heading }),
        ...(vessel.speed === undefined ? {} : { speed: vessel.speed * METERS_PER_SECOND_PER_KNOT }),
        ...(vessel.atDock && from && feed.terminals[from]
          ? { stopId: feed.terminals[from], currentStatus: "STOPPED_AT" as const }
          : {}),
        timestamp: vessel.timestamp,
      },
    ];
  });
}
