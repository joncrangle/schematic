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
export function readableDate<T extends { readonly startsAt: number }>(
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

/** A stated span, with its days apart when a notice lists several. */
export type StatedPeriod = AlertPeriod & {
  readonly startsAt: number;
  readonly days?: readonly AlertPeriod[];
};

/** Publication age cannot bound explicitly stated service impacts. */
export function publishedImpactPeriod(
  alert: GenericAlert,
  timeZone: string,
): StatedPeriod | undefined {
  return readableDate(() => statedImpactPeriod(alert, timeZone));
}

const NAMED_DAYS: Readonly<Record<string, string>> = {
  "christmas eve": "December 24",
  "christmas day": "December 25",
  "boxing day": "December 26",
  "new years eve": "December 31",
  "new years day": "January 1",
};
const HOLIDAY_LABEL = String.raw`(?:christmas|boxing|new year['’]?s?)(?: (?:eve|day))?`;
/** A day joined to the one before it. Wording that the day begins says something new instead. */
const LISTED_DAY = new RegExp(
  String.raw`^(?:st|nd|rd|th)?(?:,? \d{4}\b)?(?:,? \(?(?:for )?${HOLIDAY_LABEL}\)?)?(?<join>,? (?:and|or|&|to|through|thru) |, | ?[-–—] ?)(?:on )?(?:(?:${HOLIDAY_LABEL},? \(?)?(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,? )?(?<dated>[A-Za-z]{3,}\.? \d{1,2}(?:st|nd|rd|th)?\b(?:,? \d{4}\b)?)|(?<bare>\d{1,2})(?:st|nd|rd|th)?(?=[,.;!)]|$| (?:and|or|&|to|through|thru|for|due|because|as|so|in)\b)|(?<named>(?:christmas|boxing|new year['’]?s) (?:eve|day)))(?!\)?,? (?:is|are|was|were|will|has|have|runs?|operates?|(?:our )?(?:regular|normal|full|reduced|modified|limited|saturday|sunday|weekend|holiday) (?:\w+ )?(?:service|schedule|hours))\b|\)? ?:(?!\d))`,
  "iu",
);
const LOSS = /\b(?:no|not|closed|suspend\w*|suspension|cancel\w*)\b|n['’]t\b/iu;
const RESUMES = /\b(?:resum\w*|return\w*|back to|regular|normal)\b/iu;
const SENTENCE_END = /(?<=[.!?])(?<!\b[A-Z][a-z]{2,3}\.)\s+|\n+/gu;

interface StatedDays {
  /** The wording around the days, up to the next day that the same sentence names. */
  readonly wording: string;
  /** Calendar days as UTC midnights. */
  readonly days: readonly number[];
  /** A loss with no end, from its first day on. */
  readonly isOpen: boolean;
}

/** The days each match names, with those listed after it; the pattern's first group is a date. */
function statedDays(description: string, pattern: RegExp, reference: number): StatedDays[] {
  const text = description.replace(/[^\S\n]+/gu, " ");
  const isUnresumed = /\bnot (?:yet )?(?:been )?resumed\b/iu.test(text);
  const read = (caption: string, from: number) =>
    readableDate(() => calendarCaption(caption.replace(/(\d)(?:st|nd|rd|th)\b/giu, "$1"), from))
      ?.startsAt;
  const found: { readonly start: number; readonly end: number; readonly days: number[] }[] = [];
  for (const match of text.matchAll(new RegExp(pattern, "giu"))) {
    const first = read(match[1]!, reference);
    // A day already read as part of a list states nothing more.
    if (first === undefined || match.index < (found.at(-1)?.end ?? 0)) continue;
    const days = [first];
    let end = match.index + match[0].length;
    const listed = () => LISTED_DAY.exec(text.slice(end).replace(/\n/gu, " "));
    for (let next = listed(); next; next = listed()) {
      const { join, dated, bare, named } = next.groups!;
      const last = days.at(-1)!;
      const date = new Date(last);
      const day = bare
        ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), Number(bare))
        : read(dated ?? NAMED_DAYS[named!.toLowerCase().replace(/['’]/gu, "")]!, last);
      if (day === undefined || day <= last || day - last > 31 * DAY) break;
      if (/[-–—]|to|thr/iu.test(join!))
        for (let between = last + DAY; between < day; between += DAY) days.push(between);
      days.push(day);
      end += next[0].length;
    }
    found.push({ start: match.index, end, days });
  }
  const breaks = [...text.matchAll(SENTENCE_END)].map(({ index }) => index);
  /** Where the wording between two days stops being about the first one. */
  const turn = (from: number, to: number) => {
    const between = text.slice(from, to);
    const [joint] = [...between.matchAll(/[,;]|\b(?:and|but|while|with)\b/giu)].slice(-1);
    return joint ? from + joint.index : undefined;
  };
  return found.map(({ start, end, days }, index) => {
    const [before, after] = [found[index - 1], found[index + 1]];
    let from = breaks.filter((at) => at <= start).at(-1) ?? 0;
    let to = breaks.find((at) => at >= end) ?? text.length;
    if (before && before.end > from) from = turn(before.end, start) ?? before.end;
    if (after && after.start < to) to = turn(end, after.start) ?? after.start;
    const wording = text.slice(from, to);
    const isOpen =
      /\buntil further notice\b/iu.test(wording) ||
      (isUnresumed && (LOSS.test(wording) || /\bdetour\b/iu.test(wording)));
    return { wording, days, isOpen };
  });
}

/** Each day kept apart, so service between them never reads as stopped. */
function periodOf(
  stated: readonly StatedDays[],
  timeZone: string,
  feedEnd: number | undefined,
): StatedPeriod | undefined {
  const openDay = Math.min(...stated.flatMap(({ isOpen, days }) => (isOpen ? [days[0]!] : [])));
  const days: AlertPeriod[] = [...new Set(stated.flatMap((item) => item.days))]
    .filter((day) => day < openDay)
    .sort((a, b) => a - b)
    .map((day) => zonedPeriod({ startsAt: day, endsAt: day + DAY }, timeZone));
  if (Number.isFinite(openDay)) {
    const startsAt = midnightInZone(openDay, timeZone);
    // The feed's own end stands unless it falls before the loss.
    days.push({ startsAt, endsAt: feedEnd && feedEnd > startsAt ? feedEnd : undefined });
  }
  const startsAt = days[0]?.startsAt;
  if (startsAt === undefined) return undefined;
  const span = { startsAt, endsAt: days.at(-1)!.endsAt };
  return days.length > 1 ? { ...span, days } : span;
}

function statedImpactPeriod(alert: GenericAlert, timeZone: string): StatedPeriod | undefined {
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
    const numeric = numericHolidayDay(
      title,
      alert.description ?? "",
      reference,
      publicationReference,
    );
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
  const text = alert.description ?? "";
  if (/\b(?:affected services|service impacts|holiday)\b/iu.test(alert.title)) {
    const period = periodOf(
      statedDays(
        text,
        /\bwhich occurs on\s+((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/u,
        reference,
      ),
      timeZone,
      alert.endsAt,
    );
    if (period) return period;
  }
  const losses = [
    /\b(?:transit detour|service detour|service cancellation|cancelled|canceled|suspended)\s+on\s+((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/u,
    /\b(?:no\s+(?:[\p{L}'’-]+\s+){0,6}service|not\s+(?:be\s+)?(?:running|operating))\s+on\s+(?:[\p{L}'’-]+,?\s+){0,4}?([A-Za-z]+\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)\b/u,
  ].flatMap((pattern) => statedDays(text, pattern, reference));
  if (/\b(?:holiday|remembrance day)\b/iu.test(alert.title) && /\bservice\b/iu.test(alert.title)) {
    const dated = statedDays(
      text,
      /\bon\s+(?:[A-Za-z'’-]+\s+Day\s*[-–—]\s*)?((?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?[A-Za-z]+\.?\s+\d{1,2}(?:,?\s+\d{4})?)/u,
      publicationReference,
    );
    // A loss would rate a day with changed or resumed service as stopped too.
    const lost = [...dated.filter(({ wording }) => LOSS.test(wording)), ...losses];
    const changed = dated.filter(({ wording }) => !RESUMES.test(wording));
    const period = periodOf(
      lost.length ? lost : changed.length ? changed : dated.slice(0, 1),
      timeZone,
      alert.endsAt,
    );
    if (period) return period;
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
  return periodOf(losses, timeZone, alert.endsAt);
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

/** Wording that can carry a holiday notice past the day its title gives. */
const PAST_TITLE_DAY =
  /\b(?:until|till|through|thru|start(?:s|ed|ing)?|beg[ai]n(?:s|ning)?|effective|onwards?|further notice|ongoing|indefinitely|continu\w*|since|as of|between|today|tonight|tomorrow|weekends?|weeks?|days|holidays|daily|every|each|after|before|following|eve (?:and|&) day|easter|juneteenth|boxing day|martin luther king|mlk|presidents['’]? day|columbus day|indigenous peoples['’]? day|jan|january|feb|february|mar|march|apr|april|may \d+|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\b|\b\d{1,2}(?:\/\d{1,2}|st\b|nd\b|rd\b|th\b)|<(?: ?, ?| ?[-–—&/] ?| (?:and|or|to) )\d{1,2}\b(?! ?(?::|[ap]\.?m))/iu;
const HOLIDAY_NAME =
  /\b(christmas eve|christmas day|christmas|new year['’]?s? eve|new year(?:['’]?s)?|thanksgiving|independence day|labou?r day|memorial day|veterans['’]? day)\b/giu;
/** The month, first day and last day each holiday name can mean, checked in this order. */
const HOLIDAY_DAYS: readonly (readonly [string, number, number, number])[] = [
  ["christmas eve", 12, 24, 24],
  ["christmas day", 12, 25, 25],
  ["christmas", 12, 24, 26],
  ["eve", 12, 31, 31],
  ["new year", 1, 1, 1],
  ["thanksgiving", 11, 22, 28],
  ["independence", 7, 3, 5],
  ["lab", 9, 1, 7],
  ["memorial", 5, 25, 31],
  ["veterans", 11, 10, 12],
];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WORDED_DAY = /\b([A-Za-z]{3,})\.? (\d{1,2})(?:st|nd|rd|th)?\b(?: ?,? ?(20\d{2})\b)?/gu;
/** A day type named as the timetable that runs, not as another day. */
const SCHEDULE_NAME =
  /\b(?:operat\w+|run(?:s|ning)?|see the)(?: on)?(?: a)? (?:saturday|sunday)(?:\/holiday)? (?:service|schedules?|section)\b|\b(?:saturday|sunday)(?:\/holiday)? (?:service|schedules?) (?:for|information)\b/giu;
const RESUMPTION =
  /\b(?:regular|normal) (?:service|schedules?) (?:will )?resumes?(?: on)?(?: (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday),?)? ([A-Za-z]{3,})\.? (\d{1,2})(?:st|nd|rd|th)?(?: ?,? ?20\d{2})?(?= ?(?:[.!]|$))/giu;

const worded = (name: string, day: string, year: number) => {
  const month = monthIndex(name.toLowerCase());
  return month === undefined ? undefined : Date.UTC(year, month, Number(day));
};

/** Whether the wording names no day or span beyond `start`, bar service resuming right after. */
function namesOnly(wording: string, start: number, published: number): boolean {
  const date = new Date(start);
  const [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
  let text = wording.replace(/\s+/gu, " ").trim();
  // A dateline says when the notice was posted.
  text = text.replace(/^([A-Za-z]{3,})\.? (\d{1,2}), (20\d{2})\b/u, (all, name, dated, in_) =>
    worded(name, dated, Number(in_)) === published ? "" : all,
  );
  text = text.replace(RESUMPTION, (all, name: string, resumed: string) => {
    const gap = [year, year + 1]
      .map((y) => ((worded(name, resumed, y) ?? NaN) - start) / DAY)
      .find((days) => days > 0 && days <= 2);
    return gap === undefined ? all : "";
  });
  text = text.replace(SCHEDULE_NAME, "");
  text = text.replace(WORDED_DAY, (all, name: string, dated: string, in_?: string) =>
    worded(name, dated, Number(in_ ?? year)) === start ? "<" : all,
  );
  text = text.replace(
    /\b(\d{1,2})\/(\d{1,2})(?:\/(?:20)?(\d{2}))?(?![\d/])/gu,
    (all, m: string, d: string, y?: string) =>
      Number(m) === month && Number(d) === day && (!y || Number(y) === year % 100) ? "<" : all,
  );
  if (PAST_TITLE_DAY.test(text)) return false;
  const weekday = WEEKDAYS[date.getUTCDay()];
  if (
    [...text.matchAll(/\b(\w+day)s?\b/giu)].some(([found]) => {
      const name = found.toLowerCase();
      return name !== weekday && WEEKDAYS.includes(name.replace(/s$/u, ""));
    })
  )
    return false;
  return [...text.matchAll(HOLIDAY_NAME)].every(([, holiday]) => {
    const [, m, first, last] = HOLIDAY_DAYS.find(([key]) => holiday!.toLowerCase().includes(key))!;
    return m === month && day >= first && day <= last;
  });
}

/**
 * The day of a holiday title that leads with numbers, as in "12/25: No Service on Christmas Day".
 * The text must spell out the same month and day, which shows which number is the month, and
 * name no other day or span.
 */
function numericHolidayDay(
  title: string,
  text: string,
  reference: number,
  published: number,
): number | undefined {
  const [lead, month, day, year] =
    /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?:(?=.*\b(?:holiday|christmas|new year(?:'?s)?|thanksgiving|independence day|labou?r day|memorial day|veterans day)\b)/iu.exec(
      title,
    ) ?? [];
  if (!lead || !month || !day) return undefined;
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
  if (new Date(start!).getUTCDate() !== Number(day)) return undefined;
  const wording = [title.slice(lead.length), text];
  return wording.every((part) => namesOnly(part, start!, published)) ? start : undefined;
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
