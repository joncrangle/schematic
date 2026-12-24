import type { UiLocale } from "~/domain/locale";
import type { RouteRunsOn } from "~/domain/surface/scheduledStopTimes";

/** How many days after a closure its all-clear is still worth waiting for. */
const RETURN_DAYS = 3;

export const dayAfter = (date: string, days = 1) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * What a rider hears once a stated closure is over: that service resumed, on a day their line
 * runs; only that the closure is over, where no timetable says so; or nothing, now or at all.
 */
export function closureEnd(
  closed: string,
  today: string,
  /** The days the rider's line runs, or whether its timetable is missing or failed to load. */
  timetable: RouteRunsOn | "missing" | "failed",
): "resumed" | "over" | "wait" | "drop" {
  // A notice withdrawn during its closed days does not prove that service resumed.
  if (today <= closed) return "wait";
  if (timetable === "missing") return "over";
  const lastDay = dayAfter(closed, RETURN_DAYS);
  if (timetable === "failed") return today < lastDay ? "wait" : "over";
  const mayReturn = (from: string) => {
    for (let date = from; date <= lastDay; date = dayAfter(date))
      if (timetable(date) !== false) return true;
    return false;
  };
  const runsToday = timetable(today);
  if (runsToday === undefined) return "over";
  if (runsToday) return mayReturn(dayAfter(closed)) ? "resumed" : "drop";
  return mayReturn(dayAfter(today)) ? "wait" : "drop";
}

/** Days when any of several lines runs, unknown while one that might is unread. */
export const anyRunsOn =
  (lines: readonly RouteRunsOn[]): RouteRunsOn =>
  (date) => {
    const days = lines.map((runsOn) => runsOn(date));
    if (days.includes(true)) return true;
    return days.length === 0 || days.includes(undefined) ? undefined : false;
  };

/** A closed day as riders read it, without its year. */
export function closedDayName(date: string, locale: UiLocale): string {
  const named = new Date(date).toLocaleDateString(locale, {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  return locale === "fr-CA" ? named.replace(/^1(?= )/, "1er") : named;
}
