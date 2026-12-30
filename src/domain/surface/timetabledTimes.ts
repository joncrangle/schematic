/** Long enough that a line running every two hours always shows its next departure. */
export const TIMETABLE_HORIZON_MS = 3 * 3_600_000;
/** Departures this close together read as one time on a board. */
const SAME_TIME_MS = 60_000;

/**
 * The soonest times a board row lists. Times within a minute are one departure, and a live one
 * stands for it. `limit` counts live times on their own too, so a sooner timetable time is added
 * beside them and never takes the place of a tracked vehicle.
 */
export function listedDepartureTimes(
  times: Iterable<number>,
  live: ReadonlySet<number>,
  limit: number,
): number[] {
  const departures: number[] = [];
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  for (const isLive of [true, false])
    for (const time of sorted)
      if (
        live.has(time) === isLive &&
        !departures.some((other) => Math.abs(other - time) < SAME_TIME_MS)
      )
        departures.push(time);
  departures.sort((a, b) => a - b);
  const soonestLive = new Set(departures.filter((time) => live.has(time)).slice(0, limit));
  return departures.filter((time, index) => index < limit || soonestLive.has(time));
}
