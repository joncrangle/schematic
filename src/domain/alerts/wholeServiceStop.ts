import type { AgencyManifest, TransitMode } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { detectHostingTarget } from "~/infrastructure/env/hostingTarget";
import { statesAddedService } from "./addedService";
import {
  key,
  localDate,
  MONTH,
  sentencesOf,
  WEEKDAY,
  WEEKDAYS,
  withHolidayNames,
} from "./datedSentences";
import { DAY } from "./publishedImpactPeriod";
import { RAISE_EXEMPT_CLAUSES } from "./rules";
import { apartFromRunning } from "./runningClause";

type Agency = Partial<Pick<AgencyManifest, "name" | "shortName" | "modes" | "alertInterpretation">>;

/** What stands in for a name of the agency's own that would read as a route, a day or a sentence end. */
const OWN = "ownagency";
const CLOSURE = "closureagency";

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
  const noun = String.raw`(?:services?|(?:fixed[- ])?routes|buses|bus|transit|operations|transportation|system|network)`;
  const mode = String.raw`(?:(?:the|our|its|of|bus|transit|public|city|fixed[- ]routes?|scheduled|remaining|regular|(?:and|&) (?:paratransit|shuttle|trolley|rail)|(?:paratransit|shuttle|trolley|rail) (?:and|&)) )*`;
  // The days a statement covers, and what may follow them. A place never may.
  const days = String.raw`(?:,? (?:(?:and|or|&|-|through) )?(?:(?:on )?${DATE}(?:,? \d{4})?|\d{1,2}(?:st|nd|rd|th)?|today|tomorrow|for (?:the )?(?:(?:rest|remainder) of (?:the day|today)|(?:(?:entire|whole) )?day)))`;
  const end = String.raw`(?= ?(?:$|[.;!])|,? (?:due|because|as|while|since|so|in (?:response|anticipation|observance)|for (?:safety|the safety)|except|excluding|including|and (?:the|our|all|we))\b)`;
  // A closure name may be an ordinary word, so "Harbor RTA" or "some RTA service" is smaller.
  const clause = String.raw`(?<=^|[^a-z\d ] ?|\b(?:the|our|all|entire|no|and|or|today|tonight|so|because|as|that) )`;
  const dates = String.raw`(?:(?:on )?${DATE}(?:,? \d{4})?[ ,:&-]*(?:and )?)+`;
  const usual = String.raw`(?:(?:an?|the|our|its|bus) )*(?:(?:saturday|sunday|weekend|weekday|holiday|regular|regularly scheduled|normal|modified|reduced|limited) )+(?:bus )?(?:services?|schedules?|hours|routes)`;
  const runsThen = String.raw`(?:(?:all|the|our|regular|bus|transit|city|public|fixed[- ]route) )*(?:services?|buses|routes|transit|we)(?: services?| buses)? (?:(?:will be|is|are) (?:reduced|modified|limited)|(?:will (?:be )?|is |are )(?:run(?:ning)?|operat(?:e|ing)|follow(?:ing)?|on)(?: (?:on |with |under )?${usual}| (?:normally|as (?:normal|usual|scheduled)))?|(?:will )?ends? (?:early|at \d{1,2}(?::\d{2})? ?[ap]\.?m\.?))`;
  return {
    DATE,
    clause,
    /** A whole sentence that says only that service runs, or ends early, on days it names. */
    runsOn: new RegExp(
      String.raw`^[^a-z\d]*(?:${dates}(?:${runsThen}|${usual})|(?:${runsThen}|${usual})[ ,:-]*${dates})[^a-z\d]*$`,
      "u",
    ),
    /** A stop that holds from when it was posted, unless service runs first. */
    fromNow: /\b(?:today|tonight|now|currently|immediately)\b/u,
    openEnded: /\buntil further notice\b/u,
    numericDate: new RegExp(String.raw`\b(${WEEKDAY})(,? )(\d{1,2})/(\d{1,2})/(\d{4})\b`, "gu"),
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
    /** The words a statement needs, looked for first as an agency's own patterns cost more to build. */
    stopWord:
      /\b(?:not|suspen\w+|cancel\w+|halt\w*|paus\w+|ceas\w+|stopped|shut\w*|closed|closure|out of service)\b|n't\b|\bno\b.*\b(?:system|network)-?wide\b/u,
    servedWord:
      /\b(?:services?|routes|buses|bus|transit|operations|transportation|system|network|we)\b/u,
    /** A later stop, after which a street or an hour is common, so only days may follow. */
    noBuses: new RegExp(
      String.raw`\bno (?:(?<whose>[^,;:]{1,60}) )?buses will (?:be )?(?:operat(?:e|ing)|run(?:ning)?|in (?:service|operation))(?: at all)?${days}{0,4}${end}`,
      "u",
    ),
    /** A cheap first look, as the full pattern costs more to compile than most isolates need. */
    serviceStops: new RegExp(String.raw`\bservices? (?:${aux}${stopped}|${notRunning})\b`, "u"),
    /** "Service" alone, which is everything only on a stated day and beside nothing smaller. */
    service: new RegExp(
      String.raw`(?<![a-z] )\b(?:our )?services? (?:${aux}${stopped}|${notRunning})${days}{1,4}${end}`,
      "u",
    ),
    /** "Additional" service is all there is once no end is given, unless other words say what runs. */
    noMore:
      /\bno (?:additional|further|extra|added) (?:(?:bus|transit|public|city) )*(?:services?|buses|trips?) until further notice\b/u,
    /** Any word of running service, which leaves "additional" its ordinary meaning. */
    runs: /\b(?:run(?:s|ning)?|operat\w+|depart\w*|continu\w+|remain\w*|resum\w+|normal(?:ly)?|regular(?:ly)?|scheduled?s?)\b/u,
    /** Where something happens, unless it is the roads in general. */
    place: new RegExp(
      String.raw`\b(?:on|at|along|near|between) (?!(?:${DATE}|this time|(?:the |our |all |area |local |city |county |icy |many |most )*(?:roads|roadways|streets|highways))\b)`,
      "u",
    ),
    /** One street or stop named after the day, which bounds a statement as much as one before it. */
    dayThenPlace:
      /\b(?:today|tonight),? (?:on|at|along|near) (?!(?:all|any|every|most|many)\b)(?:(?:[a-z\d'&-]+ ){1,4}(?:street|avenue|road|boulevard|drive|bridge|st|ave|rd|blvd|stop)\b|(?:street|avenida) [a-z\d])/u,
    anyDate: new RegExp(String.raw`\b${DATE}`, "gu"),
    dateAlone: new RegExp(String.raw`^(?:on )?${DATE}(?:,? \d{4})?:?$`, "u"),
    /** A label or remark of these words alone names nothing the agency runs. */
    general: new Set(
      `a alert alerts all advisory and announcement are attention blizzard bus buses canceled cancellation cancellations cancelled closed closure closures cold conditions day dangerous disruption due emergency extreme flood flooding for hazardous heavy high hurricane ice icy important in inclement information interruption is no notice of operations our public rain remainder rest rider riders roads safety service services severe smoke snow status storm suspended suspension system the to today transit tropical unsafe update urgent very water weather wind winter`.split(
        " ",
      ),
    ),
    /** Words that show "service" meant less than everything. */
    smaller:
      /\b(?:shuttles?|trolleys?|express|on-demand|micro ?transit|vanpools?|ferry|rail|trains?|streetcars?|loop|circulator|connector|zones?|commuter|campus|airport|downtown|only|other (?:routes|services?|buses|lines)|(?:affect|impact)ed (?:areas?|routes?|services?|stops?)|(?:affects|impacts) (?!all\b|every|the (?:entire|whole))|street|avenue|road(?! (?:clos|condition))|bridge)\b/u,
    /** One route, stop, station or trip, or a detour. */
    part: /\b(?:(?<!\bfixed[- ])route(?! (?:service|system|network|bus(?:es)?)\b)|routes (?:#? ?\d|[a-z]\d)|line|trip|detour\w*|re-?rout\w*|station|terminal|transit cent(?:er|re)|(?<!^)via)\b|\bstops? (?:#|id\b|\d|clos|mov|relocat)|\b(?:bus|this|these|following|temporary) stops?\b/u,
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

const DASHES = /[‐‑‒–—]/gu;
const words = (text: string) => key(text.replace(DASHES, " ").replace(/[-.]/gu, " "));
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
/** A name as `read` leaves a text. Notices leave out the place in "Elm Transit (Oak)". */
const spellings = (name: string | undefined) => {
  const whole = key(name).replace(DASHES, "-");
  return whole ? [...new Set([whole, whole.replace(/ \([^)]*\)$/u, "")])] : [];
};
/** The names an agency's wording may confuse with something smaller, or undefined for most agencies. */
function confusingNames(own: readonly string[], closures: readonly string[]): RegExp | undefined {
  const { part, kind, anyDate, clause } = compiled!;
  const isConfusing = (name: string) =>
    // One word, such as "ferry", may be the ordinary word.
    /[ -]/u.test(name) &&
    (part.test(name) ||
      kind.test(name) ||
      /\b(?:trains?|subway|streetcars?|boats?)\b/u.test(name) ||
      name.search(anyDate) >= 0 ||
      /\. /u.test(name));
  const pattern = (name: string) =>
    escaped(name)
      .replaceAll(String.raw`\.`, String.raw`\.?`)
      .replace(/[ -]+/gu, String.raw`[\s‐‑‒–—-]+`);
  const names = [
    // A numbered name is a road too.
    ...own.map((name) => ({
      name,
      before: /\d/u.test(name) ? String.raw`(?<!\b(?:on|along|near|at|of) )` : "",
    })),
    ...closures.map((name) => ({ name, before: clause })),
  ]
    // Without its article, a name never hides a longer one that starts at the next word.
    .map((entry) => ({ ...entry, name: entry.name.replace(/^the /u, "") }))
    .filter(({ name }) => isConfusing(name))
    .sort((a, b) => b.name.length - a.name.length);
  if (names.length === 0) return undefined;
  const either = names.map(({ name, before }) => before + pattern(name)).join("|");
  return new RegExp(
    String.raw`(?<![\p{L}\d])(?:${either})(?![\p{L}\d]|\s+#?\d|\s+cent(?:er|re)\b)`,
    "gimu",
  );
}
const confusing = new Map<string, RegExp | undefined>();

interface AgencyNames {
  readonly own: readonly string[];
  readonly closures: readonly string[];
  /** Marks the agency's own names that would otherwise read as something smaller. */
  readonly unconfused: (text: string) => string;
}
const agencyNames = new WeakMap<Agency, AgencyNames>();
function namesOf(agency: Agency): AgencyNames {
  let found = agencyNames.get(agency);
  if (!found) {
    compiled ??= compile();
    const own = [agency.name, agency.shortName].flatMap(spellings);
    const closures = (agency.alertInterpretation?.closureNames ?? []).flatMap(spellings);
    const id = [...own, "", ...closures].join("|");
    if (!confusing.has(id)) confusing.set(id, confusingNames(own, closures));
    const mask = confusing.get(id);
    found = {
      own: [...own, OWN],
      closures: [...closures, CLOSURE],
      unconfused: (text) =>
        mask
          ? text.replace(mask, (name) =>
              own.some((entry) => words(entry).replace(/^the /u, "") === words(name))
                ? OWN
                : CLOSURE,
            )
          : text,
    };
    agencyNames.set(agency, found);
  }
  return found;
}

/** Patterns for the agency's own names and, more strictly placed, for its `closureNames`. */
function patternsOf(own: readonly string[], closures: readonly string[]) {
  const joined = (names: readonly string[]) => [...new Set(names)].map(escaped).join("|");
  return {
    stated: () => patternsFor(joined(own)),
    closure: () =>
      closures.length > 1 ? patternsFor(compiled!.closureName(joined(closures))) : undefined,
  };
}

/** Names the month in "Friday, 1/1/2027", where the weekday proves which number is the month. */
const withNamedMonths = (text: string) =>
  text.replace(
    compiled!.numericDate,
    (written, weekday: string, gap: string, month: string, day: string, year: string) => {
      const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
      const isProven =
        date.getUTCMonth() === Number(month) - 1 && weekday.startsWith(WEEKDAYS[date.getUTCDay()]!);
      const name = date.toLocaleString("en-US", { month: "short", timeZone: "UTC" }).toLowerCase();
      return isProven ? `${weekday}${gap}${name} ${day}, ${year}` : written;
    },
  );

/** Parts a text's sentences that only say service runs from the rest, undefined without both. */
function partsOf(text: string, names: readonly string[]) {
  const sentences = sentencesOf(text);
  if (sentences.length < 2) return undefined;
  const isRunning = (sentence: string) =>
    compiled!.runsOn.test(
      withNamedMonths(names.reduce((rest, name) => rest.replaceAll(name, "buses"), sentence)),
    );
  const running = sentences.filter(isRunning);
  if (running.length === 0 || running.length === sentences.length) return undefined;
  const rest = sentences.filter((sentence) => !running.includes(sentence));
  return { running, rest, isRestFirst: rest[0] === sentences[0] };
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
  for (const { groups } of withNamedMonths(text).matchAll(compiled!.date)) {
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

/** What notices call each mode, in lowercase; "bus" stands for whichever one is read. */
const MODE_WORDS = {
  bus: "bus(?:es)?",
  rail: "(?:(?:light|commuter|heavy)[ -])?rail|trains?",
  subway: "subways?|(?:heavy[ -])?rail|trains?",
  streetcar: "streetcars?|trams?",
  ferry: "ferry|ferries|(?:(?:passenger|ferry) )?boats?",
} as const;
export type RunMode = keyof typeof MODE_WORDS;
const ANY_MODE = [...new Set(Object.values(MODE_WORDS))].join("|");

/** An agency's modes, where an express bus is a bus and an agency that declares none runs buses. */
export function runModes(modes: readonly TransitMode[] = ["bus"]): readonly RunMode[] {
  return [...new Set(modes.map((mode) => (mode === "express" ? "bus" : mode)))];
}

interface ModeReading {
  /** Rewrites a lowercase text so that the patterns, which know only buses, read this mode. */
  readonly say: (text: string) => string;
  /** Whether a text names this mode itself. */
  readonly isNamed: (text: string) => boolean;
  /** Whether a text speaks of other modes and not this one. */
  readonly isOther: (text: string) => boolean;
}
const modeReadings = new Map<string, ModeReading>();
function modeReading(mode: RunMode, ran: readonly RunMode[]): ModeReading {
  const isTrack = mode === "streetcar" && !ran.some((run) => run === "rail" || run === "subway");
  const id = `${mode}${isTrack}`;
  let found = modeReadings.get(id);
  if (!found) {
    const own = isTrack ? `${MODE_WORDS.streetcar}|${MODE_WORDS.rail}` : MODE_WORDS[mode];
    const ownWord = new RegExp(String.raw`\b(?:${own})\b`, "gu");
    const isOwn = new RegExp(ownWord.source, "u");
    const anyWord = new RegExp(String.raw`\b(?:${ANY_MODE})\b`, "u");
    // "bus and rail service" states each mode it joins.
    const joined = new RegExp(
      String.raw`\b(?:${ANY_MODE})(?:(?:,|,? (?:and|or|nor|&)) (?:${ANY_MODE}))+\b`,
      "gu",
    );
    const plural = (word: string) =>
      /(?:s|ferries)$/u.test(word) && word !== "bus" ? "buses" : "bus";
    found = {
      say: (text) =>
        text
          .replace(joined, (words) => (isOwn.test(words) ? `\uE000${plural(words)}` : words))
          .replace(ownWord, (word) => `\uE000${plural(word)}`)
          .replace(/(?<!\uE000)\bbus(?:es)?\b/gu, (word) =>
            mode === "bus" ? word : word === "bus" ? "shuttle" : "shuttles",
          )
          .replaceAll("\uE000", ""),
      isNamed: (text) => isOwn.test(text),
      isOther: (text) => anyWord.test(text) && !isOwn.test(text),
    };
    modeReadings.set(id, found);
  }
  return found;
}
const BUS_ONLY: ModeReading = { say: (text) => text, isNamed: () => false, isOther: () => false };

/** The selection that already bounds a notice, so a text may name it without meaning less. */
export type StatedWithin = "route" | "station";
const ROUTE = String.raw`(?:(?:bus|train|rail|ferry|streetcar) )?(?:routes?|lines?|rte) #?(?=[a-z\d]*\d|[a-z]\b)[a-z\d]+`;
const TODAY = String.raw`(?= ?(?:$|[.,;!]| today| tonight))`;
const WITHIN: Record<StatedWithin, RegExp> = {
  route: new RegExp(
    String.raw`^${ROUTE}(?: ?[:-]+ ?| (?:has|have|will have) (?=no )|$)|^(?:routes?|lines?) [^.:]{1,40}: |(?<=\bno )${ROUTE} | (?:on|for) (?:the )?${ROUTE}${TODAY}`,
    "gu",
  ),
  station: new RegExp(
    String.raw`^[^:.]{1,60}: | (?:at|to|from|serving) (?:the )?(?:[a-z\d'&-]+ ){1,5}(?:station|stop|terminal)${TODAY}`,
    "gu",
  ),
};
/** The words every statement of a stop has one of, in raw or plain text. */
const MAY_STOP =
  /\b(?:no\b|suspen|cancel|halt|paus|ceas|stopped|shut|clos(?:ed|ure)|out of service)|(?:\bnot|n['’]t)\b[^.]{0,40}\b(?:operat|run|provid|in service|in operation)/iu;
/** What a statement says has stopped, in any mode's words, unless it is the agency by name. */
const SERVED = new RegExp(
  String.raw`\b(?:services?|routes|transit|operations|transportation|trips?|system|network|we|${ANY_MODE})\b`,
  "u",
);
/** The words of `part` that no mode's reading changes, which bound a line to less in all of them. */
const SMALLER_PART =
  /\b(?:(?<!\bfixed[- ])route(?! (?:service|system|network|bus(?:es)?)\b)|line|trip|detour\w*|station|terminal|(?<!^)via)\b/u;
const withoutDenials = (line: string) =>
  RAISE_EXEMPT_CLAUSES.reduce((rest, clause) => rest.replace(clause, " . "), line);
/** A title that only names the route a notice selects. */
const ROUTE_TITLE =
  /^(?:(?:bus|train|rail|ferry|streetcar) )?(?:routes?|lines?) (?!.*\b(?:detour\w*|re-?rout\w*|stops?)\b)[^.:]{1,40}$/u;

/** A French text that stops the whole métro and says nothing else. */
const FRENCH_METRO_STOP =
  /^\s*(?:il n['’]y (?:a|aura) )?aucun service de m[ée]tro( aujourd['’]hui)?\s*[.!]*\s*$/iu;

/** A title that says nothing about what has stopped. */
const BARE_HEADING = /^\s*(?:(?:transit|service) alert|alerte|avis|m[ée]tro)\s*[:.!]*\s*$/iu;

/**
 * The patterns know only English, so a métro stop would otherwise read as every mode's. Any other
 * words may stop the buses too, so they keep the wider reading.
 */
function withMetroStopInEnglish(alert: GenericAlert): GenericAlert {
  const inEnglish = (text: string) => {
    const stop = FRENCH_METRO_STOP.exec(text.normalize("NFC"));
    return stop && `No subway service${stop[1] ? " today" : ""}`;
  };
  const title = BARE_HEADING.test(alert.title) ? alert.title : inEnglish(alert.title);
  const description = alert.description ? inEnglish(alert.description) : alert.description;
  return title === null || description === null ? alert : { ...alert, title, description };
}

/**
 * The modes a notice plainly says have stopped today, read as `statesWholeServiceStop` does.
 * A statement about every service stops each mode the agency runs.
 */
export function stoppedModes(
  published: GenericAlert,
  timeZone: string,
  agency: Agency = {},
  now?: number,
  within?: StatedWithin,
): readonly RunMode[] {
  const alert = withMetroStopInEnglish(published);
  const notice = readNotice(alert, agency, within);
  if (!notice) return [];
  const ran = runModes(agency.modes);
  // Buses are what the patterns read as written.
  if (ran.length === 1 && ran[0] === "bus")
    return statesStop(alert, notice, timeZone, now, BUS_ONLY) ? ran : [];
  return ran.filter((mode) => statesStop(alert, notice, timeZone, now, modeReading(mode, ran)));
}

/** A notice's words before any one mode is read from them, the title first. */
interface NoticeText extends AgencyNames {
  /** Each line in full, which tells the modes it names. */
  readonly full: readonly string[];
  /** Each line without the selection that bounds the notice. */
  readonly lines: readonly string[];
}

/** Undefined where no line could state a stop, which spares most notices every costlier pattern. */
function readNotice(
  alert: GenericAlert,
  agency: Agency,
  within: StatedWithin | undefined,
): NoticeText | undefined {
  // Its closed days are already added beside it.
  if (alert.sourceFields?.closedDaysRead) return undefined;
  if (!MAY_STOP.test(alert.title ?? "") && !MAY_STOP.test(alert.description ?? ""))
    return undefined;
  const names = namesOf(agency);
  const plainly = (text: string) =>
    key(text.replace(/\[([^\]]*)\]\([^)]*\)/gu, "")).replace(DASHES, "-");
  const full = [
    plainly(names.unconfused(withHolidayNames(alert.title ?? ""))),
    ...sentencesOf(
      names
        .unconfused(withHolidayNames(alert.description ?? ""))
        .replace(/^\[[^\]]*\]\([^)]*\)$/gmu, ""),
    ).map(plainly),
  ];
  const lines = within ? full.map((line) => line.replace(WITHIN[within], "")) : full;
  if (within === "route" && ROUTE_TITLE.test(full[0]!)) lines[0] = "";
  const allNames = [...names.own, ...names.closures];
  const mayState = (line: string) =>
    MAY_STOP.test(line) &&
    !SMALLER_PART.test(withoutDenials(line)) &&
    (SERVED.test(line) || allNames.some((name) => line.includes(name)));
  return lines.some(mayState) ? { ...names, full, lines } : undefined;
}

/**
 * True when a notice plainly says that everything the agency runs has stopped today. The day is
 * the notice's update, which page readers set to the time of the read. Naming a route, stop,
 * station, trip or detour bounds the statement, and so does any wording this can't place. The
 * agency may go by its name, its short name or one of its `closureNames`. A stop of one mode is
 * everything only where the agency runs no other.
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
  return stoppedModes(alert, timeZone, agency, now).length === runModes(agency.modes).length;
}

function statesStop(
  alert: GenericAlert,
  notice: NoticeText,
  timeZone: string,
  now: number | undefined,
  { say, isNamed, isOther }: ModeReading,
): boolean {
  // The names are read as the text is, so one that holds a mode's word still matches.
  const own = notice.own.map(say);
  const closures = notice.closures.map(say);
  const names = [...own, ...closures].sort((a, b) => b.length - a.length);
  const { stated: agencyPatterns, closure } = patternsOf(own, closures);
  const { part, centerShut, kind, qualified, paratransitOnly, partDay, running } = compiled!;
  const {
    denied,
    office,
    placed,
    noBuses,
    serviceStops,
    service,
    place,
    dayThenPlace,
    anyDate,
    dateAlone,
    general,
    smaller,
    noMore,
    runs,
    stopWord,
    servedWord,
    fromNow,
    openEnded,
  } = compiled!;
  /** What a closure name's statement says, unless a place bounds it. */
  const closureStatement = (text: string, pattern: RegExp | undefined) => {
    const found = pattern?.exec(text);
    return found && !placed.test(text.slice(found.index)) ? found[0] : undefined;
  };
  const wholeStatement = (text: string) =>
    stopWord.test(text) && (servedWord.test(text) || names.some((name) => text.includes(name)))
      ? (agencyPatterns().whole.exec(text)?.[0] ?? closureStatement(text, closure()?.whole))
      : undefined;
  const today = localDate(now ?? alert.updatedAt, timeZone);
  const posted = now === undefined ? today : localDate(alert.startsAt || alert.updatedAt, timeZone);
  const [title = "", ...lines] = notice.lines.map(say);
  const isBounded = [title, ...lines].some((line) => part.test(line) && !centerShut.test(line));
  /** A line about other modes, whatever the agency's own name holds. */
  const isAboutOther = (index: number) =>
    isOther(
      [...notice.own, ...notice.closures].reduce(
        (rest, name) => rest.replaceAll(name, " "),
        notice.full[index]!,
      ),
    );
  // Service that runs today contradicts a stop of everything.
  const isContradicted = () =>
    now !== undefined &&
    [title, ...lines].some((line, index) => {
      if (!running.test(line) || isAboutOther(index) || denied.test(line)) return false;
      if (/\bparatransit\b/u.test(line)) return false;
      const parts = partsOf(line, names);
      return (parts ? [parts.rest.join(" "), ...parts.running] : [line]).some(
        (part) => running.test(part) && coversToday(part, today, posted) !== false,
      );
    });
  const statesNoBuses = (text: string) => {
    const found = text.includes("buses will") ? noBuses.exec(text) : undefined;
    if (!found || place.test(text.slice(0, found.index))) return false;
    const { whose } = found.groups!;
    return (
      !whose || /^(?:city|transit)$/u.test(whose) || own.includes(whose) || closures.includes(whose)
    );
  };
  const isGeneral = (text: string) =>
    (
      names
        // A longer name goes before one it holds.
        .reduce((rest, name) => rest.replaceAll(name, " "), text)
        .replace(anyDate, " ")
        .match(/[\p{L}\d']+/gu) ?? []
    ).every((word) => general.has(word) || /^\d+(?:st|nd|rd|th)?$/u.test(word));
  const isTitleBounded = () =>
    part.test(title) || (kind.test(title) && !isGeneral(title) && !wholeStatement(title));
  /** "Service" is everything only where neither what leads to it nor what follows names less. */
  const statesService = (text: string, index: number, all: readonly string[]) => {
    const found = serviceStops.test(text) ? service.exec(text) : undefined;
    if (!found || place.test(text)) return false;
    const lead = text
      .slice(0, found.index)
      .replace(/^(?:due to|because of|as a result of|owing to) [^,]+,/u, "");
    return (
      [...all.slice(0, index), lead].every(isGeneral) &&
      ![text, ...all.slice(index + 1)].some((line) => smaller.test(line))
    );
  };
  const statesNoMore = (text: string, all: readonly string[]) =>
    noMore.test(text) &&
    !all.some((line) => runs.test(line.replace(noMore, ""))) &&
    !statesAddedService([alert.title, alert.description]);
  const isStated = [title, ...lines].some((line, index, all) => {
    const text = withoutDenials(line);
    if (part.test(text)) return false;
    const stated = wholeStatement(text);
    const isBare = () =>
      (/\b(?:services?|buses)\b/u.test(text) &&
        (/\bno\b/u.test(text) || stopWord.test(text)) &&
        ((agencyPatterns().bare.test(text) && !dayThenPlace.test(text)) ||
          !!closureStatement(text, closure()?.bare))) ||
      statesNoBuses(text) ||
      statesNoMore(text, all) ||
      statesService(text, index, all);
    if (!stated && (isBounded || !isBare())) return false;
    if (qualified.test(text) && !paratransitOnly.test(text)) return false;
    if (now !== undefined) {
      if (partDay.test(text)) return false;
      const mayMeanOffice = all.slice(0, index + 1).some((entry) => office.test(entry));
      if (mayMeanOffice && stated && /\bclosed\b/u.test(stated)) return false;
    }
    // A title about another mode bounds no line that names this one.
    if (index > 0 && isTitleBounded() && !(isAboutOther(0) && isNamed(notice.full[index]!)))
      return false;
    const above = all[index - 1];
    // The days that service runs are none of the days it stops.
    const stating = (stated: string) => apartFromRunning(stated)?.stopped ?? stated;
    // Nor are they in a title that holds several sentences.
    const parts = partsOf(text, names);
    if (parts) {
      const rest = stating(parts.rest.join(" "));
      const named = coversToday(rest, today, posted);
      if (named !== undefined) return named;
      const isNow = (sentence: string) =>
        MAY_STOP.test(sentence) &&
        (fromNow.test(sentence) || (parts.isRestFirst && openEnded.test(sentence)));
      if (parts.rest.some(isNow)) {
        const holds = coversToday(rest, today, posted, posted) === true;
        if (holds || parts.isRestFirst) return holds;
      }
    }
    const [own, heading] = [stating(text), stating(title)];
    // A day named apart from the statement starts it, and the statement may give the end.
    const days =
      coversToday(own, today, posted) ??
      (index > 1 && above && dateAlone.test(above)
        ? coversToday(`${above}. ${own}`, today, posted)
        : undefined) ??
      coversToday(`${heading}. ${own}`, today, posted);
    return days ?? coversToday(own, today, posted, posted) === true;
  });
  return isStated && !isContradicted();
}
