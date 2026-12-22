import { localDate } from "~/domain/alerts/datedSentences";
import { calendarCaption, DAY, readableDate } from "~/domain/alerts/publishedImpactPeriod";

/** Calendar days as UTC midnights, both inclusive. */
export interface StatedDays {
  readonly first: number;
  readonly last: number;
}
interface Mention extends StatedDays {
  readonly kind: "worded" | "slashed" | "holiday";
  readonly hasYear: boolean;
}

// Text is lower-cased with ASCII dashes, so the Rust twin shares every pattern below verbatim.
const DATE = "<";
const RANGE = ">";
const WEEKDAY =
  "((?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun),? ";
const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY_YEAR = "([0-9]{1,2})(?:st|nd|rd|th)?(?:,? ([0-9]{4}))?";
const JOIN = ",? ?(-|\\b(?:through|thru|to|until|till|and)\\b|&) ?";
const SLASHED = "([0-9]{1,2})/([0-9]{1,2})(?:/([0-9]{4}|[0-9]{2}))?";
const WORDED_DATE = new RegExp(
  `\\b(?:${WEEKDAY})?${MONTH} ?${DAY_YEAR}(?:${JOIN}(?:${WEEKDAY})?(?:${MONTH} ?)?${DAY_YEAR})?\\b`,
  "g",
);
const SLASHED_DATE = new RegExp(
  `\\b(?:${WEEKDAY})?${SLASHED}(?:${JOIN}(?:${WEEKDAY})?${SLASHED})?\\b`,
  "g",
);
const HOLIDAY = /\b(?:(christmas|new year'?s)(?: (eve|day))?|(independence day)|(juneteenth))\b/g;

const ABBREVIATION =
  /\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\./g;
const SENTENCE_END = /[.!?;|]+(?: +|$)/;
const EDGE = /^[ :,()"-]+|[ :,()"-]+$/g;
/** Wording that sounds like a present state or an open end but states neither. */
const HARMLESS =
  /\bcontinue (?:your|their) (?:trip|journey|travel|ride)s?\b|\bwill continue to (?:operate|run)(?: as (?:scheduled|normal|usual)| normally| regularly)?$|\b(?:is|are) (?:encouraged|advised|asked|reminded|urged|invited|welcome|requested)\b|\bif [a-z0-9' ]{1,30} (?:is|are) (?:available|needed|required|necessary|possible)\b|\bin (?:observance|recognition|celebration|honou?r) of(?: the)? <|\bduring (?:this|these|the) (?:times?|periods?|holidays?|dates|closures?|shutdowns?)\b/g;
const WEEKEND_SCHEDULE =
  /\b(?:a|an|the|its|on) (?:regular )?(?:saturday|sunday)(?:\/holiday)? (?:schedule|service)\b/g;
const OPENED_RANGE = /\b(?:from|between|starting|beginning)(?: on)? >/g;
/** Any other time, or wording that can stretch the notice beyond the days it names. */
const OTHER_TIME = [
  /\b(?:since|until|till|start(?:s|ed|ing)?|beg[aiu]n(?:s|ning)?|continu[a-z]*|ongoing|current(?:ly)?|now|today|tonight|tomorrow|yesterday|remain[a-z]*|still|already|longer|permanent(?:ly)?|indefinite(?:ly)?|further notice|extend[a-z]*|postpon[a-z]*|reschedul[a-z]*|re-?open[a-z]*|restor[a-z]*|launch[a-z]*|opened|end(?:s|ed|ing)?|expire[sd]?|onwards?|beyond|later|tbd|recently|during|days|weekdays|weekends|weeknights|weeks?|months?|evenings?|nights?|overnight|midnight)\b/,
  /\b(?:this|next|last|following|past|coming) (?:day|weekend|year|few|season|spring|summer|fall|autumn|winter)\b/,
  /\b(?:through|thru) (?:the )?(?:spring|summer|fall|autumn|winter|holidays?|season|new|early|mid|late|[0-9])/,
  /\breturn(?:s|ed|ing)? to (?:normal|regular|service)\b/,
  /\b[0-9]{1,2}(?::[0-9]{2})? ?[ap]\.?m\b|[0-9]:[0-9]{2}|[<>](?: ?[ap]\.?m\b|:[0-9])/,
  // A date this reader could not finish.
  /\b(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|\b(?:mar|may) [0-9]|\b(?:in|of|by|early|mid|late|this|next)[ -]may\b/,
  /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/,
  /\b20[2-9][0-9]\b|[0-9]\/[0-9]|\b[0-9]{1,2}-[0-9]{1,2}-[0-9]{2,4}\b|\bthe [0-9]{1,2}(?:st|nd|rd|th)\b/,
  /[<>],? ?(?:and|or|&|,|\+|\/|-|through|thru|to) ?(?:the )?[0-9]|[<>] ?(?:\/|(?:and|or|&|\+) ?[<>])/,
  /\b(?:by|before|after|from|to|than|past|of|through|thru)(?: the)?(?: end of)? ?[<>]/,
];
/** Dates of these are never when service changes. */
const ADMINISTRATIVE =
  /\b(?:comments?|deadlines?|sales?|sold|tickets?|fares?|passes|purchas[a-z]*|buy|book[a-z]*|reserv[a-z]*|refund[a-z]*|register|registration|apply|applications?|hearings?|meetings?|survey|feedback|propos[a-z]*|vote|updated?|posted|publish[a-z]*|issued|revised|effective|announc[a-z]*|hiring|events?|notif[a-z]*)\b/;
const SERVICE =
  /\b(?:service|trains?|bus(?:es)?|routes?|stations?|stops?|schedules?|trips?|rail|lines?|shuttles?|trolleys?|ferr(?:y|ies)|closures?|closed|detours?|operat[a-z]*|run|running)\b/;
const DISRUPTION =
  /\b(?:delay|disrupt|detour|suspen|cancel|annul|skip|bypass|relocat|substitut|shuttle|construction|repair|maintenance|terminat|crowd|weather|snow|flood|storm|strike|incident|accident|emergenc|police|problem|issue|expect|slow|damag|signal|outage|inoperable|unavailable)|\b(?:late|clos(?:e|ed|es|ing|ures?)|halt(?:s|ed|ing)?|stopped|out of (?:service|order)|broken|no|not|without|reduced|limited|modified|moved|changed|altered|adjusted|instead|via|hourly|replacement bus(?:es)?|bus(?:es)? replac[a-z]*|track ?work|short[ -]turn[a-z]*|single[ -]track[a-z]*|ice|icy|down)\b|n't\b/;
/** A title naming only a kind of change adds none to a body that dates every one. */
const GENERIC_TITLE =
  /^(?:(?:planned|scheduled|upcoming|temporary|holiday|service|station|stop|route|track|work|trackwork|maintenance|construction|closures?|disruptions?|suspensions?|cancellations?|detours?|changes?|alerts?|notices?|advisory|advisories)(?:[ :-]+|$))+$/;
const CLAUSE = /, | - |: | (?:and|but|while) /;
const CAUSE = /^(?:due to|because of|as a result of)\b/;
const RESUMED = /\bresum/;
const PRESENT =
  /\b(?:is|are|am|was|were|been|being|has|have|had)\b|\b(?:it|there|that|we|they|here|you)'(?:s|re|ve)\b/;
const STATE = /\b(?:is|are)\b/;
const SECOND_CLAUSE = /,|\b(?:and|but|or|while|although|with|will|which)\b/;
const FUTURE = /\b(?:will|won't)\b/;
const FUTURE_TWICE = /\b(?:will|won't)\b[ -~]*\b(?:will|won't)\b/;
/** A caption that gives the notice's whole period, such as `Effective: < - <`. */
const CAPTION = /^effective(?:: ?>|( until):? ?<)$/;
/** Checked against the caption's days, so these words add no other time. */
const CAPTION_BOUND = /\b(?:starting|beginning|until|through|thru)(?: on)? ([<>])/g;
const IMMEDIATE = /\bimmediate(?:ly)?\b/;
const TOMORROW = /\btomorrow\b/g;
const CHRISTMAS_EVENT = /\bchristmas (?:stroll|parade|market|festival|tree)\b/g;
const HOLIDAY_WEEKDAY = /\b(?:easter (?:sunday|monday)|good friday|black friday)\b/g;
/** A holiday this reader can't date. */
const UNDATED_HOLIDAY = /\b(?:thanksgiving|easter|eve)\b|[a-z'] day\b/;
/** A year left out must be near, and a stated one far in the past is likely a typing error. */
const NEAR = 90 * DAY;

const year = (text: string | undefined) =>
  text === undefined ? "" : `, ${text.length === 2 ? `20${text}` : text}`;
const onWeekday = (day: number, weekday: string | undefined) =>
  weekday === undefined ||
  ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(day).getUTCDay()] ===
    weekday.slice(0, 3);

/** One side of a range: weekday, month name or number, day and year. */
type Side = readonly [string | undefined, string | undefined, string, string | undefined];

function mention(
  kind: Mention["kind"],
  start: Side,
  join: string | undefined,
  end: Side | undefined,
  isBetween: boolean,
  reference: number,
): Mention | undefined {
  const name = (month: string) => {
    const index = Number(month) - 1;
    return Number.isNaN(index)
      ? month.slice(0, 3)
      : ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"][index];
  };
  const caption = ([, month, day, stated]: Side) =>
    `${month === undefined ? "" : `${name(month)} `}${day}${year(stated)}`;
  const period = readableDate(() =>
    calendarCaption(`${caption(start)}${end ? ` - ${caption(end)}` : ""}`, reference),
  );
  if (!period) return undefined;
  const days = { first: period.startsAt, last: period.endsAt - DAY };
  if (!onWeekday(days.first, start[0]) || (end && !onWeekday(days.last, end[0]))) return undefined;
  // "December 24 and 26" are two days, not three.
  const isList = join === "and" || join === "&";
  if (isList && !isBetween && days.last !== days.first + DAY) return undefined;
  return { kind, hasYear: start[3] !== undefined || end?.[3] !== undefined, ...days };
}

/** Replaces each date with a marker. Undefined when one is not a readable date. */
function readDates(
  sentence: string,
  reference: number,
): { text: string; mentions: Mention[] } | undefined {
  const mentions: (Mention | undefined)[] = [];
  const reader =
    (kind: Mention["kind"]) =>
    (match: string, ...rest: (string | number | undefined)[]) => {
      const groups = rest as (string | undefined)[];
      const isBetween = sentence.includes(`between ${match}`);
      const join = groups[4];
      mentions.push(
        mention(
          kind,
          groups.slice(0, 4) as unknown as Side,
          join,
          join === undefined ? undefined : (groups.slice(5, 9) as unknown as Side),
          isBetween,
          reference,
        ),
      );
      return join === undefined ? DATE : RANGE;
    };
  const text = sentence
    .replace(WORDED_DATE, reader("worded"))
    .replace(SLASHED_DATE, reader("slashed"))
    .replace(HOLIDAY, (_match, winter?: string, eve?: string, july?: string) => {
      const [month, day] = winter
        ? winter === "christmas"
          ? ["dec", eve === "eve" ? "24" : "25"]
          : eve === "eve"
            ? ["dec", "31"]
            : ["jan", "1"]
        : july
          ? ["jul", "4"]
          : ["jun", "19"];
      mentions.push(
        mention(
          "holiday",
          [undefined, month, day!, undefined],
          undefined,
          undefined,
          false,
          reference,
        ),
      );
      return DATE;
    });
  return mentions.includes(undefined) ? undefined : { text, mentions: mentions as Mention[] };
}

/** A present state beside its date is that day's, unless another clause may be about now. */
function isDatedState(text: string): boolean {
  const verb = STATE.exec(text);
  if (!verb) return !PRESENT.test(text);
  const before = text.slice(0, verb.index);
  const after = text.slice(verb.index + verb[0].length).replace(/[<>],?/g, "");
  return (
    !DISRUPTION.test(before) &&
    !PRESENT.test(before) &&
    !PRESENT.test(after) &&
    !FUTURE.test(before) &&
    !SECOND_CLAUSE.test(after)
  );
}

/** Two changes in one sentence, only one of them dated, may start at different times. */
function hasUndatedChange(text: string): boolean {
  const clauses = text.split(CLAUSE);
  const isDated = (clause: string) => /[<>]/.test(clause);
  return (
    clauses.some((clause) => isDated(clause) && DISRUPTION.test(clause)) &&
    clauses.some(
      (clause) =>
        !isDated(clause) && DISRUPTION.test(clause) && !FUTURE.test(clause) && !CAUSE.test(clause),
    )
  );
}

const sentences = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\s<>]+/g, " ")
    .replace(ABBREVIATION, "$1")
    .split(SENTENCE_END);

/**
 * The days a notice's one `Effective` caption gives, without a first day when it gives only
 * an end. Any other wording that may reach beyond them reads nothing, so the notice applies now.
 */
export function captionedDays(
  title: string,
  lines: readonly string[],
  now: number,
  timeZone: string,
): { readonly first?: number; readonly last: number } | undefined {
  const reference = localDate(now, timeZone);
  const captions: { first?: number; last: number }[] = [];
  const rest = sentences(title);
  for (const sentence of lines.filter((line) => line !== title).flatMap(sentences)) {
    const dates = readDates(sentence, reference);
    const caption = dates && CAPTION.exec(dates.text.trim());
    const [days] = dates?.mentions ?? [];
    if (!caption || !days?.hasYear || days.kind !== "worded") rest.push(sentence);
    else captions.push(caption[1] ? { last: days.last } : { first: days.first, last: days.last });
  }
  const [caption] = captions;
  if (!caption || captions.length > 1) return undefined;
  const { first, last } = caption;
  let isRelative = false;
  for (const sentence of rest) {
    const dates = readDates(sentence.replace(CHRISTMAS_EVENT, "event"), last);
    if (!dates) return undefined;
    const isDated = dates.mentions.some(({ kind }) => kind !== "holiday");
    const text = dates.text
      .replace(HARMLESS, "")
      .replace(TOMORROW, "")
      .replace(HOLIDAY_WEEKDAY, isDated ? "" : "$&")
      .replace(OPENED_RANGE, RANGE)
      .replace(CAPTION_BOUND, "$1");
    isRelative ||= dates.text.search(TOMORROW) >= 0;
    if (IMMEDIATE.test(text) || OTHER_TIME.some((pattern) => pattern.test(text))) return undefined;
    if (!isDated && UNDATED_HOLIDAY.test(text)) return undefined;
    if (dates.mentions.some((day) => day.last > last || (first ?? day.first) > day.first))
      return undefined;
  }
  // A start far ahead, or an end a year ago, is likely a typing error in the year.
  const age = reference - last;
  if ((first ?? 0) > reference + NEAR || (age > 300 * DAY && age <= 366 * DAY)) return undefined;
  // The caption may give the day the notice was posted, not the day after it.
  return { first, last: isRelative ? last + DAY : last };
}

/**
 * The one day or range a whole notice is about. Every date must agree, and every sentence
 * must be about those days or harmless. Any doubt reads nothing, so the notice applies now.
 */
export function statedDays(
  title: string,
  lines: readonly string[],
  now: number,
  timeZone: string,
): StatedDays | undefined {
  const reference = localDate(now, timeZone);
  const mentions: Mention[] = [];
  const resumed: number[] = [];
  let isTitleDated = false;
  let isService = false;
  const read = [
    ...sentences(title).map((sentence) => ({ sentence, isTitle: true })),
    ...lines
      .filter((line) => line !== title)
      .flatMap((line) => sentences(line).map((sentence) => ({ sentence, isTitle: false }))),
  ];
  const undated: string[] = [];
  for (const { sentence, isTitle } of read) {
    const dates = readDates(sentence, reference);
    if (!dates) return undefined;
    const text = dates.text
      .replace(EDGE, "")
      .replace(/\bwill (?:not )?have\b/g, "will")
      .replace(HARMLESS, "")
      .replace(WEEKEND_SCHEDULE, "a reduced schedule")
      .replace(OPENED_RANGE, RANGE)
      .trim();
    if (OTHER_TIME.some((pattern) => pattern.test(text))) return undefined;
    if (RESUMED.test(text)) {
      const [day, another] = dates.mentions;
      if (!day || another || day.kind === "holiday" || day.first !== day.last) return undefined;
      if (DISRUPTION.test(text) || PRESENT.test(text)) return undefined;
      resumed.push(day.first);
      continue;
    }
    if (isTitle && GENERIC_TITLE.test(text)) continue;
    if (!dates.mentions.length) {
      undated.push(text);
      continue;
    }
    // A date alone may be when the notice was posted.
    if (!/[a-z]/.test(text) || ADMINISTRATIVE.test(text)) return undefined;
    if (!isDatedState(text) || hasUndatedChange(text)) return undefined;
    if (isTitle) isTitleDated = true;
    else if (!isTitleDated && FUTURE_TWICE.test(text)) return undefined;
    isService ||= SERVICE.test(text);
    mentions.push(...dates.mentions);
  }
  // Under a dated title, what will happen is about those days. Otherwise it may be another change.
  const isSettled = undated.every(
    (text) => !PRESENT.test(text) && (FUTURE.test(text) ? isTitleDated : !DISRUPTION.test(text)),
  );
  const dated = mentions.filter(({ kind }) => kind !== "holiday");
  const [days] = dated;
  if (!days || !isService || !isSettled) return undefined;
  if (mentions.some(({ first, last }) => first !== days.first || last !== days.last))
    return undefined;
  if (resumed.some((day) => day !== days.last + DAY)) return undefined;
  // "1/2" may be half a mile.
  if (!dated.some(({ kind, hasYear }) => kind === "worded" || hasYear)) return undefined;
  const isNear = dated.some(({ hasYear }) => hasYear) || Math.abs(days.first - reference) <= NEAR;
  if (!isNear || days.last < reference - NEAR) return undefined;
  return { first: days.first, last: days.last };
}
