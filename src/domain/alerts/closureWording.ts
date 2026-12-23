import { FIXED_HOLIDAY, HOLIDAY, key, MONTH, plain, sentencesOf, WEEKDAY } from "./datedSentences";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const ordinal = "(?:st|nd|rd|th)?";
  const calendarDay = String.raw`${MONTH} \d{1,2}${ordinal}(?:, \d{4})?`;
  const numericDay = String.raw`\d{1,2}/\d{1,2}(?:/(?:\d{4}|\d{2}))?`;
  const noService = String.raw`(?:there (?:will be|is) )?no (?:[\p{L}&'-]+,? ){0,6}services?`;
  const monthDay = String.raw`${MONTH} \d{1,2}${ordinal}`;
  const day = String.raw`(?:${FIXED_HOLIDAY}|(?:${WEEKDAY},? )?${calendarDay})`;
  // A word that isn't a vehicle, a stop or what runs, so a desk's name can't hide one.
  const word = String.raw`(?:(?!(?:and|or|bus(?:es)?|trains?|routes?|services?|lines?|stops?|stations?|terminals?|trips?)\b)[\p{L}'-]+ )`;
  const desk = String.raw`(?:(?:the|our|all) )?(?:(?:customer (?:service|care)|administrati(?:ve|on)|business) (?:offices?|desks?|cent(?:er|re)s?|counters?)|${word}{0,4}(?:ticket (?:windows?|offices?|counters?|booths?)|booking (?:lines?|offices?)|call cent(?:er|re)s?))(?: at (?:${word}|\p{L}+(?= (?:and|will|are)\b)){1,3})?`;
  return {
    /** A holiday set off by a dash from its own weekday and date, which heads what follows it. */
    dayLabel: new RegExp(
      String.raw`(?:^|(?<=[.!] ))(?<first>${HOLIDAY})(?:,? (?:(?:and|&) )?(?<second>${HOLIDAY}))? ?[-\u2013\u2014] ?(?:\((?<weekday1>${WEEKDAY}),? (?<numeric1>${numericDay})(?:,? (?:(?:and|&) )?(?<numeric2>${numericDay}))?\)|\(?(?<weekday2>${WEEKDAY}),? (?<named>${calendarDay})\)?)(?<end>: ?|$)`,
      "giu",
    ),
    ownDate: new RegExp(String.raw`\b(?:${MONTH} \d|${HOLIDAY}\b|\d{1,2}/\d)`, "iu"),
    /** Days without service, each on its own bullet. */
    bulletedLoss: new RegExp(
      String.raw`(?<loss>(?<![\p{L}\d] )${noService}) on ?:\s*(?<days>(?:[-*\u2022]\s*${WEEKDAY},? ${calendarDay}(?: \(${HOLIDAY}\))?(?:\s+|$))+)`,
      "giu",
    ),
    bulletedDay: new RegExp(
      String.raw`(?<date>${WEEKDAY},? ${calendarDay})(?: \((?<holiday>${HOLIDAY})\))?`,
      "giu",
    ),
    /** Several days joined to one loss, where a month may cover more than one of them. */
    listedLoss: new RegExp(
      String.raw`^(?<loss>${noService}) on (?<days>${monthDay}(?:(?:,? (?:and |& |or )(?:on )?|, )(?:${monthDay}|\d{4}|\d{1,2}${ordinal})(?!\d))+)(?<end>[.!]?)$`,
      "iu",
    ),
    listedPart: new RegExp(
      String.raw`(?<year>\d{4})|(?:(?<month>${MONTH}) )?(?<date>\d{1,2})${ordinal}`,
      "giu",
    ),
    /** A year's closed days, under a heading that says no service runs on them. */
    closingCalendar:
      /^(?:\d{4} )?holiday clos(?:ings|ures)\b(?<about>[^\n.]{0,40})\bno (?:(?:bus|transit|public) ){0,2}service:?$/iu,
    closingRow: new RegExp(
      String.raw`^[\p{L}.,&' ]+ (?<first>\d{1,2}/\d{1,2}/\d{2}(?:\d{2})?)(?: (?:and|&) (?<second>\d{1,2}/\d{1,2}/\d{2}(?:\d{2})?))?$`,
      "iu",
    ),
    /** Offices, ticket windows and phone lines alone, which close without their buses. */
    desks: new RegExp(
      String.raw`^(?:on ${day}, )?${desk}(?:,? (?:and )?${desk}){0,3} will be closed(?: on ${day}(?:,? (?:(?:and|&) )?(?:on )?${day}){0,4})?$`,
      "iu",
    ),
    /** Advice, page furniture and moved stops, which state nothing about a closed day. */
    advice: new RegExp(
      [
        String.raw`plan your trip`,
        String.raw`view (?:the )?early closure schedule`,
        String.raw`(?:customers|passengers|riders) are encouraged to plan their trips in advance(?: and allow extra travel time)?(?: during the holiday season)?`,
        String.raw`for (?:route )?schedules and trip planning, visit \S+(?: or (?:call|contact) [\d -]+(?:, ${WEEKDAY} to ${WEEKDAY}, [\d:]+ ?[ap]\.?m(?:\.? to [\d:]+ ?[ap]\.?m)?)?)?`,
        String.raw`some vanpools may not operate(?:; call your vanpool driver for information)?`,
        String.raw`call [\d. -]+ with any questions(?: before the holiday)?`,
        String.raw`the post .+ appeared first on .+`,
        String.raw`due to the closure of (?:\p{L}+ ){1,3}(?:street|avenue|road|boulevard|drive)\b[^.;]*, the buses servicing [\p{L}\d ]+ will be relocating to .+`,
      ]
        .map((wording) => `^${wording}$`)
        .join("|"),
      "iu",
    ),
    /** An opening line that only says which holiday changes follow. */
    announcement: new RegExp(
      [
        String.raw`^please be advised of the following changes to (?<subject1>.+?) services? during the holiday season:?$`,
        String.raw`^(?<subject2>.+?)'s? schedules will be modified from ${calendarDay},? until ${calendarDay},? in celebration of the holiday season$`,
      ].join("|"),
      "iu",
    ),
    /** The days one agency's own schedule covers, each of them named. */
    operatingDays: new RegExp(
      String.raw`^(?:${MONTH} [\d ,\u2013-]+ )?(?<subject>.+?) will operate an? (?:\p{L}+ ){1,4}schedule on ${monthDay}(?:(?:,? and |, )(?:${monthDay}|\d{1,2}))+$`,
      "iu",
    ),
    /** What runs on the days just named. */
    operatingDetail:
      /^(?:- ?)?(?:routes operating: [\p{L}\d]{1,4}(?:(?:, and |,? and |, )[\p{L}\d]{1,4})*|bus service begins at [\d:]+ ?[ap]\.?m|last trips depart at [\d:]+ ?[ap]\.?m|paratransit service will operate during the same operating hours)$/iu,
    /** A sentence that opens with the one day it is about. */
    dayLead: new RegExp(
      String.raw`^on (?:(?<holiday>${HOLIDAY}), )?(?<day>(?:${WEEKDAY}, )?${calendarDay}), (?<rest>.+)$`,
      "iu",
    ),
    /** Losses that a sentence about one day's early end leads to. */
    endingDetail:
      /^(?:trips that start before [\d:]+ ?[ap]\.?m\.? will be completed|(?:\p{L}+ ){1,3}will end service at [\d:]+ ?[ap]\.?m|routes? [\p{L}\d]{1,4}(?:-\p{L}+)?(?:(?:, and |,? and |, )[\p{L}\d]{1,4})*,? will not (?:operate|run|be in service))$/iu,
    bullet: /^\s*[-*\u2022] /u,
    /** A Spanish copy of one closed day, in a feed that may drop accented letters. */
    spanishDay:
      /^[\p{L} ]{4,30} - \((?:lunes|martes|miercoles|jueves|viernes|sabado|domingo) (?<date>\d{1,2})\/(?<month>\d{1,2})\): no habra? servicio(?: de (?<subject>[\p{L} ]+))?$/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;
const wording = () => (compiled ??= compile());

/** A sentence with the day it is about. */
export const onDay = (day: string, sentence: string) =>
  `On ${day}, ${sentence.replace(/^No\b/u, "no")}`;

/** The month and day a holiday's name states, undefined for one that moves each year. */
export function holidayDate(name: string): string | undefined {
  const text = key(name).replace("'", "");
  if (/^(?:christmas|xmas)/u.test(text)) return text.endsWith("eve") ? "12-24" : "12-25";
  if (text === "boxing day") return "12-26";
  if (text.startsWith("new year")) return text.endsWith("eve") ? "12-31" : "01-01";
  return undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthDay = (month: number, date: number) =>
  `${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
const monthName = (month: number) =>
  new Date(Date.UTC(2000, month - 1, 1)).toLocaleDateString("en-US", {
    month: "long",
    timeZone: "UTC",
  });

/** A numeric day spelled out, when it is the day its holiday names. */
function spelledDay(numeric: string, holiday: string): string | undefined {
  const [month, date, year] = numeric.split("/").map(Number);
  if (holidayDate(holiday) !== monthDay(month!, date!)) return undefined;
  const calendarYear = year === undefined ? "" : `, ${year < 100 ? 2000 + year : year}`;
  return `${monthName(month!)} ${date}${calendarYear}`;
}

/** True when a named date is the day its holiday falls on, or the holiday moves each year. */
function isHolidaysOwn(named: string, holiday: string): boolean {
  const [, month, date] = /^([a-z]{3})[a-z]* (\d{1,2})/iu.exec(named)!;
  const stated = holidayDate(holiday);
  return !stated || stated === monthDay(MONTHS.indexOf(month!.toLowerCase()) + 1, Number(date));
}

/**
 * Gives what follows a label such as "Christmas Day - (Friday 12/25):" the day it names. A label
 * alone on its line becomes a date heading. One whose holiday and date differ stays as it is.
 */
export function withoutDayLabels(text: string): string {
  const { dayLabel, ownDate } = wording();
  return text
    .replace(/[\u2018\u2019]/gu, "'")
    .split(/\r?\n/u)
    .flatMap((line) => {
      const labels = [...line.matchAll(dayLabel)].flatMap((match) => {
        const { first, second, weekday1, numeric1, numeric2, weekday2, named, end } = match.groups!;
        const days = named
          ? !second && isHolidaysOwn(named, first!) && `${weekday2}, ${named}`
          : numeric2
            ? second &&
              [spelledDay(numeric1!, first!), spelledDay(numeric2, second)].every(Boolean) &&
              `${spelledDay(numeric1!, first!)} and ${spelledDay(numeric2, second)}`
            : !second &&
              spelledDay(numeric1!, first!) &&
              `${weekday1}, ${spelledDay(numeric1!, first!)}`;
        return days ? [{ at: match.index, to: match.index + match[0].length, days, end }] : [];
      });
      if (labels.length === 0) return [line];
      const lead = line.slice(0, labels[0]!.at).trim();
      return [
        ...(lead ? [lead] : []),
        ...labels.flatMap(({ to, days }, index) => {
          const rest = line.slice(to, labels[index + 1]?.at).trim();
          if (!rest) return [days];
          return sentencesOf(rest).map((sentence, position) =>
            position > 0 && ownDate.test(sentence) ? sentence : onDay(days, sentence),
          );
        }),
      ];
    })
    .join("\n");
}

/** Gives each bulleted day without service its own sentence. */
export function withoutBulletedLosses(text: string): string {
  const { bulletedLoss, bulletedDay } = wording();
  return text.replace(bulletedLoss, (...match) => {
    const { loss, days } = match.at(-1) as { loss: string; days: string };
    const [whole, at] = [match[0], match.at(-3) as number];
    // Wording joined to the last day may bound it.
    if (
      !/^(?:$|[\r\n]|(?!(?:After|Before|Except|From|If|Only|Unless|Until)\b)\p{Lu})/u.test(
        text.slice(at + whole.length),
      )
    )
      return whole;
    const sentences = [...days.matchAll(bulletedDay)].map(
      ({ groups }) => `${loss} on ${groups!.holiday ? `${groups!.holiday}, ` : ""}${groups!.date}.`,
    );
    return `\n${sentences.join("\n")}\n`;
  });
}

/** Gives each day of "No service on Dec. 25 & 26, 2026, and on Jan. 1, 2027" its own sentence. */
export function splitListedLoss(sentence: string): readonly string[] {
  const { listedLoss, listedPart } = wording();
  const { loss, days, end } = listedLoss.exec(sentence)?.groups ?? {};
  if (!days) return [sentence];
  const listed: { month: string; date: string; year?: string }[] = [];
  let undatedFrom = 0;
  for (const { groups } of days.matchAll(listedPart)) {
    const { month, date, year } = groups!;
    if (date) listed.push({ month: month ?? listed.at(-1)!.month, date });
    // A year covers each day before it that has none.
    else for (; undatedFrom < listed.length; undatedFrom++) listed[undatedFrom]!.year = year;
  }
  // Two whole dates read as they stand.
  if (listed.length === 2 && days.match(new RegExp(MONTH, "giu"))!.length === 2) return [sentence];
  return listed.map(
    ({ month, date, year }) => `${loss} on ${month} ${date}${year ? `, ${year}` : ""}${end || "."}`,
  );
}

/** Reads a year's list of closed days, whose rows give each one a numeric date. */
export function closingCalendar(title: string, text: string): string | undefined {
  const { closingCalendar: heading, closingRow } = wording();
  const lines = text
    .split(/\r?\n/u)
    .map(plain)
    .filter((line) => line && !/^\[[^\]]*\]\([^)]*\)$/u.test(line));
  if (key(lines[0]) === key(title)) lines.shift();
  const about = heading.exec(plain(title))?.groups?.about;
  if (
    about === undefined ||
    /\b(?:routes?|lines?|stations?|stops?|offices?|except)\b/iu.test(about)
  )
    return undefined;
  const rows = lines.map((line) => closingRow.exec(line)?.groups);
  if (rows.length === 0 || rows.includes(undefined)) return undefined;
  const days = rows.flatMap((row) => [row!.first!, ...(row!.second ? [row!.second] : [])]);
  const dates = days.map((day) => day.split("/").map(Number) as [number, number, number]);
  // A number above 12 shows that the month comes first.
  if (dates.some(([month]) => month > 12) || !dates.some(([, date]) => date > 12)) return undefined;
  return dates
    .map(
      ([month, date, year]) =>
        `No service on ${monthName(month)} ${date}, ${year < 100 ? 2000 + year : year}.`,
    )
    .join("\n");
}

/**
 * Gives the bullets under a line about one day that day, and the losses that follow its first
 * sentence. Any other wording after that sentence may be about every day of the notice.
 */
export function withoutDayDetails(text: string): string {
  const { dayLead, ownDate, endingDetail, bullet } = wording();
  let day: string | undefined;
  return text
    .split(/\r?\n/u)
    .flatMap((line) => {
      if (day && bullet.test(line))
        return sentencesOf(line.replace(bullet, "")).map((sentence) =>
          ownDate.test(sentence) ? sentence : onDay(day!, sentence),
        );
      const [first = "", ...rest] = sentencesOf(line);
      const lead = dayLead.exec(first)?.groups;
      day =
        lead &&
        !ownDate.test(lead.rest!) &&
        (!lead.holiday || isHolidaysOwn(withoutWeekday(lead.day!), lead.holiday))
          ? lead.day
          : undefined;
      if (!day) return [line];
      return [first, ...rest].map((sentence) =>
        endingDetail.test(bareOf(sentence)) ? onDay(day!, sentence) : sentence,
      );
    })
    .join("\n");
}

const withoutWeekday = (day: string) => day.replace(/^\p{L}+, /u, "");
const bareOf = (sentence: string) => plain(sentence).replace(/[.!]$/u, "");

/** True for a sentence about desks and phone lines alone, or that only gives advice. */
export const isBesideService = (sentence: string): boolean =>
  wording().desks.test(bareOf(sentence)) || wording().advice.test(bareOf(sentence));

/** Whose holiday changes an opening line introduces. */
export function announcedAgency(sentence: string): string | undefined {
  const { subject1, subject2 } = wording().announcement.exec(bareOf(sentence))?.groups ?? {};
  return subject1 ?? subject2;
}

/** The agency and closed day a Spanish copy names, as month and day. */
export function spanishClosedDay(sentence: string) {
  const text = bareOf(sentence).normalize("NFD").replace(/\p{M}/gu, "");
  const { date, month, subject } = wording().spanishDay.exec(text)?.groups ?? {};
  return date && month ? { day: monthDay(Number(month), Number(date)), subject } : undefined;
}

export const operatingDaysAgency = (sentence: string) =>
  wording().operatingDays.exec(bareOf(sentence))?.groups?.subject;
export const isOperatingDetail = (sentence: string) =>
  wording().operatingDetail.test(bareOf(sentence));
