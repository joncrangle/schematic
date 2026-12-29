import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  FIXED_HOLIDAY,
  HOLIDAY,
  key,
  localDate,
  MONTH,
  NEAR,
  sentencesOf,
  WEEKDAY,
  WEEKDAYS,
  withHolidayNames,
} from "./datedSentences";
import { holidayDate } from "./closureWording";
import { DAY } from "./publishedImpactPeriod";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const weekday = String.raw`(?:(?<weekday>${WEEKDAY})\.?,? )?`;
  const year = String.raw`(?:,? (?<year>20\d{2})\b)?`;
  const day = String.raw`<\d+>`;
  return {
    /** Wording that the loss may already be here, or may not follow the calendar. */
    present:
      /\b(?:today|tonight|tomorrow|now|current(?:ly)?|at this time|this (?:morning|afternoon|evening|week|weekend|month|moment)|further notice|indefinite\w*|immediate\w*|ongoing|permanent\w*|discontinu\w*|still|emergenc\w*|strikes?|striking|walk-?outs?|lock-?outs?|picket\w*|labou?r (?:action|dispute)|job action|storm\w*|\w+storms?|snow\w*|sleet|hail|rain\w*|freez\w*|frost|cold|cyclones?|typhoons?|avalanches?|\w*slides?|ice|icy|blizzards?|weather|hurricanes?|tornado\w*|tropical|flood\w*|fires?|wildfires?|smoke|outages?|evacuat\w*|earthquakes?|heat|winds?|police|cyber\w*|shortages?|staffing|accidents?|crash\w*|collisions?|incidents?|unsafe|hazard\w*|safety|covid\w*|pandemic|outbreaks?|illness\w*|disasters?|urgent\w*|protests?|demonstrations?|union|stoppages?|leaks?|explosions?|shootings?|security|threat\w*|aujourd|maintenant|jusqu|gr[eè]ves?|temp[eê]tes?|neige|verglas|urgence|hoy|ahora|huelgas?|tormentas?|nieve|emergencia|power|mechanical|conditions)\b/u,
    /** Any wording that may state a loss, in each language a feed may repeat it in. */
    loss: /\b(?:no|not|never|none|without|cannot|cant|wont|\w+n't|unable|clos\w*|suspen\w*|cancel\w*|ceas\w*|halt\w*|paus\w*|shut\w*|stopp\w*|(?:will|to|must|services?|buses|routes|transit|we|and) stops?|end(?:s|ed|ing)?|done|unavailable|out of service|down|offline|off the roads?|on hold|grounded|withdr\w*|impassable|only|lose[sd]?|losing|lost|stranded|interrupt\w*|disrupt\w*|aucune?|pas|annul\w*|interromp\w*|ferm[eé]\w*|sin|cerrad\w*|cerrar\w*)(?![\p{L}\p{N}])/u,
    condition:
      /\b(?:if|unless|when\w*|whether|may|might|could|would|should|possib\w*|pending|tentative\w*|except\w*|exclud\w*|other than|besides|apart|outside|but|these|those|this|that|same|every|each|all days|daily|days?|weeks?|weekends?|weekdays?|months?|seasons?)\b/u,
    /** Wording between a loss and a day that ties the day to something else, or only bounds it. */
    between:
      /\b(?:due|because|caus\w*|after(?! T)|before(?! T)|ahead|since|following|until|till|through\w*|thru|by|from|as|start\w*|begin\w*|effective|despite|while|where|with|for(?= (?!<))|plan\w*|expect\w*|hop(?:e|es|ing)|announc\w*|meeting|event|update\w*|info\w*|call|see|visit|check|learn|post\w*|issu\w*|publish\w*|prior|await\w*|end(?:s|ed|ing)?|toward\w*|into|between)\b/u,
    /** A loss worded as a state, which may be in force already, so only its day may follow it. */
    state: /^(?:clos|suspen|cancel|ceas|halt|paus|shut|stopp|interrupt|disrupt|down|on hold)/u,
    planned: /\b(?:will|to) (?:also |all )?be $/u,
    dayBeside: /^(?: |early|all day|at T|after T|for|on)*</u,
    /** Wording that carries a loss on past its day. */
    beyond:
      /<\d+>.*\b(?:onwards?|forward|beyond|later|after(?! T)|through\w*|thru|until|till|start\w*|begin\w*)\b|<\d+> ?(?:-|\+)/u,
    bounded: new RegExp(
      String.raw`\b(?:until|till|through|thru|to|by|before|after|since|from|between|start\w*|begin\w*|effective|as of) (?:(?:on|the|and|including) )*${day}`,
      "u",
    ),
    /** A name, weekday or number that may be a day no pattern here reads. */
    unread: new RegExp(
      String.raw`\b(?:${WEEKDAY}|${MONTH.replace("|may|", "|")}|${HOLIDAY}|christmas|xmas|new years?|eve)\b|\b\d+(?:st|nd|rd|th)\b|\d[/.]\d`,
      "u",
    ),
    observance:
      /,? (?:in observance of|to observe|per) (?:the )?(?:(?:christmas|new year'?s?)(?: (?:and|&) new year'?s?)?(?: days?| eve)?(?: holidays?)?(?! (?:eve|week|break))|holidays?(?: (?:schedule|season))?)(?= ?(?:$|[.,;!)]))/gu,
    /** The holiday a day off replaces, as in "December 28 in lieu of Boxing Day". */
    replaced: new RegExp(
      String.raw`,? ?(?:\(in (?:lieu|leiu)(?: of)?\)|\bin (?:lieu|leiu) of (?:the )?${HOLIDAY}\b(?! (?:eve|week|break)))`,
      "gu",
    ),
    observed: new RegExp(
      String.raw`\b${HOLIDAY},? (?:which )?(?:(?:will be|is) )?observed (?:on )?(?=${day})`,
      "gu",
    ),
    unchanged: /\bno changes?\b/gu,
    /** Which trains or buses a loss is about, not a day it falls on. */
    weekdayKind:
      /(?<!\b(?:every|each|all) )\bweekday(?:[ -]only(?= (?:[\w&-]+ ){0,4}(?:trains?|buses|trips?|services?)\b)|(?= (?:trains?|buses|trips?|services?)\b)) /gu,
    /** A line that is only a day, so the bare loss below it is on that day. */
    heading: new RegExp(String.raw`^(?:(?:${HOLIDAY}|${day})[ :,()-]*)+$`, "u"),
    bareLoss: /^(?:there (?:is|will be) )?(?:no (?:bus |train |transit )?service|closed)[.!]?$/u,
    listed: /\bon (?:these|those) (?:(?<count>two|three|four|five|\d) )?(?:days|dates)\b/u,
    /** Service that isn't as usual, though it states no loss. */
    ongoing:
      /\b(?:delay\w*|late|longer|slow\w*|re-?rout\w*|divert\w*|construction|road ?works?|relocat\w*|moved?|moving|temporar\w*|replac\w*|only|fewer|less|skip\w*|bypass\w*|combin\w*|alternat\w*|advis\w* to|in effect|adjust\w*|affect\w*|impact\w*|every \d+ min\w*|(?:on|operat\w*|run\w*|follow\w*|us(?:e|ing)) (?:[\w'-]+ ){0,4}(?:schedules?|timetables?|hours))\b/u,
    /** A return to the usual service, which costs riders nothing. */
    backToNormal: new RegExp(
      String.raw`^(?:(?:all|our) )?(?:[\p{L}&-]+ ){0,3}(?:will )?(?:resumes?|returns?) (?:(?:to|its|their|our|regular|normal|regularly scheduled|full|service|services|operations?|schedules?|hours|on) )*${day}[.!]?$`,
      "u",
    ),
    effectiveDate: new RegExp(String.raw`^effective(?: date)?:? ${day}$`, "u"),
    /** A departure listed alone, which is a trip of the current day. */
    departure: /^(?:[-•*] ?)?T(?! ?(?:-|to T|until|till))/u,
    aside:
      /https?:\/\/\S+|\S+@\S+|\b(?:[\w-]+\.)+(?:com|org|net|gov|us|ca)\b\S*|(?:\+?1[ .-]?)?\(?\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/gu,
    time: /\b\d{1,2}(?::\d{2})? ?[ap](?:\.m\.|m\b)|\bnoon\b|\bmidnight\b/gu,
    /** A date such as "12.24.2026". */
    dotted: /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(20\d{2}|\d{2})(?!\d|\.\d)/gu,
    named: new RegExp(
      String.raw`\b${weekday}(?<month>${MONTH})\.? (?<date>\d{1,2})(?:st|nd|rd|th)?(?!\d|[:/]\d)${year}`,
      "gu",
    ),
    numeric: new RegExp(
      String.raw`(?<![\d/.])${weekday}(?<month>\d{1,2})/(?<date>\d{1,2})(?:/(?<year>20\d{2}|\d{2}))?(?![\d/])`,
      "gu",
    ),
    holiday: new RegExp(String.raw`\b${weekday}(?<holiday>${FIXED_HOLIDAY})\b`, "gu"),
    /** Another date of the month named before it. */
    more: new RegExp(
      String.raw`<(?<of>\d+)>(?<join>,? (?:and|&|or) |, | ?- ?| (?:through|thru|to) )(?<date>\d{1,2})(?:st|nd|rd|th)?(?!\d|[:/]\d)${year}`,
      "u",
    ),
    beside: new RegExp(String.raw`<(\d+)>,? ?\( ?<(\d+)> ?\)`, "u"),
    range: new RegExp(
      String.raw`(?:\b(?:from|between) )?<(\d+)>(?: ?- ?| (?:through|thru|to|until|till) |(?<=between <\d+>) and )(?:and including )?<(\d+)>`,
      "u",
    ),
    list: new RegExp(String.raw`<(\d+)>(?:,? (?:(?:and|&|or) )?(?:on )?|,|; )<(\d+)>`, "u"),
    label: new RegExp(String.raw`(?<=\S )(?=${day} ?:)`, "gu"),
    lead: new RegExp(String.raw`^(?:[-•*] ?)?(?:on )?(${day})(?: ?[:,-])* ?`, "u"),
    clause: /[;,()]|:(?!\d{2}\b)| - |\b(?:and|so|however|although|though|then)\b/u,
    day: new RegExp(day, "u"),
    eitherDay: /\b(?:on )?(?:either|both) (?:day|date)s?\b/u,
    /** A day named only for its timetable, as in "a Saturday schedule". */
    timetable: new RegExp(
      String.raw`\b(?:${WEEKDAY}|weekend|weekday|holiday)s? (?:service|schedules?|level|hours|timetable)\b`,
      "gu",
    ),
    /** A weekly pattern, as in "Saturday and Sunday No service". */
    weekly: new RegExp(
      String.raw`^(?<days>(?:${WEEKDAY}s?(?:, | (?:and|&) |:? ))+)(?:there is )?no service[.!]?$`,
      "u",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;

interface Span {
  readonly first: number;
  readonly last: number;
}

interface DatedText {
  readonly text: string;
  readonly days: readonly (readonly Span[])[];
}

/**
 * Replaces each day with a token such as `<0>`, joining lists and ranges into one. Undefined when
 * a range runs backwards. A day that can't be read stays as written.
 */
function withDays(text: string, today: number, isMonthFirst: boolean): DatedText | undefined {
  const { dotted, named, numeric, holiday, more, beside, range, list } = compiled!;
  const days: (readonly Span[])[] = [];
  const add = (spans: readonly Span[]) => `<${days.push(spans) - 1}>`;
  const thisYear = new Date(today).getUTCFullYear();
  const dayOf = (month: number, date: number, year?: string, weekday?: string) => {
    const years = year ? [(Number(year) % 100) + 2000] : [thisYear - 1, thisYear, thisYear + 1];
    const day = years
      .map((candidate) => Date.UTC(candidate, month - 1, date))
      .find((at) => year !== undefined || Math.abs(at - today) <= NEAR);
    if (day === undefined) return undefined;
    const at = new Date(day);
    return at.getUTCMonth() === month - 1 &&
      (!weekday || weekday.startsWith(WEEKDAYS[at.getUTCDay()]!))
      ? day
      : undefined;
  };
  const token = (whole: string, day: number | undefined) =>
    day === undefined ? whole : add([{ first: day, last: day }]);
  type Groups = Record<string, string | undefined>;
  let read = text
    .replace(dotted, "$1/$2/$3")
    .replace(named, (whole: string, ...match) => {
      const { month, date, year, weekday } = match.at(-1) as Groups;
      const index = new Date(`${month!.slice(0, 3)} 1, 2000 UTC`).getUTCMonth() + 1;
      return token(whole, dayOf(index, Number(date), year, weekday));
    })
    .replace(numeric, (whole: string, ...match) => {
      const { month, date, year, weekday } = match.at(-1) as Groups;
      const [one, other] = [Number(month), Number(date)];
      // Joined route numbers, as in "Route 37/48/85".
      if (one > 12 && other > 12) return "routes";
      // Outside the United States either number may be the month.
      if (!isMonthFirst && one <= 12 && other <= 12 && one !== other) return whole;
      return token(
        whole,
        one > 12 && !isMonthFirst
          ? dayOf(other, one, year, weekday)
          : dayOf(one, other, year, weekday),
      );
    })
    .replace(holiday, (whole: string, ...match) => {
      const { holiday: name, weekday } = match.at(-1) as Groups;
      const [month, date] = holidayDate(name!)!.split("-").map(Number);
      return token(whole, dayOf(month!, date!, undefined, weekday));
    });
  // "Christmas Day the 25th"
  read = read.replace(
    /(<(\d+)>),? the (\d{1,2})(?:st|nd|rd|th)\b/gu,
    (whole: string, named: string, index: string, date: string) =>
      new Date(days[Number(index)]![0]!.first).getUTCDate() === Number(date) ? named : whole,
  );
  let isBackwards = false;
  const merge = (
    pattern: RegExp,
    join: (one: readonly Span[], other: readonly Span[]) => Span[],
  ) => {
    for (let match = pattern.exec(read); match; match = pattern.exec(read))
      read =
        read.slice(0, match.index) +
        add(join(days[Number(match[1])]!, days[Number(match[2])]!)) +
        read.slice(match.index + match[0].length);
  };
  const reach = (one: readonly Span[], other: readonly Span[]): Span[] => {
    const [first, last] = [one[0]!.first, other.at(-1)!.last];
    if (last < first) isBackwards = true;
    return [{ first, last }];
  };
  const both = (one: readonly Span[], other: readonly Span[]) => [...one, ...other];
  for (let match = more.exec(read); match; match = more.exec(read)) {
    const { of, join, date, year } = match.groups!;
    const before = days[Number(of)]!;
    const from = new Date(before.at(-1)!.last);
    const day = dayOf(from.getUTCMonth() + 1, Number(date), year ?? String(from.getUTCFullYear()));
    if (day === undefined) return undefined;
    const next = [{ first: day, last: day }];
    const isRange = /-|thr|to/u.test(join!);
    read =
      read.slice(0, match.index) +
      add(isRange ? reach(before, next) : both(before, next)) +
      read.slice(match.index + match[0].length);
  }
  merge(beside, both);
  merge(range, reach);
  merge(list, both);
  return isBackwards ? undefined : { text: read, days };
}

/** True for wording of a loss that may already be here, such as weather, a strike or "today". */
export const mayBeInForce = (sentence: string): boolean =>
  (compiled ??= compile()).present.test(key(sentence));

const COUNTS = ["two", "three", "four", "five"];

/**
 * Ties "on these three days" to the days the sentence before it lists. It stays as written, so
 * undated, when that sentence says more than a list or its days don't match the count.
 */
function withListedDays(sentence: string, before: DatedText | undefined): string {
  const { listed, unread, bounded, beyond, condition, loss } = compiled!;
  const match = listed.exec(sentence);
  if (!match || !before) return sentence;
  if ([unread, bounded, beyond, condition, loss].some((wording) => wording.test(before.text)))
    return sentence;
  const spans = spansOf(before);
  const count = match.groups!.count;
  const stated = count && (COUNTS.indexOf(count) + 2 || Number(count));
  const isExact = spans.every(({ first, last }) => first === last);
  const total = new Set(spans.map(({ first }) => first)).size;
  if (total === 0 || (stated && (!isExact || total !== stated))) return sentence;
  // The days themselves are already among those the notice names.
  return sentence.replace(listed, "on <0>");
}

const spansOf = ({ text, days }: DatedText): Span[] =>
  [...text.matchAll(/<(\d+)>/gu)].flatMap(([, index]) => days[Number(index)]!);

/** A sentence with its days read, undefined when one of its ranges runs backwards. */
function datedText(
  stated: string,
  today: number,
  country: string | undefined,
): DatedText | undefined {
  const { aside, time, observance, replaced, unchanged, observed, weekdayKind } = compiled!;
  const plainText = key(stated)
    .replace(/[‐‑‒–—]/gu, "-")
    .replace(/[[\]*_]/gu, " ")
    .replace(aside, " ")
    .replace(time, "T")
    .replace(observance, "")
    .replace(replaced, "")
    .replace(unchanged, " ")
    .replace(weekdayKind, "")
    .replace(/ {2,}/gu, " ")
    .trim();
  const dated = withDays(plainText, today, country === "us");
  return dated && { ...dated, text: dated.text.replace(observed, "") };
}

/** True when every loss a sentence states is tied to a day of its own. */
function datesEveryLoss(sentence: string): boolean {
  const { loss, condition, between, beyond, bounded, unread, lead, clause, day, state } = compiled!;
  const { planned, dayBeside } = compiled!;
  if ([condition, unread, bounded, beyond].some((wording) => wording.test(sentence))) return false;
  const led = lead.exec(sentence);
  const clauses = sentence.slice(led?.[0].length ?? 0).split(clause);
  return clauses.every((words, index) => {
    const found = loss.exec(words);
    if (!found) return true;
    if (index === 0 && led) return true;
    const rest = words.slice(found.index + found[0].length);
    if (state.test(found[0]) && !planned.test(words.slice(0, found.index)))
      return dayBeside.test(rest);
    const at = rest.search(day);
    return at >= 0 && !between.test(rest.slice(0, at + 1));
  });
}

/**
 * What a notice says beside its losses, when it loses service only on exact days and every day it
 * names is still ahead, so it says nothing of service now. A passed day may be when a loss began. Undated, bounded,
 * conditional or unreadable wording leaves this undefined, as does any sign of weather, a strike or
 * an emergency.
 */
export function besideLaterLosses(
  alert: GenericAlert & {
    readonly mergedWording?: readonly { readonly title: string; readonly description?: string }[];
  },
  timeZone: string,
  now: number,
  country?: string,
): string | undefined {
  compiled ??= compile();
  const { present, loss, label } = compiled;
  const { heading, bareLoss, departure, day } = compiled;
  const texts = [alert, ...(alert.mergedWording ?? [])].flatMap(({ title = "", description }) =>
    // Some boards cut the text short to make the title.
    description && key(description).startsWith(key(title.replace(/\s*(?:…|\.{3})$/u, "")))
      ? [description]
      : [title, description ?? ""],
  );
  texts.push(...(alert.sourceTranslations ?? []).map(({ text }) => text));
  const whole = withHolidayNames([...new Set(texts)].join("\n"));
  if (present.test(key(whole)) || !loss.test(key(whole))) return undefined;

  const today = localDate(now, timeZone);
  const spans: Span[] = [];
  const beside: string[] = [];
  let isDated = false;
  let before: DatedText | undefined;
  for (const stated of sentencesOf(whole.replace(/\]\([^)]*\)/gu, "] ").replace(/ \/ /gu, "\n"))) {
    const read = datedText(stated, today, country);
    if (!read) return undefined;
    const above = before;
    before = read;
    spans.push(...spansOf(read));
    if (departure.test(read.text) && !day.test(read.text)) return undefined;
    const losses = read.text
      .replace(label, "\n")
      .split("\n")
      .filter((line) => loss.test(line));
    const isUnderDay =
      above !== undefined &&
      bareLoss.test(read.text) &&
      heading.test(above.text) &&
      day.test(above.text);
    if (!isUnderDay && !losses.every((line) => datesEveryLoss(withListedDays(line, above))))
      return undefined;
    if (losses.length > 0) isDated = true;
    else beside.push(stated);
  }
  return isDated && spans.every(({ first }) => first > today) ? beside.join("\n") : undefined;
}

export interface StatedDays {
  readonly has: (day: number) => boolean;
  readonly last: number;
}
const statedDays = ({ text, days }: DatedText): StatedDays | undefined => {
  const spans = spansOf({ text, days });
  if (spans.length === 0) return undefined;
  return {
    has: (day) => spans.some(({ first, last }) => day >= first && day <= last),
    last: Math.max(...spans.map(({ last }) => last)),
  };
};

/**
 * The days a sentence loses service on, near the reference. Undefined when a loss is undated, bounded
 * or conditional, or may already be here.
 */
export function lossDays(
  sentence: string,
  reference: number,
  country: string | undefined,
  /** The sentences above it, which "either day" and an hour alone are about. */
  above: readonly string[],
  /** True for a sentence that only shortens or thins out service, on whatever day it is about. */
  isPartOfDay: boolean,
): StatedDays | undefined {
  compiled ??= compile();
  if (mayBeInForce(sentence)) return undefined;
  const { condition, unread, bounded, beyond, lead, day, loss, eitherDay, weekly, timetable } =
    compiled;
  const weekdays = weekly.exec(key(sentence))?.groups?.days;
  if (weekdays)
    return {
      has: (at) => weekdays.includes(WEEKDAYS[new Date(at).getUTCDay()]!),
      last: Infinity,
    };
  const read = datedText(sentence, reference, country);
  if (!read) return undefined;
  const isDated = day.test(read.text);
  const nearestAbove = (isMeant: (text: string) => boolean) =>
    above
      .map((one) => datedText(one, reference, country))
      .reverse()
      .find((one) => one && day.test(one.text) && isMeant(one.text));
  if (isPartOfDay) {
    const own = isDated ? read : nearestAbove((text) => loss.test(text));
    const wording = own?.text.replace(timetable, " ");
    if (!wording || [unread, bounded, beyond].some((open) => open.test(wording))) return undefined;
    return statedDays(own!);
  }
  if (!isDated) {
    const listed = eitherDay.test(read.text) ? nearestAbove(() => true) : undefined;
    return listed && statedDays(listed);
  }
  // A day set before the whole sentence holds for each of its clauses.
  const isLed =
    lead.test(read.text) &&
    read.text.split(day).length === 2 &&
    ![condition, unread, bounded, beyond].some((wording) => wording.test(read.text));
  return isLed || datesEveryLoss(read.text) ? statedDays(read) : undefined;
}

/**
 * The last day a sentence may still matter for beside the closed days, which have parts of their
 * own. Undefined when it is about nothing else. Wording without an end holds on any day.
 */
export function lastOtherDay(
  sentence: string,
  reference: number,
  country: string | undefined,
  isClosed: (day: number) => boolean,
): number | undefined {
  compiled ??= compile();
  const { bounded, beyond, day, ongoing, backToNormal, effectiveDate } = compiled;
  if (mayBeInForce(sentence)) return Infinity;
  const read = datedText(sentence, reference, country);
  if (!read) return Infinity;
  if (!day.test(read.text)) return ongoing.test(read.text) ? Infinity : undefined;
  if (backToNormal.test(read.text) || effectiveDate.test(read.text)) return undefined;
  if (bounded.test(read.text) || beyond.test(read.text)) return Infinity;
  const open = spansOf(read).flatMap(({ first, last }) => {
    for (let at = last; at >= first; at -= DAY) if (!isClosed(at)) return [at];
    return [];
  });
  return open.length > 0 ? Math.max(...open) : undefined;
}

/**
 * The last day a notice names, when each is long past. Undefined when it names none, or one near
 * enough to today that it would have been read.
 */
export function lastDayLongPast(
  text: string,
  today: number,
  country: string | undefined,
): number | undefined {
  compiled ??= compile();
  const { named, numeric, holiday } = compiled;
  const thisYear = new Date(today).getUTCFullYear();
  const found = [named, numeric, holiday].flatMap((pattern) =>
    [...key(text).matchAll(pattern)].map(({ groups }) => {
      const { month = "", date, year, holiday: name } = groups!;
      let [monthNumber, dayNumber] = name
        ? holidayDate(name)!.split("-").map(Number)
        : [Number(month), Number(date)];
      if (Number.isNaN(monthNumber))
        monthNumber = new Date(`${month.slice(0, 3)} 1, 2000 UTC`).getUTCMonth() + 1;
      else if (!name && country !== "us" && dayNumber! <= 12)
        [monthNumber, dayNumber] = [dayNumber, monthNumber];
      const years = year ? [(Number(year) % 100) + 2000] : [thisYear + 1, thisYear, thisYear - 1];
      const days = years.map((one) => Date.UTC(one, monthNumber! - 1, dayNumber));
      return days.find((at) => year !== undefined || at <= today + NEAR)!;
    }),
  );
  return found.length > 0 && found.every((day) => day < today - NEAR)
    ? Math.max(...found)
    : undefined;
}
