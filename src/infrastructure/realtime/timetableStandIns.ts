import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { LATE_MS } from "./untrackedTrips";

/** A live estimate and a call of its stop and route this close are one bus. */
export const SAME_BUS_MS = 10 * 60_000;
/** A row later than this after the call it names is more likely signed for another lap than late. */
const OTHER_LAP_MS = 20 * 60_000;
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
      // A source that names no vehicle leaves each estimate to be a bus of its own.
      if (estimate.vehicleId !== undefined) {
        if (tracked.has(estimate.vehicleId)) continue;
        tracked.add(estimate.vehicleId);
      }
      const index = unclaimed.findIndex(
        (call) => call.time <= estimate.predictedTime + STAND_IN_MS,
      );
      if (index < 0)
        listed.push({
          ...estimate,
          isRealtime: false,
          isTimetabled: true,
          // A timetable row from the source stays one.
          ...(estimate.isTimetabled ? {} : { listedDeparture: true as const }),
        });
      else unclaimed.splice(index, 1);
    }
  }
  return listed;
}

/**
 * The timetable's calls that no live row stands for. A bus may be running late unseen, so a call
 * outlasts its time.
 *
 * With `mislabelsLaps`, a live row can name another lap of its bus's loop, so a call at its own time
 * comes before a named one further away.
 */
export function unlistedCalls(
  live: readonly ArrivalPrediction[],
  calls: readonly ScheduledCall[],
  now: number,
  { mislabelsLaps = false }: { readonly mislabelsLaps?: boolean } = {},
): (ArrivalPrediction & { readonly stopId: string })[] {
  const free = new Set(calls.filter(({ boardable }) => boardable));
  const byPlace = new Map<string, ScheduledCall[]>();
  for (const call of calls) {
    const place = byPlace.get(placeOf(call));
    if (place) place.push(call);
    else byPlace.set(placeOf(call), [call]);
  }
  const claim = (row: ArrivalPrediction, reach: number, tripId?: string, early = reach) => {
    const gap = (call: ScheduledCall) => Math.abs(call.time - row.predictedTime);
    const [nearest] = (byPlace.get(placeOf(row)) ?? [])
      .filter(
        (call) =>
          free.has(call) &&
          (tripId === undefined || call.tripId === tripId) &&
          gap(call) <= (call.time > row.predictedTime ? early : reach),
      )
      .sort((a, b) => gap(a) - gap(b));
    return nearest !== undefined && free.delete(nearest);
  };
  // The end of a trip is no departure, so it hides neither the trip's own start nor the next trip.
  const endsTrip = (row: ArrivalPrediction, tripId: string) =>
    row.stopSequence > 0 &&
    byPlace
      .get(placeOf(row))
      ?.some(
        (call) =>
          !call.boardable && call.tripId === tripId && call.stopSequence === row.stopSequence,
      ) === true;
  // A bus that names its trip takes that call first, however late it runs.
  const unnamed = live.filter((row) => {
    const tripId = row.staticTripId ?? row.tripId;
    // A delayed row's time is only when it was read, so it stands for its own trip alone.
    if (!row.isDelayed && row.predictedTime <= now) return false;
    const [reach, early] =
      mislabelsLaps && !row.isDelayed
        ? [OTHER_LAP_MS, SAME_BUS_MS]
        : [TIMETABLE_HORIZON_MS, TIMETABLE_HORIZON_MS];
    return !endsTrip(row, tripId) && !claim(row, reach, tripId, early) && !row.isDelayed;
  });
  // A bus that no published trip explains stands for none of them.
  const late = unnamed.filter((row) => row.isOnwardTripUnknown || !claim(row, SAME_BUS_MS));
  if (mislabelsLaps)
    for (const row of late) claim(row, TIMETABLE_HORIZON_MS, row.staticTripId ?? row.tripId);
  return [...free]
    .filter(({ time }) => time > now - LATE_MS && time <= now + TIMETABLE_HORIZON_MS)
    .map((call) => ({
      ...timetabledCallRow(call),
      stopId: call.stopId,
      departureConfirmed: true,
      departureHold: { graceMs: LATE_MS },
    }));
}

/**
 * Whether a far estimate can only be a late bus: its stop and route had a call by the limit, and
 * none past the limit that it could be running to.
 */
function isLateBus(
  row: ArrivalPrediction,
  calls: readonly ScheduledCall[],
  limit: number,
  now: number,
) {
  // Further ahead than this is no late bus, but a later trip or tomorrow's.
  if (!row.isRealtime || row.predictedTime > now + TIMETABLE_HORIZON_MS) return false;
  const own = calls.filter((call) => call.boardable && placeOf(call) === placeOf(row));
  return (
    own.some((call) => call.time <= limit && call.time >= now - TIMETABLE_HORIZON_MS) &&
    !own.some((call) => call.time > limit && call.time <= row.predictedTime + SAME_BUS_MS)
  );
}

/**
 * Swaps estimates past a feed's `liveWithinMinutes` for the timetable's times. These sources state
 * no scheduled time, so a bus running late past the limit is told apart by the timetable's calls.
 */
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
  // A bus already listed there is on a later lap, not late.
  const busOf = (row: ArrivalPrediction) => JSON.stringify([placeOf(row), row.vehicleId]);
  const listedBuses = new Set(live.filter((row) => row.vehicleId !== undefined).map(busOf));
  const late = new Set<ArrivalPrediction>();
  for (const row of [...far].sort((a, b) => a.predictedTime - b.predictedTime)) {
    if (row.vehicleId !== undefined && listedBuses.has(busOf(row))) continue;
    if (!isLateBus(row, calls, limit, now)) continue;
    late.add(row);
    if (row.vehicleId !== undefined) listedBuses.add(busOf(row));
  }
  return {
    arrivals: withTimetableStandIns(
      [...live, ...late],
      far.filter((row) => !late.has(row)),
      calls,
      now,
    ),
    partial,
  };
}
