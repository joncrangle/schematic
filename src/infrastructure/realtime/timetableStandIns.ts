import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";

/** A live estimate and a call of its stop and route this close are one bus. */
const SAME_BUS_MS = 10 * 60_000;
/** A call this long after a bus's estimate, at most, can stand for that bus. */
const STAND_IN_MS = 30 * 60_000;
const NEXT_CALLS = 3;

/** A timetable call listed as a departure: never live, and dashed on the board. */
export function timetabledCallRow({ tripId, routeId, stopId, stopSequence, time }: ScheduledCall) {
  return {
    tripId,
    routeId,
    stopId,
    stopSequence,
    // The feeds that fall back to the timetable publish no direction either.
    directionId: 0,
    directionInferred: true,
    predictedTime: time,
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: false,
    isTimetabled: true,
  } satisfies ArrivalPrediction;
}

const placeOf = ({ routeId, stopId }: { readonly routeId: string; readonly stopId?: string }) =>
  JSON.stringify([routeId, stopId]);

/**
 * The departures of a source whose far estimates can't be trusted. Where it has one, the stop and
 * route list the timetable's next calls beside the live rows, leaving out each call a live row
 * already stands for. A bus with no live row there and no call to stand for it keeps its estimate,
 * marked as a timetable time.
 */
export function withTimetableStandIns(
  live: readonly ArrivalPrediction[],
  far: readonly ArrivalPrediction[],
  calls: readonly ScheduledCall[],
  now: number,
): ArrivalPrediction[] {
  const listed = [...live];
  const places = new Map<string, ArrivalPrediction[]>();
  for (const row of far) places.set(placeOf(row), [...(places.get(placeOf(row)) ?? []), row]);
  for (const [place, estimates] of places) {
    // A feed can publish one call under two calendars, and a live row stands for only one copy.
    const byMinute = new Map(
      calls
        .filter((call) => call.boardable && placeOf(call) === place)
        .map((call) => [Math.floor(call.time / 60_000), call]),
    );
    const free = new Set([...byMinute.values()].sort((a, b) => a.time - b.time));
    const tracked = new Set<string | undefined>();
    for (const row of live.filter((other) => placeOf(other) === place)) {
      tracked.add(row.vehicleId);
      const gap = (call: ScheduledCall) => Math.abs(call.time - row.predictedTime);
      const [nearest] = [...free].sort((a, b) => gap(a) - gap(b));
      if (nearest && gap(nearest) <= SAME_BUS_MS) free.delete(nearest);
    }
    const next = [...free]
      .filter((call) => call.time > now && call.time <= now + TIMETABLE_HORIZON_MS)
      .slice(0, NEXT_CALLS);
    const { headsign, runsWholeLine, endsWithRoute } = estimates[0]!;
    for (const call of next)
      listed.push({
        ...timetabledCallRow(call),
        ...(headsign ? { headsign } : {}),
        ...(endsWithRoute ? { endsWithRoute } : {}),
        // A source that signs by route names no static trip, so these rows mustn't either, or the
        // card splits them from its live rows under the trip's own sign.
        ...(runsWholeLine
          ? { runsWholeLine, tripId: `timetable:${call.tripId}`, staticTripId: null }
          : {}),
      });
    const unclaimed = [...next];
    for (const estimate of [...estimates].sort((a, b) => a.predictedTime - b.predictedTime)) {
      if (tracked.has(estimate.vehicleId)) continue;
      tracked.add(estimate.vehicleId);
      const index = unclaimed.findIndex(
        (call) => call.time <= estimate.predictedTime + STAND_IN_MS,
      );
      if (index < 0) listed.push({ ...estimate, isRealtime: false, isTimetabled: true });
      else unclaimed.splice(index, 1);
    }
  }
  return listed;
}

/** Swaps estimates past a feed's `liveWithinMinutes` for the timetable's times. */
export async function listedDepartures(
  { liveWithinMinutes }: { readonly liveWithinMinutes?: number },
  lookup: ScheduledStopLookup["callsAt"],
  arrivals: readonly ArrivalPrediction[],
  now: number,
) {
  if (liveWithinMinutes === undefined) return { arrivals, partial: false };
  const limit = now + liveWithinMinutes * 60_000;
  const live = arrivals.filter((row) => row.predictedTime <= limit);
  const far = arrivals.filter((row) => row.predictedTime > limit);
  if (far.length === 0) return { arrivals, partial: false };
  let partial = lookup === undefined;
  const calls = lookup
    ? await Effect.runPromise(
        lookup([...new Set(far.map((row) => row.routeId))], new Set(far.map((row) => row.stopId!))),
      ).catch(() => {
        partial = true;
        return [];
      })
    : [];
  // With no calls, each far bus keeps its own estimate, dashed.
  return { arrivals: withTimetableStandIns(live, far, calls, now), partial };
}
