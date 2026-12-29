import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { GatedPattern } from "./gatedPattern";
import { periodsForAlert, type AlertPeriod } from "./periods";
import { PLACEHOLDER_ALERT_TITLE } from "./placeholderTitle";
import {
  calendarCaption,
  DAY,
  readableDate,
  zonedFormatter,
  zonedPeriod,
} from "./publishedImpactPeriod";
import { alertEffectName } from "./rules";

/** One dated sentence of a notice, with the whole notice kept for riders. */
export type DatedPart = GenericAlert & {
  readonly noticeText?: string;
  /** A day the notice says has no service at all. */
  readonly statedClosure?: true;
  /**
   * What a notice still loses today beside its closed days, each of which was read with certainty
   * and has a part of its own. Empty when it loses nothing else.
   */
  readonly lossLeft?: string;
  /**
   * Beside its closed days, the notice says that service is reduced or shorter today or later, or
   * loses a route or trip today.
   */
  readonly changeLeft?: boolean;
  /** Every other day it is about has passed, and nothing in it holds on any day. */
  readonly isOver?: boolean;
};

/** The only holidays whose name alone states a date, as month index and day. */
const FIXED_HOLIDAYS: Readonly<Record<string, readonly [month: number, day: number]>> = {
  "christmas eve": [11, 24],
  "christmas day": [11, 25],
  "new years eve": [11, 31],
  "new years day": [0, 1],
  navidad: [11, 25],
  "ano nuevo": [0, 1],
};
export const FIXED_HOLIDAY = String.raw`(?:christmas|new year'?s) (?:eve|day)`;
export const HOLIDAY = String.raw`(?:${FIXED_HOLIDAY}|christmas|new year'?s|thanksgiving(?: day)?|independence day|memorial day|labou?r day|martin luther king(?: jr)? day|mlk day|presidents'? day|juneteenth|veterans day|easter(?: sunday| monday)?|good friday|boxing day|canada day|victoria day)`;
export const WEEKDAY = String.raw`(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)`;
export const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const SPANISH_WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const SPANISH_MONTHS: Readonly<Record<string, string>> = {
  enero: "jan",
  febrero: "feb",
  marzo: "mar",
  abril: "apr",
  mayo: "may",
  junio: "jun",
  julio: "jul",
  agosto: "aug",
  septiembre: "sep",
  octubre: "oct",
  noviembre: "nov",
  diciembre: "dec",
};
/** A named holiday further off than this may be last year's notice. */
export const NEAR = 45 * DAY;
/** A notice in force for less than this has seen each holiday once at most. */
const SAME_SEASON = 180 * DAY;

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const date = (n: number) =>
    String.raw`(?:(?<weekday${n}>${WEEKDAY}),? )?(?<month${n}>${MONTH}) (?<day${n}>\d{1,2})(?:st|nd|rd|th)?(?:,? (?<year${n}>\d{4}))?`;
  // A matching holiday beside a numeric date shows which number is the month.
  const numeric = (n: number) =>
    String.raw`(?<numericHoliday${n}>${FIXED_HOLIDAY})(?:,? (?<numericWeekday${n}>${WEEKDAY}))?(?:,? | ?\( ?)(?<numericMonth${n}>\d{1,2})/(?<numericDay${n}>\d{1,2})/(?<numericYear${n}>\d{4}|\d{2})(?: ?\))?`;
  const day = (n: number) =>
    String.raw`(?:(?:(?<holiday${n}>${HOLIDAY})(?:,? | ?\( ?))?${date(n)}(?: ?\))?(?: \((?<after${n}>${FIXED_HOLIDAY})\))?|${numeric(n)}|(?<named${n}>${FIXED_HOLIDAY}))`;
  const when = String.raw`(?:on )?${day(1)}(?:,? (?:and|&) (?:on )?${day(2)})?`;
  const why = String.raw`(?:,? (?:for|in observance of|in recognition of|in honou?r of) (?:the )?${HOLIDAY}(?: holiday)?)?`;
  // A word that bounds or widens a date in the subject leaves the sentence unread.
  const subject = String.raw`(?:(?!(?:until|through|thru|from|after|before|starting|beginning|effective|since|except|unless|currently|now|today|also|while|no|not)\b)[\p{L}\p{N}&'/-]+ ){1,6}`;
  const loss = String.raw`(?:(?:there (?:will be|is|are) )?no (?:(?:regular|bus|transit|public) ){0,2}services?|${subject}will not (?:be )?(?:operate|run|operating|running))`;
  const change = String.raw`${subject}will (?:be )?(?:operate|run|follow|operating|running|following) (?:on )?(?:an? |its |the )?(?:(?:regular|modified|reduced|limited) )?(?:saturday|sunday|weekend|holiday|modified|reduced|limited)(?: level)? (?:service|schedule|hours)`;
  const startsWithDay = new RegExp(`^(?:on |${WEEKDAY}|${MONTH}|${HOLIDAY})`, "iu");
  const statesDay = /\d|christmas|new year/iu;
  const sentence = (needs: RegExp, core: string) => [
    new GatedPattern([needs, startsWithDay], `^${when}, (?<core>${core})${why}$`, "iu"),
    new GatedPattern([needs, statesDay], `^(?<core>${core}),? ${when}${why}$`, "iu"),
  ];
  // What runs again is the usual service. A reduced one would be a change, so it stays unread.
  const usualSchedule = String.raw`(?:,? (?:on|with|under) (?:(?:an?|the|our|its) )?(?:(?:regular|normal|usual) )?(?:(?:${WEEKDAY}|weekday|weekend) )?(?:service )?schedule)?`;
  // Wider wording, where the words that name what stops are checked against the agency.
  const eitherDay = (joins: string) =>
    String.raw`(?:on )?${day(1)}(?:,? (?:${joins}) (?:on )?${day(2)})?`;
  const reason = String.raw`(?:,? (?:for|to observe|in observance of|in recognition of|in honou?r of) (?:the )?(?:${HOLIDAY}|new year|holiday)(?: (?:and|&) ${HOLIDAY})?(?: holidays?)?|,? so (?:that )?(?:our|its|all) employees(?: (?!(?:except|but|unless|until|only)\b)[\p{L}'-]+)+)?`;
  const closure = (needs: RegExp, core: string, joins: string) => [
    new GatedPattern(
      [needs, startsWithDay],
      `^${eitherDay(joins)},? (?<core>${core})${reason}$`,
      "iu",
    ),
    new GatedPattern([needs, statesDay], `^(?<core>${core}),? ${eitherDay(joins)}${reason}$`, "iu"),
  ];
  // Long enough for an agency named together with another.
  const named = subject.replace("]+ )", "]+,? )").replace("{1,6}", "{1,9}");
  const lostService = String.raw`(?:(?:there (?:will be|is|are) )?no (?:[\p{L}&'-]+,? ){0,6}services?(?: (?:at all|in operation|will (?:operate|run)))?|${named}will not (?:(?:be )?(?:operate|run|operating|running)|(?:operate|provide) (?:(?:bus|transit|public) )?service))`;
  const closedAgency = String.raw`(?:we(?: are|'re| will be) (?:only )?closed(?: only)?|${named}(?:(?:will be|is|are) )?closed)`;
  const spanishDay = (n: number) =>
    String.raw`(?:el )?(?:(?:dia de )?(?<holiday${n}>navidad|ano nuevo)(?:,? | ?\( ?))?(?:(?<weekday${n}>${SPANISH_WEEKDAYS.join("|")}),? )?(?<day${n}>\d{1,2}) de (?<month${n}>${Object.keys(SPANISH_MONTHS).join("|")})(?: del? (?<year${n}>\d{4}))?(?: ?\))?`;
  const office = String.raw`(?:customer (?:service|care)|administrati(?:ve|on)|business) (?:cent(?:er|re)s?|offices?|counters?)`;
  const needsLoss = /\bno .*service|\bwill not (?:be )?(?:operat|run|provide)/iu;
  const needsClosed = /\bclosed\b/iu;
  return {
    loss: [
      ...sentence(needsLoss, loss),
      new GatedPattern(
        /^in observance of /iu,
        `^in observance of (?:the )?(?<observed>(?<named1>${FIXED_HOLIDAY}))(?: holiday)?, (?<core>${loss})$`,
        "iu",
      ),
    ],
    change: sentence(/\bwill (?:be )?(?:operat|run|follow)/iu, change),
    /** Never splits a notice, as only an added part reads it. */
    closed: [
      ...closure(needsLoss, lostService, "and|&|or"),
      ...closure(needsClosed, closedAgency, "and|&"),
      // The observed holiday shows which number is the month.
      new GatedPattern(
        / to observe /iu,
        String.raw`^(?<core>${closedAgency}) to observe (?<numericHoliday1>christmas|new year'?s)(?: day)?,? (?:on )?(?<numericMonth1>\d{1,2})/(?<numericDay1>\d{1,2})/(?<numericYear1>\d{4}|\d{2})$`,
        "iu",
      ),
      new GatedPattern(
        /^we will be .* and closed /iu,
        String.raw`^(?<core>we will be (?:running|operating)) [^.,;]+ on ${FIXED_HOLIDAY} and closed (?:on )?${day(1)}$`,
        "iu",
      ),
    ],
    resume: [
      new GatedPattern(
        /\bservice (?:will )?resumes? /iu,
        String.raw`^(?:(?:regular|normal|full) )?(?:bus )?service (?:will )?resumes? ${when}${usualSchedule}$`,
        "iu",
      ),
    ],
    /** Matched without accents. */
    spanishLoss: [
      new GatedPattern(
        /^no habra servicio /iu,
        String.raw`^no habra servicio(?: de (?:autobus(?:es)?|transporte|transito))? ${spanishDay(1)}(?:,? (?:y|ni) ${spanishDay(2)})?$`,
        "iu",
      ),
      new GatedPattern(
        / no habra servicio\b/iu,
        String.raw`^${spanishDay(1)}(?:,? y ${spanishDay(2)})?,? no habra servicio(?: de (?:autobus(?:es)?|transporte|transito))?(?: y las oficinas administrativas estaran cerradas)?$`,
        "iu",
      ),
    ],
    courtesy:
      /^(?:please plan (?:your trips? |ahead ?)?(?:accordingly)?|thank you for riding [\p{L} ]+|we apologi[sz]e for any inconvenience|https?:\/\/\S+|\d{3}[.-]\d{3}[.-]\d{4})$/iu,
    // Offices alone. An agency's name must end in a word that can't be its vehicles or stops.
    office: new GatedPattern(
      / will be closed$/iu,
      String.raw`^(?:all |the |our ){0,2}(?:(?:(?!(?:and|or|bus(?:es)?|trains?|routes?|services?|lines?|stops?|stations?|terminals?)\b)[\p{L}'-]+ ){1,3}(?:transit|transportation) )?${office}(?: and (?:the |our )?${office})? will be closed$`,
      "iu",
    ),
    title: new RegExp(
      String.raw`^(?:(?:${HOLIDAY}|new year|holidays?|services?|schedules?|hours|changes?|impacts|takes(?: a)?|honou?rs?|4th|alert|20\d{2}|transit|bus|and|&|for|the|on|notice|update|reminder|${date(1)})(?:[ ,:!\u2013\u2014-]+|$))+$`,
      "iu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

export const plain = (text: string) =>
  text
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
export const key = (text: string | undefined) => plain(text ?? "").toLowerCase();

export function sentencesOf(text: string): string[] {
  return (
    text
      // An abbreviation's full stop ends no sentence.
      .replace(new RegExp(String.raw`\b(${WEEKDAY}|${MONTH}|jr)\.(?=,?[ \t])`, "giu"), "$1")
      // A sign-off phone number stands apart, with or without a full stop before it.
      .split(/(?<=[.!])\s+|[\r\n]+|\s+(?=\d{3}[.-]\d{3}[.-]\d{4}\.?\s*$)/u)
      .map((sentence) => plain(sentence))
      .filter(Boolean)
  );
}

const KINDS = ["loss", "change", "resume", "spanishLoss"] as const;
type Kind = (typeof KINDS)[number] | "closed";
interface DatedSentence {
  readonly kind: Kind;
  readonly text: string;
  /** The words that state the impact, without its days. */
  readonly core?: string;
  /** One or two calendar days as UTC midnights, in order. */
  readonly days: readonly number[];
}

type Groups = Readonly<Record<string, string | undefined>>;
const unaccented = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");
const fixedHoliday = (name: string) =>
  FIXED_HOLIDAYS[unaccented(name).toLowerCase().replace("'", "")];

/** The holiday's first occurrence from the reference on, undefined when it is not near. */
function nextHoliday(name: string, reference: number): number | undefined {
  const [month, date] = fixedHoliday(name)!;
  const year = new Date(reference).getUTCFullYear();
  const next = [year, year + 1]
    .map((candidate) => Date.UTC(candidate, month, date))
    .find((day) => day >= reference)!;
  return next - reference <= NEAR ? next : undefined;
}

/** True when a sentence names no weekday, or the one its date falls on. */
function fitsWeekday(named: string | undefined, day: number): boolean {
  const weekday = named?.toLowerCase();
  const index = new Date(day).getUTCDay();
  return !weekday || weekday.startsWith(WEEKDAYS[index]!) || weekday === SPANISH_WEEKDAYS[index];
}

/** The first of two named holidays once it has passed, so the second is still read on its day. */
function holidayJustBefore(groups: Groups, notice: Publication): number | undefined {
  const [name, second] = [groups.named1, groups.named2 && readDay(groups, 2, notice)];
  if (!name || !second) return undefined;
  const [month, date] = fixedHoliday(name)!;
  const year = new Date(second).getUTCFullYear();
  return [year, year - 1]
    .map((candidate) => Date.UTC(candidate, month, date))
    .find((day) => day < second && second - day <= 7 * DAY);
}

/** A day the sentence names, undefined when its date, weekday and holiday don't agree. */
function readDay(groups: Groups, n: number, notice: Publication): number | undefined {
  const named = groups[`named${n}`];
  if (named) return nextHoliday(named, notice.since) ?? nextHoliday(named, notice.updated);
  const numericHoliday = groups[`numericHoliday${n}`];
  if (numericHoliday) {
    const [month, date] = fixedHoliday(numericHoliday) ?? fixedHoliday(`${numericHoliday} day`)!;
    const year = Number(groups[`numericYear${n}`]);
    const day = Date.UTC(year < 100 ? 2000 + year : year, month, date);
    return month === Number(groups[`numericMonth${n}`]) - 1 &&
      date === Number(groups[`numericDay${n}`]) &&
      fitsWeekday(groups[`numericWeekday${n}`], day)
      ? day
      : undefined;
  }
  const [month, date, year] = [groups[`month${n}`]!, groups[`day${n}`], groups[`year${n}`]];
  const calendar = readableDate(() =>
    calendarCaption(
      `${SPANISH_MONTHS[month.toLowerCase()] ?? month.slice(0, 3)} ${date}${year ? `, ${year}` : ""}`,
      notice.updated,
    ),
  );
  if (!calendar) return undefined;
  const day = new Date(calendar.startsAt);
  if (!fitsWeekday(groups[`weekday${n}`], calendar.startsAt)) return undefined;
  // A holiday named before or after the date has to fall on it.
  const misnamed = [groups[`holiday${n}`], groups[`after${n}`]].some((name) => {
    const holiday = fixedHoliday(name ?? "");
    return holiday && (holiday[0] !== day.getUTCMonth() || holiday[1] !== day.getUTCDate());
  });
  if (misnamed) return undefined;
  return calendar.startsAt;
}

/** How long a notice without a start may already have been up. */
export const PAGE_AGE = 30 * DAY;

/** Decoders give a notice that states no start the time it was read, or none. */
export const hasPublishedStart = ({ startsAt, updatedAt }: GenericAlert) =>
  Boolean(startsAt) && startsAt !== updatedAt;

/** The local days, as UTC midnights, a notice came into force and was last updated. */
export interface Publication {
  readonly since: number;
  readonly updated: number;
}
export function publicationOf(alert: GenericAlert, timeZone: string): Publication {
  const { updatedAt } = alert;
  const updated = localDate(updatedAt, timeZone);
  // A holiday only named may be the one just past.
  const startsAt = hasPublishedStart(alert) ? alert.startsAt : updatedAt - PAGE_AGE;
  // Some feeds restamp a notice on every read, so its start tells which holiday it means.
  const isRecent =
    startsAt !== undefined && startsAt <= updatedAt && updatedAt - startsAt < SAME_SEASON;
  return { since: isRecent ? localDate(startsAt, timeZone) : updated, updated };
}

/** Undefined when the sentence states no day, a wrong weekday or anything else. */
export function readSentence(
  text: string,
  notice: Publication,
  kinds: readonly Kind[] = KINDS,
): DatedSentence | "harmless" | undefined {
  compiled ??= compile();
  const bare = text.replace(/[.!]$/u, "").normalize("NFC");
  if (compiled.courtesy.test(bare) || compiled.office.test(bare)) return "harmless";
  for (const kind of kinds) {
    for (const pattern of compiled[kind]) {
      const groups: Groups | undefined = pattern.exec(
        kind === "spanishLoss" ? unaccented(bare) : bare,
      )?.groups;
      if (!groups) continue;
      const first =
        readDay(groups, 1, notice) ??
        (kind === "closed" ? holidayJustBefore(groups, notice) : undefined);
      if (first === undefined) return undefined;
      // A holiday on a weekend may be observed on another day.
      if (groups.observed && [0, 6].includes(new Date(first).getUTCDay())) return undefined;
      if (!groups.named2 && !groups.month2 && !groups.numericHoliday2)
        return { kind, text, core: groups.core, days: [first] };
      const second = readDay(groups, 2, notice);
      return second !== undefined && second > first
        ? { kind, text, core: groups.core, days: [first, second] }
        : undefined;
    }
  }
  return undefined;
}

const SPLIT_EFFECTS = new Set([
  "UNKNOWN_EFFECT",
  "OTHER_EFFECT",
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "MODIFIED_SERVICE",
]);

/**
 * Gives each day the notice names its own part. Every sentence must read plainly, or the
 * notice stays whole on its feed times, so nothing current is ever put off.
 */
export function splitDatedSentences(alert: GenericAlert, timeZone: string): readonly DatedPart[] {
  const parts = readableParts(alert, timeZone);
  return parts ?? [alert];
}

/** Built on first use, as module evaluation must stay cheap. */
function compileHolidays() {
  // "Christmas" is the day itself only where nothing after it, such as "week", makes it more or less.
  const bare = String.raw`(?:the )?(?<name>christmas|x-?mas|new year['\u2019]?s|new year(?= holidays?\b))(?: day)?(?: holidays?)?(?=\s*(?:$|[,:;!)/&]|[-\u2013\u2014] )| (?:and|or|due|so|because|as|while|but)\b)`;
  const observed = String.raw`(?:for|during|observing|to observe|in (?:observance|recognition|celebration|honou?r) of)`;
  const day = String.raw`(?:Christmas|New Year's) Day\b`;
  return {
    states: /\b(?:no|not|closed|suspen\w+|cancell?ed)\b|n['\u2019]t\b/iu,
    otherDay: new RegExp(
      String.raw`\b(?:${WEEKDAY}|${MONTH}\.? \d{1,2}|\d{1,2}(?:st|nd|rd|th)|\d{1,2}/\d{1,2})\b`,
      "iu",
    ),
    ownDate: new RegExp(
      String.raw`\b(christmas|new year['\u2019]?s)(?=,? \(?(?:${WEEKDAY},? )?(?:dec(?:ember|\.)? 25|jan(?:uary|\.)? 1)\b)`,
      "giu",
    ),
    bare: new RegExp(
      String.raw`(?<=^\s*|[,:;/&] ?|\b(?:on|for|and|or|this|observe|observing|of|during|through|until|closed|services?|run|operate) )${bare}`,
      "giu",
    ),
    observed: new RegExp(
      String.raw`(?<=\b(?:closed|cancell?ed|suspended|services?|buses|run|running|operate|operating) )${observed} (?=${day})`,
      "gu",
    ),
    joined: new RegExp(String.raw`(?<=${day}) ?/ ?(?=${day})`, "gu"),
    label: new RegExp(
      String.raw`^(?<day>${day}) ?[-:\u2013\u2014] ?(?<loss>no (?:[a-z]+ )?service)(?=[.!]?$)`,
      "iu",
    ),
  };
}
let holidays: ReturnType<typeof compileHolidays> | undefined;
const NAMES_HOLIDAY = /christmas|x-?mas|new year/iu;

/** Gives a holiday its full name where a sentence says nothing runs "on Christmas" and no date. */
export function withHolidayNames(text: string): string {
  if (!NAMES_HOLIDAY.test(text)) return text;
  holidays ??= compileHolidays();
  const { states, otherDay, ownDate, bare, observed, joined, label } = holidays;
  return text
    .replace(/[^.!\n]+/gu, (sentence) => {
      if (!NAMES_HOLIDAY.test(sentence) || !states.test(sentence)) return sentence;
      if (otherDay.test(sentence)) return sentence.replace(ownDate, "$1 Day");
      return sentence
        .replace(bare, (_, name: string) =>
          /^n/iu.test(name) ? "New Year's Day" : "Christmas Day",
        )
        .replace(joined, " and ")
        .replace(observed, "on ");
    })
    .replace(label, "$<loss> on $<day>");
}

let joinedYear: RegExp | undefined;
/** Spells out dates that operators run together. */
export const withPlainDates = (text: string): string =>
  text
    // "New Year s Day", from a feed that drops the apostrophe
    .replace(/\b(new year) s\b/giu, "$1's")
    // "resumes the day after each holiday, on December 26", where "each" would read as every day
    .replace(/(\bresumes?) the day after each holiday, (?=on )/giu, "$1 ")
    // "December 25,2026"
    .replace(
      (joinedYear ??= new RegExp(String.raw`\b(${MONTH}\.? \d{1,2}),(?=20\d{2}\b)`, "giu")),
      "$1, ",
    )
    // "Christmas & New Year's Days", and "Day" too, as only the eve would leave Christmas unclear
    .replace(
      /\b(christmas) (and|&) (new year['\u2019]?s) (?:(day|eve)s|(day))\b/giu,
      "$1 $4$5 $2 $3 $4$5",
    )
    // "the Eves of Christmas & New Year's"
    .replace(
      /\b(?:the )?eves of (christmas) (and|&) (new year['\u2019]?s)\b(?! (?:day|eve))/giu,
      "$1 Eve $2 $3 Eve",
    );

/** The notice's text, undefined when it states its own impact or more than the text read here. */
export function readableText(
  alert: GenericAlert,
  /** For a reader of one sentence alone, which no other language's copy can widen. */
  ignoresTranslations = false,
): string | undefined {
  const effect = alertEffectName(alert.effect);
  if (alert.impactPeriods?.length || alert.raisingEffects?.length) return undefined;
  if (effect && !SPLIT_EFFECTS.has(effect)) return undefined;
  // Another language or a spoken copy may say more than the sentences read here.
  const known = new Set([key(alert.title), key(alert.description)]);
  if (
    !ignoresTranslations &&
    alert.sourceTranslations?.some((translation) => !known.has(key(translation.text)))
  )
    return undefined;
  return withHolidayNames(withPlainDates(alert.description?.trim() || alert.title));
}

/** True when a title only labels a holiday notice, so it says nothing of its own. */
export function isHolidayLabel(title: string): boolean {
  compiled ??= compile();
  return title === PLACEHOLDER_ALERT_TITLE || compiled.title.test(plain(title));
}

/** The local day within the feed's own times, undefined when they don't reach it. */
export function dayPeriod(alert: GenericAlert, day: number, timeZone: string) {
  const period = readableDate(() => zonedPeriod({ startsAt: day, endsAt: day + DAY }, timeZone));
  // No past day would reach a start that is only the reading's time.
  const published: readonly AlertPeriod[] =
    alert.activePeriods?.length || hasPublishedStart(alert)
      ? periodsForAlert(alert)
      : [{ endsAt: alert.endsAt }];
  return period &&
    published.some(
      ({ startsAt, endsAt }) =>
        (startsAt ?? -Infinity) < period.endsAt && (endsAt ?? Infinity) > period.startsAt,
    )
    ? period
    : undefined;
}

export const partId = (id: string, day: number) =>
  `${id}#date-${new Date(day).toISOString().slice(0, 10)}`;
/** Whether an alert is one day of a notice, as other alerts also list the copies they merged. */
export const isPartId = (id: string) => /#date-\d{4}-\d{2}-\d{2}$/u.test(id);

function readableParts(alert: GenericAlert, timeZone: string): readonly DatedPart[] | undefined {
  const effect = alertEffectName(alert.effect);
  const text = readableText(alert);
  if (text === undefined) return undefined;

  const publication = publicationOf(alert, timeZone);
  // Some feeds carry a notice's text twice.
  const sentences = new Map(
    sentencesOf(text).map((sentence) => [key(sentence).replace(/[.!]$/u, ""), sentence]),
  );
  const read = [...sentences.values()].map((sentence) => readSentence(sentence, publication));
  if (read.includes(undefined)) return undefined;
  const dated = read.filter((sentence) => typeof sentence === "object");
  const daysOf = (...kinds: readonly DatedSentence["kind"][]) =>
    dated.filter(({ kind }) => kinds.includes(kind)).flatMap(({ days }) => days);
  const impactDays = daysOf("loss", "change");
  if (impactDays.length === 0 || new Set(impactDays).size !== impactDays.length) return undefined;
  const lossDays = new Set(daysOf("loss"));
  // A later return implies unstated days without service.
  if (daysOf("resume").some((day) => day !== Math.max(...impactDays) + DAY)) return undefined;
  // A Spanish copy that names other days may say more.
  const spanishDays = new Set(daysOf("spanishLoss"));
  if (
    spanishDays.size > 0 &&
    (spanishDays.size !== lossDays.size || [...spanishDays].some((day) => !lossDays.has(day)))
  )
    return undefined;

  // Some boards cut the text short to make the title.
  const heading = withHolidayNames(alert.title);
  const titleIsText = key(text).startsWith(key(heading));
  if (!titleIsText && !isHolidayLabel(alert.title)) {
    const title = readSentence(plain(heading), publication);
    const isRestated =
      typeof title === "object" &&
      title.kind === "loss" &&
      title.days.every((day) => lossDays.has(day));
    if (!isRestated) return undefined;
  }

  const parts: DatedPart[] = [];
  const impacts = dated.flatMap(({ kind, text: sentence, days }) =>
    kind === "loss" || kind === "change" ? days.map((day) => ({ kind, sentence, day })) : [],
  );
  for (const { kind, sentence, day } of impacts) {
    const period = dayPeriod(alert, day, timeZone);
    // A day outside the feed's own period contradicts it.
    if (!period) return undefined;
    parts.push({
      ...alert,
      id: partId(alert.id, day),
      // The whole notice is still published, so a push sent for it is still held.
      copyIds: [...new Set([alert.id, ...(alert.copyIds ?? [])])],
      title: titleIsText ? sentence : alert.title,
      description: sentence,
      noticeText: text,
      sourceTranslations: undefined,
      // The notice's own effect may describe its other day; one spelling lets copies merge.
      effect: kind === "change" && effect !== "MODIFIED_SERVICE" ? "REDUCED_SERVICE" : effect,
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      activePeriods: [period],
      impactPeriods: [period],
    });
  }
  return parts;
}

export function localDate(timestamp: number, timeZone: string): number {
  const parts = zonedFormatter(timeZone).formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}
