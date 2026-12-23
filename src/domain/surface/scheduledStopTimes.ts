import type * as Effect from "effect/Effect";

export interface ScheduledStopRequest {
  readonly tripId: string;
  readonly routeId: string;
  readonly stopSequence: number;
  readonly stopId?: string;
  readonly startDate?: string;
  readonly startTime?: string;
  /** Falls back to the weekly pattern when no running calendar holds the call. */
  readonly ignoreCalendarRemovals?: true;
}
export interface ScheduledStopTime {
  readonly stopId: string;
  readonly arrivalTime?: number;
  readonly departureTime?: number;
  /** First published time of the trip on this call's service day. */
  readonly tripStartTime?: number;
}
/** One published call, for feeds that predict by stop and route without naming a trip. */
export interface ScheduledCall {
  readonly tripId: string;
  readonly routeId: string;
  readonly stopId: string;
  readonly stopSequence: number;
  readonly time: number;
  readonly first: boolean;
  /** False for a trip's last call and for drop-off-only calls. */
  readonly boardable: boolean;
}
/** One published trip on one service day, for feeds whose trip IDs the static feed lacks. */
export interface ScheduledTrip {
  readonly tripId: string;
  readonly routeId: string;
  /** Epoch ms that the calls' seconds count from. */
  readonly startsAt: number;
  /** `YYYYMMDD`. */
  readonly serviceDate: string;
  /** The calendar removed the trip that day, so only its weekly pattern holds it. */
  readonly isRemoved?: true;
  /** GTFS seconds into the service day at `startsAt`. */
  readonly baseSeconds: number;
  /** Shared between trips that keep the same times, so identity marks an equal pattern. */
  readonly calls: readonly {
    readonly sequence: number;
    readonly stopId: string;
    readonly arrival: number | null;
    readonly departure: number | null;
  }[];
}
/** Whether a route runs on a YYYY-MM-DD service day; undefined where its timetable doesn't say. */
export type RouteRunsOn = (date: string) => boolean | undefined;

export interface ScheduledStopLookup {
  (
    requests: readonly ScheduledStopRequest[],
  ): Effect.Effect<ReadonlyMap<string, ScheduledStopTime>, unknown>;
  /** Calls near now that the routes' active trips make at the given stops. */
  readonly callsAt?: (
    routeIds: readonly string[],
    stopIds: ReadonlySet<string>,
  ) => Effect.Effect<readonly ScheduledCall[], unknown>;
  /** The routes' trips running at some point between the two instants. */
  readonly tripsBetween?: (
    routeIds: readonly string[],
    from: number,
    to: number,
    /** Also lists trips the calendar removed that day, marked `isRemoved`. */
    ignoreCalendarRemovals?: true,
  ) => Effect.Effect<readonly ScheduledTrip[], unknown>;
  /** Raw feed route ID → the agency's own, for each route the timetable publishes under both. */
  readonly routeIdAliases?: () => Readonly<Record<string, string>>;
  /**
   * Each trip's stop at every sequence its published variants agree on, whatever day it runs.
   * Trips the timetable lacks are left out.
   */
  readonly stopsByTrip?: (
    trips: readonly { readonly tripId: string; readonly routeId: string }[],
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyMap<number, string>>, unknown>;
  /**
   * False once no published calendar reaches a call's service date. Without a start date, the
   * matched scheduled time places an after-midnight call on its trip's service day.
   */
  readonly coversServiceDate?: (
    time: number,
    startDate?: string,
    scheduledTime?: number,
  ) => boolean;
  /** The days each published route runs, by every ID the timetable gives it. */
  readonly routeDays?: () => Effect.Effect<ReadonlyMap<string, RouteRunsOn>, unknown>;
}
export function scheduledStopKey(request: ScheduledStopRequest): string {
  return JSON.stringify([
    request.tripId,
    request.routeId,
    request.stopSequence,
    request.stopId ?? "",
    request.startDate ?? "",
    request.startTime ?? "",
  ]);
}
