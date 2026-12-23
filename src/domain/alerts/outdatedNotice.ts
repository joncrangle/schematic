import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { localDate, MONTH, NEAR, plain } from "./datedSentences";
import { calendarCaption, DAY, readableDate } from "./publishedImpactPeriod";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  return {
    date: new RegExp(
      String.raw`\b(?<name>${MONTH})\.? (?:(?<day>\d{1,2})(?:st|nd|rd|th)?\b(?:,? (?<year>20\d{2})\b)?|(?<monthYear>20\d{2})\b)|\b(?<month>\d{1,2})(?:/(?<date>\d{1,2})(?:/(?:20)?(?<short>\d{2}))?(?![\d/])|\.(?<dotted>\d{1,2})\.(?:20)?(?<dottedYear>\d{2})\b)`,
      "giu",
    ),
    /** A year or season that wording runs to, without a day. */
    span: /\b(?:until|through|thru|to|of|spring|summer|fall|autumn|winter),? (20\d{2})\b/giu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * True when a notice was posted, and every day it names fell, over 45 days before it was read.
 * Without any date it may be new, so it never matches, and neither does a date that can't be read.
 */
export function isOutdatedNotice(alert: GenericAlert, timeZone: string): boolean {
  compiled ??= compile();
  const today = localDate(alert.updatedAt, timeZone);
  const text = plain(
    [
      alert.title,
      alert.description ?? "",
      ...(alert.sourceTranslations ?? []).map((translation) => translation.text),
    ]
      .join("\n")
      .replace(/\]\([^)]*\)/gu, "] "),
  );
  const posted = alert.startsAt > 0 ? localDate(alert.startsAt, timeZone) : undefined;
  const days = posted === undefined ? [] : [posted];
  let isDated = posted !== undefined;
  for (const { groups } of text.matchAll(compiled.date)) {
    const { name, day, year, monthYear, month } = groups!;
    const date = groups!.date ?? groups!.dotted;
    const short = groups!.short ?? groups!.dottedYear;
    // A slash also joins numbers that are no date, such as 24/7.
    if (!name && (Number(month) > 12 || Number(date) > 31)) continue;
    const label =
      name?.slice(0, 3) ??
      new Date(Date.UTC(2000, Number(month) - 1)).toLocaleString("en", {
        month: "short",
        timeZone: "UTC",
      });
    const stated = year ?? monthYear ?? (short && `20${short}`);
    const read = readableDate(() =>
      calendarCaption(
        `${label} ${day ?? date ?? 1}${stated ? `, ${stated}` : ""}`,
        posted ?? today,
      ),
    );
    if (!read) return false;
    // A fraction reads like a day without a year, so that alone never dates a notice.
    if (name || short) isDated = true;
    // A month without a day may last to its end.
    days.push(read.startsAt + (monthYear ? 30 * DAY : 0));
  }
  const thisYear = new Date(today).getUTCFullYear();
  const runsOn =
    [...text.matchAll(compiled.span)].some(([, year]) => Number(year) >= thisYear) ||
    [...text.matchAll(/\b20\d{2}\b/gu)].some(([year]) => Number(year) > thisYear);
  return !runsOn && isDated && Math.max(...days) < today - NEAR;
}
