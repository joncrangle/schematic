import type { AgencyManifest } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { detectHostingTarget } from "~/infrastructure/env/hostingTarget";
import { key, localDate, MONTH, sentencesOf, WEEKDAY, WEEKDAYS } from "./datedSentences";
import { DAY } from "./publishedImpactPeriod";
import { RAISE_EXEMPT_CLAUSES } from "./rules";

type Agency = Partial<Pick<AgencyManifest, "name" | "shortName" | "modes" | "alertInterpretation">>;

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const DATE = String.raw`(?:(?:${WEEKDAY},? )?${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?\b|${WEEKDAY}\b|(?:christmas|new year'?s) (?:eve|day)\b)`;
  const aux = String.raw`(?:(?:is|are|has been|have been|has|have|will be|will|remains?|be|being)(?: (?:now|all|also|currently|temporarily|immediately|indefinitely))* )?`;
  const stopped = String.raw`(?:suspended|cancell?ed|halted|paused|ceased|(?:stopped|ceased)(?: (?:running|operating|operations?))?|shut ?down|out of service)`;
  const notRunning = String.raw`(?:(?:is|are|will)(?: (?:now|currently))? not|not|isn't|aren't|won't)(?: (?:be|currently))? (?:operat(?:e|ing)|run(?:ning)?|provid(?:e|ing) (?:(?:any|bus|transit) )*service|in (?:service|operation))`;
  // What may follow a complete statement. Anything else, such as a street, bounds it.
  const tail = String.raw`(?= ?(?:$|[.,;:!()&-])| (?:today|tonight|now|this|until|through|thru|due|because|as|and|or|while|in (?:effect|response|observance|anticipation)|at (?:this time|\d)|on (?:${DATE}|all|every)|${DATE}|start(?:s|ing)|beginning|effective|from|after|by|for (?:the|today|tonight|safety|everyone|all|now|this|${DATE})|immediately|indefinitely|temporarily|currently|tomorrow|system|network|across|throughout|region|county ?wide|any|all)\b)`;
  // The agency as the one acting, not as part of a smaller name.
  const free = String.raw`(?<!\b(?:by|of|on|for|with|to|from|at|near|some|other|offices?) )\b`;
  // Buses in general, not some kind of them.
  const start = String.raw`(?:^|[^a-z ] ?|\b(?:the|our|and|today|so|is|are|snow|ice|weather|conditions) )`;
  const noun = String.raw`(?:services?|routes|buses|bus|transit|operations|transportation|system|network)`;
  const mode = String.raw`(?:(?:the|our|its|of|bus|transit|public|city|fixed[- ]routes?|scheduled|remaining|regular|(?:and|&) (?:paratransit|shuttle|trolley|rail)|(?:paratransit|shuttle|trolley|rail) (?:and|&)) )*`;
  // A closure name may be an ordinary word, so "Harbor RTA" or "some RTA service" is smaller.
  const clause = String.raw`(?<=^|[^a-z\d ] ?|\b(?:the|our|all|entire|no|and|or|today|tonight|so|because|as|that) )`;
  return {
    DATE,
    /** Another name for the whole service, where a statement could begin with it. */
    closureName: (names: string) => `${clause}(?:${names})\\b`,
    /** A place after the statement, which bounds it even past a date. */
    placed: new RegExp(
      String.raw`\b(?:between|along|near|beyond|toward|towards)\b|\bon (?!(?:${DATE}|all|every)\b)`,
      "u",
    ),
    /** The statements that cover everything on their own, for an agency's own names. */
    whole: (own: string) => {
      const named = String.raw`(?:[a-z]+(?:,| and|, and| &) ){0,4}(?:the )?(?:${own})(?:'s)?(?:(?:,| and|, and| &) [a-z]+){0,4}`;
      const everything = String.raw`(?:(?:all|entire|complete|system ?-?wide|network-?wide) (?:(?:of|the) )*(?:${named} )?${mode}(?:${noun} )?${noun}|${named} ${mode}(?:services?|buses|operations|system))(?: (?:system|network)-?wide)?(?:,? (?:including|except|excluding|other than)(?: [a-z-]+){1,4},?)?`;
      return new RegExp(
        [
          String.raw`\b${everything} (?:${aux}${stopped}|${notRunning})${tail}`,
          String.raw`${free}(?:${named}(?: buses)?|we) (?:${notRunning}|${aux}(?:closed|shut ?down)|${aux}(?:suspend(?:s|ed|ing)?|cancel(?:s|l?ed|l?ing)?|halt(?:s|ed|ing)?|ceas(?:es?|ed|ing)|shut(?:s|ting)? ?down) (?:${mode}(?:services?|operations)|(?:all|the entire) (?:of )?(?:${named} )?${mode}${noun}))${tail}`,
          String.raw`\b(?:suspend(?:s|ed|ing)?|cancel(?:s|l?ed|l?ing)?|suspension of|cancell?ation of|shut ?down of) (?:all|the entire) (?:${named} )?${mode}${noun}${tail}`,
          String.raw`\b(?:system|network)-?wide (?:(?:bus|transit|service) )*(?:suspension|shut ?down|closure|cancell?ation)\b`,
          String.raw`\bservice (?:${aux}${stopped}|${notRunning}) (?:system|network)-?wide\b`,
          String.raw`\bno (?:${named} )?${mode}(?:service|buses) (?:system|network)-?wide\b`,
        ].join("|"),
        "u",
      );
    },
    /** Wording that covers everything only when the notice names nothing smaller. */
    bare: (own: string) =>
      new RegExp(
        String.raw`\bno (?:(?:${own}|public|city|fixed[- ]route) )*(?:bus|transit|${own}) services?(?: (?:(?:is|are|will be) )?(?:provided|available|operated|operating|running))?${tail}|\bno buses(?: (?:(?:are|will be) )?(?:running|operating|in service))?${tail}|\b(?:bus|transit) service ${aux}${stopped}${tail}|${start}(?:bus|transit) service ${notRunning}${tail}|${start}buses (?:${notRunning}|${aux}${stopped})${tail}|${start}no service (?:today|tonight)\b`,
        "u",
      ),
    /** One route, stop, station or trip, or a detour. */
    part: /\b(?:(?<!\bfixed[- ])route(?! (?:service|system|network|bus(?:es)?)\b)|routes (?:#? ?\d|[a-z]\d)|line|trip|detour\w*|re-?rout\w*|station|terminal|transit cent(?:er|re)|via)\b|\bstops? (?:#|id\b|\d|clos|mov|relocat)|\b(?:bus|this|these|following|temporary) stops?\b/u,
    /** A sentence that only shuts the transit center, which says nothing about how far a stop goes. */
    centerShut:
      /^(?:(?:our|the) )?transit cent(?:er|re) (?:is|will be)(?: also)? closed(?: today)?[.!]*$/u,
    /** A title about one kind of service, so its body is too. */
    kind: /\b(?:shuttles?|trolleys?|express|paratransit|on-demand|micro ?transit|vanpools?|ferry|rail)\b/u,
    /** A condition, an exception, or the ordinary end of a service day. */
    qualified:
      /\b(?:if|unless|in the event|in case|except|excluding|other than|on weekends|weekdays)\b|\b(?:not|won't)\b.*\bafter \d/u,
    paratransitOnly:
      /\b(?:except|excluding|other than)(?: for)? (?:(?:the|ada|our) )*(?:paratransit|access|dialysis|emergency|essential|medical)\b/u,
    /** Service on part of a stated day. */
    partDay: /\b(?:after|before|until|till) (?:\d{1,2}(?::\d{2})? ?[ap]\.?m\b|noon|midnight)/u,
    /** Something that runs, which a stop of everything leaves nothing to do. */
    running:
      /\b(?:operat\w*|run(?:s|ning)?|remains?|follow(?:s|ing)?|provided?) (?:[a-z]+ ){0,3}?(?:normally|as (?:normal|usual|scheduled)|(?:saturday|sunday|holiday|weekend|regular|normal|modified|reduced|limited)(?: level)? (?:service|schedules?|hours|routes?))\b/u,
    denied: /\b(?:no|not)\b|n't\b/u,
    /** A place whose closure a "we are closed" may mean instead of the service. */
    office:
      /\b(?:offices?|lobby|counters?|city hall|administrat\w+|customer service cent(?:er|re))\b/u,
    /** Today joined to another day, which would otherwise be the only one read. */
    todayAnd: new RegExp(
      String.raw`\b(?:today|tonight),? (?:and|or|&|through|thru) (?:tomorrow|${DATE})`,
      "u",
    ),
    date: new RegExp(
      String.raw`(?<lead>\b(?:until|through|thru|to|till|by|resum\w*(?: (?:service|on|regular))*|reopen\w*(?: on)?|starting|beginning|effective|from|starts|since|as of)(?: on)? |- ?)?(?:(?:(?<weekday>${WEEKDAY}),? )?(?<month>${MONTH})\.? (?<day>\d{1,2})(?:st|nd|rd|th)?(?:,? (?<year>\d{4}))?(?<more>(?:(?:,| and|,? &| ?-| through| to) ?\d{1,2}(?!\d|:| ?[ap]\.?m)(?:st|nd|rd|th)?)*)|(?<alone>${WEEKDAY})\b|(?<holiday>christmas|new year'?s) (?<eve>eve|day)\b)`,
      "gu",
    ),
  };
}
let compiled: ReturnType<typeof compile> | undefined;
interface Patterns {
  readonly whole: RegExp;
  readonly bare: RegExp;
}
const patterns = new Map<string, Patterns>();
/** Every agency's compiled patterns together overflow V8's code space, so a host that reads them all drops old ones. */
const MAX_PATTERNS_OFF_WORKERS = 16;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
function patternsFor(names: string): Patterns {
  let found = patterns.get(names);
  if (!found) {
    if (patterns.size >= MAX_PATTERNS_OFF_WORKERS && detectHostingTarget() !== "cloudflare")
      patterns.clear();
    found = { whole: compiled!.whole(names), bare: compiled!.bare(names) };
    patterns.set(names, found);
  }
  return found;
}
/** Patterns for the agency's own names and, more strictly placed, for its `closureNames`. */
function patternsOf({ name, shortName, alertInterpretation }: Agency) {
  compiled ??= compile();
  const joined = (entries: readonly (string | undefined)[]) =>
    [...new Set(entries.flatMap((entry) => (entry ? [escaped(key(entry))] : [])))].join("|");
  const closureNames = joined(alertInterpretation?.closureNames ?? []);
  return {
    ...patternsFor(joined([name, shortName]) || "(?!)"),
    closure: closureNames ? patternsFor(compiled.closureName(closureNames)) : undefined,
  };
}

/**
 * Whether the days a text names include today, or undefined when it names none that start it.
 * A bare weekday or "tomorrow" is read from the day the text was posted. Given `since`, wording
 * that gives only its end starts on that day.
 */
function coversToday(
  text: string,
  today: number,
  posted = today,
  since?: number,
): boolean | undefined {
  const starts: number[] = [];
  const ends: number[] = [];
  let isOpen = /\buntil further notice\b/u.test(text);
  for (const { groups } of text.matchAll(compiled!.date)) {
    const { lead = "", weekday: _, month, day, year, more = "", alone, holiday, eve } = groups!;
    const isEnd = /^(?:until|through|thru|to|till|by|resum|reopen|-)/u.test(lead);
    if (/^(?:start|begin|effective|from|since|as of)/u.test(lead)) isOpen = true;
    let first: number;
    if (alone) {
      const ahead = (WEEKDAYS.findIndex((name) => alone.startsWith(name)) + 7) % 7;
      const days = (ahead - new Date(posted).getUTCDay() + 7) % 7;
      // One that something started on may have just passed.
      first = posted + (lead && !isEnd && days > 3 ? days - 7 : days) * DAY;
    } else {
      const named = holiday
        ? holiday === "christmas"
          ? ["dec", eve === "eve" ? 24 : 25]
          : eve === "eve"
            ? ["dec", 31]
            : ["jan", 1]
        : [month!.slice(0, 3), Number(day)];
      const thisYear = new Date(today).getUTCFullYear();
      const years = year ? [Number(year)] : [thisYear - 1, thisYear, thisYear + 1];
      first = years
        .map((candidate) => Date.parse(`${named[1]} ${named[0]} ${candidate} UTC`))
        .reduce((a, b) => (Math.abs(b - today) < Math.abs(a - today) ? b : a));
    }
    // Service is back on the day it resumes.
    if (/^(?:resum|reopen)/u.test(lead)) ends.push(first - DAY);
    else (isEnd ? ends : starts).push(first);
    for (const [joined, number] of more.matchAll(/[^\d]*(\d+)\D*/gu)) {
      const date = new Date(first);
      const other = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), Number(number));
      (/-|through|to/u.test(joined) ? ends : starts).push(other);
    }
  }
  const isTodayJoined = compiled!.todayAnd.test(text);
  if (isTodayJoined) starts.push(posted);
  if (/\btomorrow\b/u.test(text) && (isTodayJoined || !/\b(?:today|tonight|now)\b/u.test(text)))
    starts.push(posted + DAY);
  if (!starts.length && since !== undefined) starts.push(since);
  if (!starts.length) return undefined;
  if (starts.includes(today)) return true;
  const first = Math.min(...starts);
  return first < today && (ends.length ? Math.max(...ends) >= today : isOpen);
}

/**
 * True when a notice plainly says that everything the agency runs has stopped today. The day is
 * the notice's update, which page readers set to the time of the read. Naming a route, stop,
 * station, trip or detour bounds the statement, and so does any wording this can't place. The
 * agency may go by its name, its short name or one of its `closureNames`.
 *
 * Given `now`, the day is now's instead, for a notice of any age. A statement without a date then
 * holds on the day it was posted or until further notice, and never beside service that runs.
 */
export function statesWholeServiceStop(
  alert: GenericAlert,
  timeZone: string,
  agency: Agency = {},
  now?: number,
): boolean {
  // Its closed days are already added beside it.
  if (alert.sourceFields?.closedDaysRead) return false;
  const { whole, bare, closure } = patternsOf(agency);
  const { part, centerShut, kind, qualified, paratransitOnly, partDay, running } = compiled!;
  const { denied, office, placed, DATE } = compiled!;
  const runsMore = agency.modes?.some((mode) => mode !== "bus") ?? false;
  /** What a closure name's statement says, unless a place or its other modes bound it. */
  const closureStatement = (text: string, pattern: RegExp | undefined) => {
    const found = pattern?.exec(text);
    if (!found || placed.test(text.slice(found.index))) return undefined;
    return runsMore && /\bbus(?:es)?\b/u.test(found[0]) ? undefined : found[0];
  };
  const wholeStatement = (text: string) =>
    whole.exec(text)?.[0] ?? closureStatement(text, closure?.whole);
  const today = localDate(now ?? alert.updatedAt, timeZone);
  const posted = now === undefined ? today : localDate(alert.startsAt || alert.updatedAt, timeZone);
  const read = (text: string) =>
    key(text.replace(/\[([^\]]*)\]\([^)]*\)/gu, "")).replace(/[‐‑‒–—]/gu, "-");
  const title = read(alert.title);
  const lines = sentencesOf((alert.description ?? "").replace(/^\[[^\]]*\]\([^)]*\)$/gmu, "")).map(
    read,
  );
  const isBounded = [title, ...lines].some((line) => part.test(line) && !centerShut.test(line));
  const isTitleBounded = part.test(title) || (kind.test(title) && !wholeStatement(title));
  // Service that runs today contradicts a stop of everything.
  if (
    now !== undefined &&
    [title, ...lines].some(
      (line) =>
        running.test(line) &&
        !denied.test(line) &&
        !/\bparatransit\b/u.test(line) &&
        coversToday(line, today, posted) !== false,
    )
  )
    return false;
  const isDateAlone = new RegExp(String.raw`^(?:on )?${DATE}(?:,? \d{4})?:?$`, "u");
  return [title, ...lines].some((line, index, all) => {
    const text = RAISE_EXEMPT_CLAUSES.reduce((rest, clause) => rest.replace(clause, " . "), line);
    if (part.test(text) || (qualified.test(text) && !paratransitOnly.test(text))) return false;
    const stated = wholeStatement(text);
    const isBare = () => bare.test(text) || !!closureStatement(text, closure?.bare);
    if (!stated && (isBounded || !isBare())) return false;
    if (now !== undefined) {
      if (partDay.test(text)) return false;
      const mayMeanOffice = all.slice(0, index + 1).some((entry) => office.test(entry));
      if (mayMeanOffice && stated && /\bclosed\b/u.test(stated)) return false;
    }
    if (index > 0 && isTitleBounded) return false;
    const above = all[index - 1];
    // A day named apart from the statement starts it, and the statement may give the end.
    const days =
      coversToday(text, today, posted) ??
      (index > 1 && above && isDateAlone.test(above)
        ? coversToday(`${above}. ${text}`, today, posted)
        : undefined) ??
      coversToday(`${title}. ${text}`, today, posted);
    return days ?? coversToday(text, today, posted, posted) === true;
  });
}
