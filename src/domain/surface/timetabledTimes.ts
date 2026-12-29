/** Long enough that a line running every two hours always shows its next departure. */
export const TIMETABLE_HORIZON_MS = 3 * 3_600_000;
/** Departures this close together read as one time on a board. */
const SAME_TIME_MS = 60_000;

/**
 * The times a board row lists, soonest first. A timetable time only fills a place no live time
 * takes, so it never hides one or stands beside it as a second departure.
 */
export function listedDepartureTimes(
  times: Iterable<number>,
  live: ReadonlySet<number>,
  limit: number,
): number[] {
  const listed: number[] = [];
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  for (const isLive of [true, false])
    for (const time of sorted)
      if (
        listed.length < limit &&
        live.has(time) === isLive &&
        !listed.some((other) => Math.abs(other - time) < SAME_TIME_MS)
      )
        listed.push(time);
  return listed.sort((a, b) => a - b);
}
