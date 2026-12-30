import type { AlertInterpretationConfig } from "~/agencies/types";
import { withoutOtherNumbers } from "./otherNumbers";

type MentionedRoutes = NonNullable<AlertInterpretationConfig["mentionedRoutes"]>;

const NUMBER = String.raw`\d{1,4}[a-z]?(?![\p{L}\p{N}]|:\d)`;
const JOINER = String.raw` ?(?:, ?(?:(?:and|y) |& ?)?|(?:and|y) |& ?|/ ?|\+ ?)`;
/** A count or a clock time, as in "run 15 minutes late". */
const UNIT = String.raw`(?! ?-?(?:min|minutes?|mins|hours?|hrs?|days?|weeks?|times?|trips?|percent|%|[ap]\.?m)(?!\p{L}))`;
/** A road, stop or building number says nothing about a route. */
const OTHER_LABEL = String.raw`(?:i|sr|ct|us|rt|rte|hwy|highway|interstate|state road|state route|exit|exits|stop|gate|bay|pier|unit|suite)[ .#-]{0,3}`;
/** A highway may be written with its state, as in "NY Route 68". */
const STATE_CODE =
  "state|us|al|az|ar|ca|ct|fl|ga|ia|il|ky|ma|md|mi|mn|mo|ms|mt|nc|nd|nh|nj|nm|nv|ny|pa|ri|sc|sd|tn|tx|ut|va|vt|wa|wi|wv|wy";
const NUMERIC_DATE =
  /(?<![\d/])\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?(?![\d/])|\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/gu;
/** Missing text could name another route. A "Read more..." link hides nothing. */
const CUT = /(?<!\bread ?(?:on|more) ?|…|\.)(?:\.{3}|…)/iu;

const EDGE = String.raw`(?![\p{L}\p{N}])`;
const words = (list: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${list})${EDGE}`, "u");
const starting = (list: string) => new RegExp(`^(?:${list})${EDGE}`, "u");

const LOSS = String.raw`delays?|detours?|reroutes?|closures?|cancell?ations?|suspensions?|relocations?|removals?|impacts?|changes?|adjustments?`;
const DAY = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)days?|today|tonight|tomorrow|weekdays?|weekends?|(?:jan|febr)uary|march|april|may|june|july|august|(?:septem|octo|novem|decem)ber|(?:jan|feb|mar|apr|aug|sept?|oct|nov|dec)|\d[\d:]*(?:st|nd|rd|th|am|pm)?|[ap]\.?m`;
const WAY = "(?:north|south|east|west|in|out)bound";
const AUX = "is|are|was|were|will|won't|has|have|can|cannot|isn't|aren't|do|does|don't|doesn't";
/** Any word that reports something. What it's about must then be known. */
const REPORT = String.raw`${AUX}|be|been|had|no|not|never|out|down|late|off|early|\p{L}{2,}ed|\p{L}{3,}ing|${LOSS}|closes?|cancels?|suspends?|runs?|operates?|ends?|begins?|starts?|resumes?|schedules?|holiday`;
const REPORTS = words(REPORT);
const AUXILIARY = words(AUX);
const SERVED = String.raw`(?:will|are|is) (?:not|no longer) be(?:ing)? serv(?:ed|iced)|(?:will|are) (?:not|no longer) serv(?:ed|iced)|will not be available|will be (?:missed|skipped|unavailable)`;

/** A service, vehicle or rider besides the named route's, or a word that sets the route apart. */
const OTHERS = words(
  String.raw`services?|bus|buses|routes?|lines?|shuttles?|trolleys?|trams?|trains?|rail|ferry|ferries|vans?|paratransit|microtransit|dial-a-ride|on-demand|transit(?! cent(?:er|re))|system|network|operations|all|any|every\p{L}*|others?|otherwise|another|rest|remaining|else\p{L}*|throughout|\p{L}+-?wide|several|many|most|multiple|various|some|both|either|neither|also|too|anywhere|as (?:well|is|are)|includ\p{L}*|except\p{L}*|exclud\p{L}*|besides|aside|apart|only|just|alone|solely|nothing|instead of|in place of|replac\p{L}*|substitut\p{L}*|appl(?:y|ies)|along with|joined|same|in addition|extend\p{L}*|holiday|fares?|affect\p{L}*|we|we're`,
);

/** Wording about the named route's own notice, buses and stops, put plainly. */
const PLAINER: readonly (readonly [RegExp, string])[] = [
  [/<> (?:(?:north|south|east|west)(?:bound)?|(?:in|out)bound|[ns]b)\b/gu, "<>"],
  [/\bbetween <>(?: at [^.,]{1,60}?)? and <>/gu, "on <>"],
  [/\bbetween (?=[^<.,;\n]{1,60}? and )[^<.,;\n]*? and /gu, "at "],
  [
    /\b(?:rider ?alert|(?:service|route|rider) (?:updates?|alerts?|notices?|advisory|advisories))\b/gu,
    "notice",
  ],
  [/\b(?:service|route) (?=(?:changes?|adjustments?|detours?)\b)/gu, ""],
  [/\b(not|longer|to|will) service\b(?! be\b)/gu, "$1 serve"],
  [/\b(?:bus(?:es)?|service|trips?|runs?) (?:on|of|for|to|along|with) (?=(?:the )?<>)/gu, ""],
  [/(?<=<>) (?:bus(?:es)?|service)\b|\broutes? (?=<>)/gu, ""],
  [
    /(?<=<> (?:is|are|will (?:be|go)) (?:\p{L}+ )?)(?:out of|hourly|limited|reduced) service\b/gu,
    "limited",
  ],
  [/\breplacement project\b/gu, "project"],
  [/\b(?:(?:bus|all(?: regular| other)?|every|individual) )?(stops?|shelters?)\b/gu, "$1"],
  [/\bthe bus\b(?! (?:system|network|service))|^bus(?= (?:is|will)\b)/gu, "it"],
  [
    /\b(?:the (?:following|regular|normal)|its|this|back on|regular|normal)(?: regular| normal)? route\b/gu,
    "its way",
  ],
  [
    /\bany inconvenience\b|\ball (?:day|the way)\b|\blive bus tracking\b|\bevery \d+[ -]?(?:hours?|minutes?)\b|\brest of the (?:day|night|evening)\b|, we are working on [^.\n]*|\bjust (?=past|north|south|east|west|before|after)|\bboth (?=<>)|\bcustomer service\b|\bservice will return to normal\b/gu,
    "",
  ],
  [/\bstops? #?\d[\d,#& ]*(?= )/gu, "stops"],
  // A list of stops is one subject, however long.
  [
    new RegExp(
      String.raw`\bstops(?:(?!${words(REPORT).source}|${OTHERS.source})[^.;\n])* (?:${SERVED})`,
      "gu",
    ),
    "stops will be missed",
  ],
];

/** A cause names no one it affects. */
const CAUSE = String.raw`(?:due to|because of|during|returning from) `;
const CAUSE_FIRST = new RegExp(
  String.raw`${CAUSE}(?:(?!${words(`${AUX}|clos(?:ed|es)|suspen\\p{L}*|cancel\\p{L}*|delay\\p{L}*`).source}|${OTHERS.source})[^,;:<])*(?:,|(?=<>))`,
  "gu",
);
const CAUSE_LAST = new RegExp(String.raw`\b${CAUSE}(?:(?!${AUXILIARY.source})[^,;:<])*$`, "u");

/** What may stand before a route: a heading, a date, or a loss tied to that route. */
const LEAD = new RegExp(
  String.raw`^(?:(?:${DAY}|notices?|alerts?|updates?|reminder|attention|please|note|be|advised|that|effective|immediately|beginning|starting|until|through|there|will|no|the|following|last|first|a|an|on|in|at|from|to|additional|temporary|permanent|possible|ongoing|stops?|riders?|passengers?|customers?|${WAY}|road|(?:${LOSS})(?: (?:today|tonight))?(?: in[- ]effect)?(?: (?:for|on|to|of|between)(?: the)?)?(?= ?$))${EDGE}[ ,:-]*)*$`,
  "u",
);

const STREET = String.raw`(?:(?!(?:on|at|to|from|in|and)\b)[\p{L}\p{N}'-]+ ){1,4}(?:st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|pkwy|parkway|bridge|hwy|highway)`;
const LEADING_DAYS = new RegExp(
  String.raw`^(?:(?!\d)(?:${DAY})(?: \d{1,2}(?:st|nd|rd|th)?)?(?: 20\d\d)? )+`,
  "u",
);
/** A clause that plainly goes on about the route just named. */
const GOES_ON = starting(
  String.raw`it|its|they|this|these|travel times|the (?:${WAY} )?(?:stops?|closure)|(?:the )?(?:detour|reroute)|the (?:last|first)(?: \p{L}+){0,3} trip|(?:the following )?stops?|which|expect|expected|estimated|delayed by|there is no|(?:please )?use|(?:temporary|permanent|possible) (?:${LOSS})|(?:passengers|riders|customers) (?:will need|should|must|may|can|are (?:asked|encouraged|advised))|there will be (?:no |a )?\d[\d:]*(?:am?|pm?)?|\d{1,2}:\d\d (?:${AUX})|${STREET} (?:is|are|will be|has been) closed(?! to)`,
);
const PLACE_OR_TIME = new RegExp(`^(?:${STREET}|${DAY}|\\d)${EDGE}`, "u");
const REPORT_FIRST = starting(REPORT);
const HEADS_ON = starting(
  String.raw`until|from|to|at|on|in|by|for|via|toward|towards|through|after|before|near|left|right|turn|continue|proceed|board|return|passengers|riders|customers|however|effective|beginning|starting|${WAY}`,
);
const STOP_NOTE = words(String.raw`stops? (?:${LOSS}|deactivations?)`);
const COURTESY = starting(
  "(?:we (?:sincerely )?apologi[sz]e|we(?: are|'re) sorry|sorry|apologies)(?: for (?:the |this |these )?\\p{L}+)?|we appreciate|thank|thanks|your safety|please (?:call|contact|visit|see|plan|refer|check|allow|adjust)|for (?:more|further|additional|questions|information|assistance|details)|call|contact|visit|see|details|read (?:on|more)|happy|enjoy|if you",
);
/** "Expect delays on MAX" or "Cancellations today", in a sentence of its own. */
const LOSS_AT_LARGE = new RegExp(
  `^(?:delay(?!ed by)|cancel|clos|suspen)|${words(`(?:${LOSS}) (?:on|for|to|across|in)`).source}`,
  "u",
);
/** A route said only to run may be the only one that does. */
const RUNS =
  /^ (?:(?:is|are|will|still|be|now|has|service) )*(?:run|operat|remain|continu|keep|resum|open|normal|regular|unaffected|exempt|free|return|back|on time|first|the (?:first|last))/u;
const IS_SPARED =
  /\b(?:not|no longer) (?:been? |being )?(?:detour|cancel|delay|suspend|clos|reroute)/u;
const RUNS_BADLY = words(
  String.raw`late|behind|modified|not|no longer|limited|reduced|hourly|detour\p{L}*|delay\p{L}*|(?<!regular |normal |usual )schedules?`,
);
/** Codes and colours that look like another route, in text that isn't all capitals. */
const CODE =
  /(?<![\p{L}\p{N}&'-])(?!(?<=\b(?:toward|to|from|at) )[A-Z]TC\b)(?!(?:NORTH|SOUTH|EAST|WEST|GO|GPS|[A-Z]*DOT|AM|PM|US|SR|NB|SB|EB|WB|NE|NW|SE|SW|ADA|TBD|ID|TV|RD|ST|AVE|DR|BLVD|HWY)(?![\p{L}\p{N}]))(?:[A-Z]{2,5}\d{0,2}|[A-Z]\d{1,2})(?![\p{L}\p{N}])/u;
const COLOUR = new RegExp(
  String.raw`${words("red|orange|yellow|gold|green|blue|purple|pink|brown|silver|black|white|gray|grey").source}(?!(?: \p{L}+)? (?:st|street|ave|avenue|blvd|rd|road|dr|drive|ln|lane|way|bridge|hill|lot)${EDGE})`,
  "u",
);
/** Only English is read. */
const OTHER_LANGUAGE = words(
  "por|para|que|está|están|estará|será|serán|habrá|hasta|desde|aucun|pas",
);
const GRAVE = words(
  String.raw`is|are|will|no|not|clos\p{L}*|cancel\p{L}*|suspen\p{L}*|detour\p{L}*|delay\p{L}*|late`,
);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
const tidy = (text: string) =>
  text
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[^\S\n]+/gu, " ");
const plain = (text: string) => tidy(text).toLowerCase();
const idsByLabel = (labels: MentionedRoutes["labels"] = {}) =>
  new Map(Object.entries(labels).map(([label, ids]) => [plain(label), [ids].flat()]));
const longestFirst = (texts: readonly string[]) =>
  `(?:${[...texts]
    .sort((a, b) => b.length - a.length)
    .map(escaped)
    .join("|")})`;

/** Whether a clause is about the route named before it, or reports nothing. */
function staysOnRoute(clause: string, position = 1): boolean {
  const said = clause.replace(CAUSE_LAST, "").replace(LEADING_DAYS, "").trim();
  if (!said || GOES_ON.test(said)) return true;
  // "Seaside Loop" on its own may be a route nobody declared.
  if (!REPORTS.test(said)) return HEADS_ON.test(said) || PLACE_OR_TIME.test(said);
  // Inside a sentence the route is still the subject: "Route 9 is detoured and will not serve Main".
  if (position > 0 && REPORT_FIRST.test(said)) return true;
  return STOP_NOTE.test(said) ? !AUXILIARY.test(said) : HEADS_ON.test(said) && !GRAVE.test(said);
}
const clausesOf = (text: string) =>
  text
    .split(/[,;/&+()]|:(?!\d)| - |\b(?:and|or|but|however|while|with|plus|as|whereas|then)\b/u)
    .map((part) => part.trim());

/** Whether every part of a sentence is about the routes it names, or those just named. */
function isAccountedFor(sentence: string, hasNamed: boolean): boolean {
  if (COURTESY.test(sentence)) {
    const rest = sentence.replace(COURTESY, "");
    return !GRAVE.test(rest) && !OTHERS.test(rest);
  }
  if (OTHERS.test(sentence)) return false;
  const said = sentence.replace(CAUSE_FIRST, "").trim();
  const at = said.indexOf("<>");
  if (at === -1) {
    if (!hasNamed) return !REPORTS.test(sentence);
    const isSubject = GOES_ON.test(said);
    return (
      !LOSS_AT_LARGE.test(said) &&
      clausesOf(said).every((clause, position) => staysOnRoute(clause, isSubject ? position : 0))
    );
  }
  if (!LEAD.test(said.slice(0, at))) return false;
  const after = said.slice(at + 2);
  if (IS_SPARED.test(after) || (RUNS.test(after) && !RUNS_BADLY.test(after))) return false;
  // "Route 9, MAX" and "Route 9 C3" list something unread.
  if (/^ ?#?(?:\d|[a-z]\d?(?![\p{L}\p{N}']))/u.test(after)) return false;
  const listed = /^ ?(?:[,/&+]|and\b|or\b) ?(.*)$/u.exec(after)?.[1];
  if (listed !== undefined && !listed.startsWith("<>")) {
    const next = clausesOf(listed)[0]!;
    if (!HEADS_ON.test(next) && !(REPORTS.test(next) && staysOnRoute(next))) return false;
  }
  const [, ...clauses] = clausesOf(after);
  return clauses.every((clause) => clause.startsWith("<>") || staysOnRoute(clause));
}

/**
 * The routes an untagged notice names, or none when anything in it may reach riders of another
 * route. Every sentence must name its route, go on about the one before, or report nothing.
 */
export function mentionedRoutes(
  title: string,
  description: string,
  { labels, words: routeWords = [], names, roadNumbers = [] }: MentionedRoutes,
  agencyNames: readonly string[],
): string[] {
  const flat = (text: string) => text.replace(/\s+/gu, " ").trim();
  // A title cut from the description loses nothing.
  const start = flat(title).replace(/ ?…$/u, "");
  const published = flat(description).includes(start) ? description : `${title}\n${description}`;
  const text = published
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "\n$1\n")
    .replace(/\bhttps?:\/\/\S+/gu, " ")
    .replace(/\b(St|Rd|Ave|Dr|Ln|Blvd)\. (?=(?:will|is|are)\b)/gu, "$1 ");
  if (CUT.test(text)) return [];
  const lines = text.split("\n");

  const byLabel = idsByLabel(labels);
  const byName = idsByLabel(names);
  const lettered = [...byLabel.keys()].filter((label) => !/^\d+[a-z]?$/u.test(label));
  const item =
    lettered.length > 0
      ? String.raw`(?:(?<![\p{L}\p{N}])${longestFirst(lettered)}(?![\p{L}\p{N}'])|${NUMBER})`
      : NUMBER;
  const roads = new Set(roadNumbers.map(plain));
  const routeIds = new Set<string>();
  let isUnclear = false;
  const own = agencyNames.length > 0 ? longestFirst(agencyNames.map(plain)) : "(?!)";
  let rest = tidy(text);
  if (OTHER_LANGUAGE.test(rest.toLowerCase())) return [];
  if (byName.size > 0) {
    const name = new RegExp(
      String.raw`(?<![\p{L}\p{N}])(?:the )?(${longestFirst([...byName.keys()])})(?![\p{L}\p{N}])`,
      "giu",
    );
    rest = rest.replace(name, (_, found: string) => {
      for (const id of byName.get(plain(found)) ?? []) routeIds.add(id);
      return "<>";
    });
  }
  if (routeWords.length > 0) {
    const word = `${longestFirst(routeWords.map(plain))}(?:s|\\(s\\))?`;
    const mention = new RegExp(
      String.raw`(?<!\b(?:${STATE_CODE}) )(\b(?:trips?|runs?) (?:on|of|for|along) (?:the )?)?\b(${word})([.:]{0,2} ?#?)(${item}(?:${JOINER}#?${item})*)${UNIT}`,
      "giu",
    );
    rest = rest.replace(
      mention,
      (_, trip: string | undefined, label: string, mark: string, list: string) => {
        let isPlace = true;
        let holdsRoad = false;
        for (const [number] of list.matchAll(new RegExp(item, "giu"))) {
          const ids = byLabel.get(plain(number));
          const mayBeRoad =
            !trip &&
            !mark.includes("#") &&
            roads.has(plain(number)) &&
            /^r(?:oute|te?)/iu.test(label);
          // A road no bus is numbered after is only a place.
          if (mayBeRoad && !ids) {
            holdsRoad = true;
            continue;
          }
          isPlace = false;
          if (!ids || mayBeRoad) isUnclear = true;
          else for (const id of ids) routeIds.add(id);
        }
        if (holdsRoad && !isPlace) isUnclear = true;
        return `${trip ?? ""}${isPlace ? "road" : "<>"}`;
      },
    );
  }
  if (isUnclear || routeIds.size === 0) return [];
  const others = rest.replace(new RegExp(String.raw`\b${own}(?![\p{L}\p{N}])`, "giu"), "");
  if (COLOUR.test(others.toLowerCase())) return [];
  if (others.split("\n").some((line, at) => /\p{Ll}/u.test(lines[at]!) && CODE.test(line)))
    return [];

  rest = rest
    .toLowerCase()
    .replace(NUMERIC_DATE, "today")
    .replace(/[^\S\n]+/gu, " ");
  const loose = new RegExp(
    String.raw`(?<![\p{L}\p{N}:.$'])(?<!\b${OTHER_LABEL})(${item})(?!\.\p{L})${UNIT}`,
    "gu",
  );
  if ([...withoutOtherNumbers(rest).matchAll(loose)].some(([, found]) => byLabel.has(found!)))
    return [];
  rest = rest
    .replace(
      new RegExp(
        String.raw`\b${own} will (?:discontinue|detour|reroute|cancel) (?=(?:the )?<>)`,
        "gu",
      ),
      "",
    )
    // "Harbor Transit Route 9" is the route; "Harbor Transit is closed" isn't.
    .replace(
      new RegExp(
        String.raw`\b${own}(?:'?s)? (?=(?:routes? )?<>|(?:service|rider|stops?|bus stops?) )|(?<=\b(?:with|riding|call|contact) )${own}|(?<=[.!?\n] ?)${own}(?=\s*$)`,
        "gu",
      ),
      "",
    );
  let hasNamed = false;
  rest = rest.replace(/ (?=(?:we (?:sincerely )?apologi[sz]e|thank you for)\b)/gu, "\n");
  for (const raw of rest.split(/[.!?]+(?=\s|$)|(?<=\p{L}{4})\.(?=\p{L}{4})|[\n|•*]/u)) {
    const sentence = PLAINER.reduce((said, [from, to]) => said.replace(from, to), raw.trim())
      .replace(/^[^\p{L}\p{N}<]+|[^\p{L}\p{N}>)]+$/gu, "")
      .replace(/ +/gu, " ");
    if (sentence && !isAccountedFor(sentence, hasNamed)) return [];
    hasNamed ||= sentence.includes("<>");
  }
  return [...routeIds];
}
