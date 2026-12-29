/** Long enough that a line running every two hours always shows its next departure. */
export const TIMETABLE_HORIZON_MS = 3 * 3_600_000;
/** Departures this close together read as one time on a board. */
const SAME_TIME_MS = 60_000;

/**
 * The soonest times a board row lists. Times within a minute are one departure, and a live one
 * stands for it. When only timetable times come that soon, the first live time takes the last
 * place, so a row with live times always shows one.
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
  const listed = departures.slice(0, limit);
  const firstLive = departures.find((time) => live.has(time));
  if (firstLive !== undefined && !listed.includes(firstLive)) listed[limit - 1] = firstLive;
  return listed;
}
