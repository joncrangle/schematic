import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { periodsForAlert, type AlertPeriod } from "./periods";
import { alertEffectName } from "./rules";

export const DAY = 86_400_000;

// Building a formatter costs far more than using one, and every dated notice needs them.
const zonedFormatters = new Map<string, Intl.DateTimeFormat>();
export function zonedFormatter(timeZone: string, isTimed = false): Intl.DateTimeFormat {
  const key = `${timeZone}|${isTimed}`;
  let formatter = zonedFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(isTimed
        ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }
        : {}),
    });
    zonedFormatters.set(key, formatter);
  }
  return formatter;
}

/** An unreadable date leaves feed times in charge, so one notice can't fail an agency's read. */
export function readableDate<T extends Required<AlertPeriod>>(
  read: () => T | undefined,
): T | undefined {
  try {
    const period = read();
    // Snapshot times can't precede 1970.
    return period && period.startsAt >= 0 ? period : undefined;
  } catch {
    return undefined;
  }
}

/** Publication age cannot bound explicitly stated service impacts. */
export function publishedImpactPeriod(
  alert: GenericAlert,
  timeZone: string,
): Required<AlertPeriod> | undefined {
  return readableDate(() => statedImpactPeriod(alert, timeZone));
}

function statedImpactPeriod(
  alert: GenericAlert,
  timeZone: string,
): Required<AlertPeriod> | undefined {
  if (alert.impactPeriods?.length) return undefined;
  const formatter = zonedFormatter(timeZone);
  const parts = formatter.formatToParts(alert.updatedAt);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const reference = Date.UTC(part("year"), part("month") - 1, part("day"));
  const publishedParts = formatter.formatToParts(alert.startsAt ?? alert.updatedAt);
  const publishedPart = (type: Intl.DateTimeFormatPartTypes) =>
    Number(publishedParts.find((p) => p.type === type)?.value);
  const publicationReference = Date.UTC(
    publishedPart("year"),
    publishedPart("month") - 1,
    publishedPart("day"),
  );
  const titles = [
    alert.title,
    ...(alert.sourceTranslations ?? [])
      .filter((item) => item.field === "title")
      .map((item) => item.text),
  ];
  for (const title of titles) {
    const datedCancellation =
      /^((?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?),\s+(?:there will be )?no (?:transit(?:\s+service)?|(?:(?:bus|train|rail)\s+)?service)\b/iu.exec(
        title,
      )?.[1];
    const cancellationPeriod = datedCancellation
      ? calendarCaption(datedCancellation, reference)
      : undefined;
    if (cancellationPeriod) return zonedPeriod(cancellationPeriod, timeZone);

    const outage = statedOutage(title, alert.description, reference);
    if (outage) return zonedPeriod(outage, timeZone);

    const prefix = title.includes(":") ? title.slice(0, title.indexOf(":")).trim() : undefined;
    const prefixPeriod =
      prefix && /\d\s*[-–—]\s*[A-Za-z]/u.test(prefix)
        ? calendarCaption(prefix, reference)
        : undefined;
    if (prefixPeriod) return zonedPeriod(prefixPeriod, timeZone);
    const numeric = numericHolidayDay(title, alert.description ?? "", reference);
    if (numeric !== undefined)
      return zonedPeriod({ startsAt: numeric, endsAt: numeric + DAY }, timeZone);

    const separator = Math.max(title.lastIndexOf("|"), title.lastIndexOf(":"));
    const caption = separator >= 0 ? title.slice(separator + 1).trim() : undefined;
    const captionPeriod = caption ? calendarCaption(caption, reference) : undefined;
    if (captionPeriod) return zonedPeriod(captionPeriod, timeZone);
    let start: number | undefined;
    let end: number | undefined;
    if (/^(?:this weekend\b|ce week-end\b)/i.test(title)) {
      const weekday = new Date(reference).getUTCDay();
      start = reference + (weekday === 0 ? -1 : 6 - weekday) * DAY;
      end = start + 2 * DAY;
    } else {
      const match =
        /^(?:([\p{L}]+)\.?\s+(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?|(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?\s+([\p{L}]+)\.?)(?:,?\s+(\d{4}))?\s*:/u.exec(
          title,
        );
      if (!match) continue;
      const monthText = (match[1] ?? match[6]).toLocaleLowerCase();
      const month = monthIndex(monthText);
      if (month === undefined) continue;
      const firstDay = Number(match[2] ?? match[4]);
      const lastDay = Number(match[3] ?? match[5] ?? firstDay);
      const year = match[7] ? Number(match[7]) : part("year");
      const years = match[7] ? [year] : [year - 1, year, year + 1];
      start = years
        .map((y) => Date.UTC(y, month, firstDay))
        .sort((a, b) => Math.abs(a - reference) - Math.abs(b - reference))[0];
      const date = new Date(start);
      if (date.getUTCMonth() !== month || date.getUTCDate() !== firstDay || lastDay < firstDay)
        continue;
      const last = new Date(Date.UTC(date.getUTCFullYear(), month, lastDay));
      if (last.getUTCMonth() !== month || last.getUTCDate() !== lastDay) continue;
      end = last.getTime() + DAY;
    }
    return { startsAt: midnightInZone(start, timeZone), endsAt: midnightInZone(end, timeZone) };
  }
  if (/\b(?:affected services|service impacts|holiday)\b/iu.test(alert.title)) {
    const occurrence =
      /\bwhich occurs on\s+((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/iu.exec(
        alert.description ?? "",
      )?.[1];
    const period = occurrence ? calendarCaption(occurrence, reference) : undefined;
    if (period) return zonedPeriod(period, timeZone);
  }
  if (/\b(?:holiday|remembrance day)\b/iu.test(alert.title) && /\bservice\b/iu.test(alert.title)) {
    const occurrence =
      /\bon\s+(?:[A-Za-z'’-]+\s+Day\s*[-–—]\s*)?((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/iu.exec(
        alert.description ?? "",
      )?.[1];
    const period = occurrence ? calendarCaption(occurrence, publicationReference) : undefined;
    if (period) return zonedPeriod(period, timeZone);
  }
  if (/jour du souvenir/iu.test(alert.title)) {
    const occurrence = /\ble\s+(\d{1,2})\s+([\p{L}]+)(?:\s+(\d{4}))?/iu.exec(
      alert.description ?? "",
    );
    const period = occurrence
      ? calendarCaption(
          `${occurrence[2]} ${occurrence[1]}${occurrence[3] ? ", " + occurrence[3] : ""}`,
          publicationReference,
        )
      : undefined;
    if (period) return zonedPeriod(period, timeZone);
  }
  const serviceOccurrence =
    /\b(?:transit detour|service detour|service cancellation|cancelled|canceled|suspended)\s+on\s+((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/iu.exec(
      alert.description ?? "",
    )?.[1];
  const servicePeriod = serviceOccurrence
    ? calendarCaption(serviceOccurrence, reference)
    : undefined;
  if (servicePeriod) return zonedPeriod(servicePeriod, timeZone);
  const noServiceOccurrence =
    /\b(?:no\s+(?:[\p{L}'’-]+\s+){0,6}service|not\s+(?:be\s+)?(?:running|operating))\s+on\s+(?:[\p{L}'’-]+,?\s+){0,4}?([A-Za-z]+\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)\b(?!\s*(?:and|or|[-–]))/iu.exec(
      alert.description ?? "",
    )?.[1];
  const noServicePeriod = noServiceOccurrence
    ? calendarCaption(noServiceOccurrence.replace(/(\d{1,2})(?:st|nd|rd|th)\b/giu, "$1"), reference)
    : undefined;
  if (noServicePeriod) return zonedPeriod(noServicePeriod, timeZone);
  return undefined;
}

const RANGE_DAY = String.raw`(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([A-Z][a-z]{2,8})\.? (\d{1,2})`;
const OUTAGE = new RegExp(
  String.raw`\bwill not be operating from ${RANGE_DAY},? through ${RANGE_DAY}\.(?=\s|$)`,
  "u",
);

/** The days a title says routes stop for, when the notice names no other day. */
function statedOutage(title: string, description: string | undefined, reference: number) {
  const [match, firstMonth, firstDay, lastMonth, lastDay] = OUTAGE.exec(title) ?? [];
  if (!match) return undefined;
  const range = new RegExp(String.raw`\bfrom ${RANGE_DAY},? through ${RANGE_DAY}`, "gu");
  const text = `${title}\n${description ?? ""}`;
  const isSame = [...text.matchAll(range)].every(
    ([, ...parts]) => parts.join() === [firstMonth, firstDay, lastMonth, lastDay].join(),
  );
  const rest = text.replace(range, "");
  const namesAnother =
    /\b(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?|(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)[a-z]*\.? \d|May \d|\d{1,2}\/\d)|\buntil further notice\b/u.test(
      rest,
    );
  return isSame && !namesAnother
    ? calendarCaption(`${firstMonth} ${firstDay} - ${lastMonth} ${lastDay}`, reference)
    : undefined;
}

// The date must end its sentence, so a range or a list of days is never read as one day.
const NUMERIC_NO_SERVICE_DAY =
  /\bno service on\s+(?:[\p{L}'’]+(?:\s+[\p{L}'’]+){0,3},\s*)?(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?=\s*(?:[.!](?:\s|$)|$))/giu;
const OTHER_LOSS = /\b(?:no|not)\b|n['’]t\b|suspen|cancel|halt|paus|closed|until further notice/iu;

/** The one day a notice says has no service, within its feed period. Anything less plain keeps feed times. */
export function statedNoServiceDay(
  alert: GenericAlert & { readonly sourceCopies?: readonly GenericAlert[] },
  timeZone: string,
): Required<AlertPeriod> | undefined {
  if (alert.impactPeriods?.length || alert.sourceCopies?.length) return undefined;
  const effect = alertEffectName(alert.effect);
  if (alert.raisingEffects?.length || (effect && effect !== "UNKNOWN_EFFECT")) return undefined;
  const description = alert.description ?? "";
  const [match, another] = description.matchAll(NUMERIC_NO_SERVICE_DAY);
  if (!match || another) return undefined;
  const rest = [
    alert.title,
    description.replace(match[0], ""),
    ...(alert.sourceTranslations ?? []).map(({ text }) => text.replace(match[0], "")),
  ].join("\n");
  if (OTHER_LOSS.test(rest)) return undefined;
  const [month, dayOfMonth, year] = match.slice(1).map(Number);
  const calendar = Date.UTC(year < 100 ? 2000 + year : year, month - 1, dayOfMonth);
  if (new Date(calendar).getUTCMonth() !== month - 1) return undefined;
  const day = readableDate(() =>
    zonedPeriod({ startsAt: calendar, endsAt: calendar + DAY }, timeZone),
  );
  if (!day) return undefined;
  const overlapping = periodsForAlert(alert)
    .map(({ startsAt, endsAt }) => ({
      startsAt: Math.max(day.startsAt, startsAt ?? day.startsAt),
      endsAt: Math.min(day.endsAt, endsAt ?? day.endsAt),
    }))
    .filter(({ startsAt, endsAt }) => startsAt < endsAt);
  return overlapping.length === 1 ? overlapping[0] : undefined;
}

/**
 * The day of a holiday title that leads with numbers, as in "12/25: No Service on Christmas Day".
 * The text must spell out the same month and day, which shows which number is the month.
 */
function numericHolidayDay(title: string, text: string, reference: number): number | undefined {
  const [, month, day, year] =
    /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?:(?=.*\b(?:holiday|christmas|new year(?:'?s)?|thanksgiving|independence day|labou?r day|memorial day|veterans day)\b)/iu.exec(
      title,
    ) ?? [];
  if (!month || !day) return undefined;
  const isSpelledOut = [
    ...text.matchAll(/\b([A-Za-z]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gu),
  ].some(
    ([, name, date]) =>
      monthIndex(name!.toLowerCase()) === Number(month) - 1 && Number(date) === Number(day),
  );
  if (!isSpelledOut) return undefined;
  const near = new Date(reference).getUTCFullYear();
  const [start] = (year ? [(Number(year) % 100) + 2000] : [near - 1, near, near + 1])
    .map((candidate) => Date.UTC(candidate, Number(month) - 1, Number(day)))
    .sort((a, b) => Math.abs(a - reference) - Math.abs(b - reference));
  return new Date(start!).getUTCDate() === Number(day) ? start : undefined;
}

/** Only an entire date caption supplies boundaries, so surrounding prose cannot extend them. */
export function calendarCaption(
  text: string,
  reference: number,
): { startsAt: number; endsAt: number } | undefined {
  const match =
    /^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?([A-Za-z]+)\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s*[-–—]\s*(?:([A-Za-z]+)\.?\s+)?(\d{1,2})(?:,?\s+(\d{4}))?)?$/iu.exec(
      text,
    );
  if (!match) return undefined;
  const firstMonth = monthIndex(match[1].toLowerCase());
  const lastMonth = match[4] ? monthIndex(match[4].toLowerCase()) : firstMonth;
  if (firstMonth === undefined || lastMonth === undefined) return undefined;
  const firstDay = Number(match[2]);
  const lastDay = Number(match[5] ?? firstDay);
  const crossesYear = lastMonth < firstMonth;
  const referenceYear = new Date(reference).getUTCFullYear();
  const nearestYear = [referenceYear - 1, referenceYear, referenceYear + 1].sort(
    (a, b) =>
      Math.abs(Date.UTC(a, firstMonth, firstDay) - reference) -
      Math.abs(Date.UTC(b, firstMonth, firstDay) - reference),
  )[0];
  const firstYear = match[3]
    ? Number(match[3])
    : match[6]
      ? Number(match[6]) - Number(crossesYear)
      : nearestYear;
  const lastYear = match[6] ? Number(match[6]) : firstYear + Number(crossesYear);
  const start = Date.UTC(firstYear, firstMonth, firstDay);
  const last = Date.UTC(lastYear, lastMonth, lastDay);
  if (
    new Date(start).getUTCMonth() !== firstMonth ||
    new Date(start).getUTCDate() !== firstDay ||
    new Date(last).getUTCMonth() !== lastMonth ||
    new Date(last).getUTCDate() !== lastDay ||
    last < start
  )
    throw new Error("Invalid published impact period");
  return { startsAt: start, endsAt: last + DAY };
}

export function zonedPeriod(
  period: Required<AlertPeriod>,
  timeZone: string,
): Required<AlertPeriod> {
  return {
    startsAt: midnightInZone(period.startsAt, timeZone),
    endsAt: midnightInZone(period.endsAt, timeZone),
  };
}

let monthNames: ReadonlyMap<string, number> | undefined;
function monthIndex(text: string): number | undefined {
  if (!monthNames) {
    const names = new Map<string, number>();
    for (const locale of ["en", "fr"]) {
      for (const width of ["short", "long"] as const) {
        const formatter = new Intl.DateTimeFormat(locale, { month: width, timeZone: "UTC" });
        for (let month = 0; month < 12; month++) {
          const name = formatter
            .format(Date.UTC(2024, month, 1))
            .toLocaleLowerCase()
            .replace(/\.$/, "");
          // An earlier month keeps a name two months would share.
          if (month < (names.get(name) ?? 12)) names.set(name, month);
        }
      }
    }
    monthNames = names;
  }
  return monthNames.get(text);
}

/** Convert a calendar date to local midnight, including DST offset changes. */
function midnightInZone(calendar: number, timeZone: string): number {
  const formatter = zonedFormatter(timeZone, true);
  let instant = calendar;
  for (let i = 0; i < 3; i++) {
    const parts = formatter.formatToParts(instant);
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value);
    const local = Date.UTC(
      part("year"),
      part("month") - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    );
    instant += calendar - local;
  }
  return instant;
}

/** Separate dated cancellation paragraphs so another event cannot widen their service window. */
export function splitPublishedCancellations(
  alert: GenericAlert,
  timeZone: string,
): readonly GenericAlert[] {
  try {
    return datedCancellations(alert, timeZone);
  } catch {
    return [alert];
  }
}

function datedCancellations(alert: GenericAlert, timeZone: string): readonly GenericAlert[] {
  if (alert.activePeriods?.length || alert.impactPeriods?.length || alert.endsAt !== undefined)
    return [alert];
  const lines =
    alert.description
      ?.split("\n")
      .map((line) => line.trim())
      .filter(Boolean) ?? [];
  if (lines.length < 2) return [alert];
  const referenceParts = zonedFormatter(timeZone).formatToParts(alert.updatedAt);
  const part = (name: Intl.DateTimeFormatPartTypes) =>
    Number(referenceParts.find((entry) => entry.type === name)?.value);
  const reference = Date.UTC(part("year"), part("month") - 1, part("day"));
  const children: GenericAlert[] = [];
  const remaining: string[] = [];
  for (const line of lines) {
    const dateText =
      /^(?:There will be )?no (?:transit|bus service|service) on ((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?(?:\s*[-–]\s*(?:[A-Za-z]+\s+)?\d{1,2}(?:,?\s+\d{4})?)?)(?:\s*[-–]\s*[^\d.]+)?\.?$/iu.exec(
        line,
      )?.[1];
    const calendar = dateText
      ? readableDate(() => calendarCaption(dateText, reference))
      : undefined;
    // East of UTC, local midnight can precede 1970 although the calendar date doesn't.
    const period = calendar && readableDate(() => zonedPeriod(calendar, timeZone));
    if (!calendar || !period) {
      remaining.push(line);
      continue;
    }
    children.push({
      ...alert,
      id: `${alert.id}#cancellation-${new Date(calendar.startsAt).toISOString().slice(0, 10)}`,
      title: line,
      description: line,
      effect: undefined,
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      activePeriods: [period],
      impactPeriods: [period],
    });
  }
  if (children.length === 0) return [alert];
  return [
    ...(remaining.length ? [{ ...alert, description: remaining.join("\n") }] : []),
    ...children,
  ];
}
