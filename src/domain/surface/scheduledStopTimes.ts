import type * as Effect from "effect/Effect";

export interface ScheduledStopRequest {
  readonly tripId: string;
  readonly routeId: string;
  readonly stopSequence: number;
  readonly stopId?: string;
  readonly startDate?: string;
  readonly startTime?: string;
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
export interface ScheduledStopLookup {
  (
    requests: readonly ScheduledStopRequest[],
  ): Effect.Effect<ReadonlyMap<string, ScheduledStopTime>, unknown>;
  /** Calls near now that the routes' active trips make at the given stops. */
  readonly callsAt?: (
    routeIds: readonly string[],
    stopIds: ReadonlySet<string>,
  ) => Effect.Effect<readonly ScheduledCall[], unknown>;
  /**
   * False once no published calendar reaches a call's service date. Without a start date, the
   * matched scheduled time places an after-midnight call on its trip's service day.
   */
  readonly coversServiceDate?: (
    time: number,
    startDate?: string,
    scheduledTime?: number,
  ) => boolean;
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
