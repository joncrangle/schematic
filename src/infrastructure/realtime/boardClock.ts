import { parseWallClock } from "./wallClock";

const DAY_SECONDS = 86_400;

/** `days` after the calendar date `YYYYMMDD`. */
function shiftDate(date: string, days: number): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/u.exec(date);
  if (!match) throw new Error("Invalid board date");
  const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days);
  return new Date(day).toISOString().slice(0, 10);
}

/** The instant the local clock shows `seconds` past midnight on `date`, or later days past 24:00. */
export function localInstant(date: string, seconds: number, timeZone: string, near?: number) {
  const day = shiftDate(date, Math.floor(seconds / DAY_SECONDS));
  const clock = new Date((seconds % DAY_SECONDS) * 1000).toISOString().slice(11, 19);
  return parseWallClock(`${day} ${clock}`, timeZone, near);
}

/**
 * Boards differ on whether a time after midnight counts from its service day or its own, so a time
 * takes the day that puts it nearest to `near`.
 */
export function nearestInstant(seconds: number, timeZone: string, near: number): number {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(near)
    .replaceAll("-", "");
  const nearest = [-1, 0, 1]
    .flatMap((days) => {
      // A neighbouring day may skip this clock entirely.
      try {
        const date = shiftDate(today, days).replaceAll("-", "");
        return [localInstant(date, seconds, timeZone, near)];
      } catch {
        return [];
      }
    })
    .sort((a, b) => Math.abs(a - near) - Math.abs(b - near))[0];
  if (nearest === undefined) throw new Error("Invalid board time");
  return nearest;
}
