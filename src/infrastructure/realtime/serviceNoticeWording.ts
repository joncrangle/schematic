/** Completeness, scope and service-loss checks for service page notices. */

const CLOSED_DOCUMENT = /<\/html\s*>(?:\s|<!--[\s\S]*?-->)*$/iu;
/** The category that marks a notice restricting stops while routes keep running. */
export const STOP_NOTICE_CATEGORY = "Stop notice";
/** The category that marks a notice stating that service is lost. */
export const SERVICE_LOSS_CATEGORY = "Service loss";

const WORD = "[\\p{L}\\p{M}\\p{N}_'’]+";
const GAP = "[\\s,&/().\\-]+";
/** Deliberately broad: a false loss over-alerts, a missed one hides a disruption. */
const SERVICE_LOSS = new RegExp(
  [
    `\\b(?:no|without)\\b(?:${GAP}${WORD}){0,8}?${GAP}(?:services?|servicing|bus(?:es)?|trains?|shuttles?|routes?|transit)\\b`,
    `(?:\\b(?:not|never|cannot|wont)|n['’]t)\\b(?:${GAP}${WORD}){0,3}?${GAP}(?:run(?:s|ning)?|operat(?:e|es|ed|ing|ion|ional)|servic(?:e|es|ed|ing)|serv(?:e|es|ed|ing)|provided|offered|available)\\b`,
    "\\bsuspen(?:d|ds|ded|ding|sions?)\\b",
    "\\bcancel(?:s|ed|led|ing|ling|ations?|lations?)?\\b",
    "\\bclos(?:ed|es|ing|ures?)\\b",
    "\\b(?:will|shall|to)\\s+(?:be\\s+)?close\\b",
    "\\bout[\\s\\-]+of[\\s\\-]+(?:service|operation)\\b",
    "\\b(?:discontinu(?:e|es|ed|ing|ation)|halt(?:s|ed|ing)?|unavailable)\\b",
    "\\b(?:stop(?:s|ped|ping)?\\s+(?:running|operating)|ceas(?:e|es|ed|ing)|shut(?:s|ting)?[\\s\\-]*downs?)\\b",
    "\\bunable\\s+to\\s+(?:run|operate|serve|provide)\\b",
  ].join("|"),
  "iu",
);

/** Wording that reaches beyond one stop, so a notice carrying it is never stop scoped. */
const WIDE = new RegExp(
  [
    "\\b(?:any|all|every|each|both)\\s+(?:of\\s+)?(?:the\\s+)?(?:bus\\s+)?(?:stops?|locations?)\\b",
    "\\b(?:system|city|network)[\\s\\-]*wide\\b",
    "\\b(?:entire|whole)\\s+(?:system|network|city)\\b",
    "\\b(?:any|every)where\\b",
    "\\bat\\s+(?:the\\s+)?(?:[0-9]{1,2}(?::[0-9]{2})?\\s*[ap]\\.?m\\b|[0-9]{1,2}:[0-9]{2}\\b|(?:noon|midnight|midday|night|dawn|dusk|sunrise|sunset|all\\s+(?:times|hours)|any\\s+time|this\\s+time|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|week(?:day|end)s?|holidays?|christmas|thanksgiving|new\\s+year|easter|halloween|independence\\s+day|memorial\\s+day|labor\\s+day|veterans\\s+day)\\b)",
    "\\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?)\\b",
  ].join("|"),
  "iu",
);

/** Street abbreviations whose period would otherwise end a sentence. */
const ABBREVIATION = /\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy|N|S|E|W)\./giu;
const SENTENCE_END = /[.!?;\n]+|:(?![0-9])/u;
/** The only openings that make a sentence about one stop. */
const STOP_LEAD = [
  "(?:there\\s+(?:is|will\\s+be)\\s+)?no\\s+(?:(?:route\\s+[0-9a-z]+|bus|transit|shuttle)\\s+)?(?:service|buses)(?:\\s+(?:is\\s+|will\\s+be\\s+)?available|(?:\\s+will)?(?:\\s+be)?\\s+stop(?:s|ping)?)?",
  "(?:(?:route\\s+[0-9a-z]+|buses|the\\s+bus)\\s+)?(?:will\\s+not|won['’]t|will\\s+no\\s+longer|do(?:es)?\\s+not|(?:is|are)\\s+not)(?:\\s+be)?\\s+(?:stop(?:ping)?|serv(?:e|ing|icing))",
  "(?:(?:bus\\s+)?service|buses)\\s+(?:(?:is|are|will\\s+be|has\\s+been)\\s+)?(?:temporarily\\s+)?(?:suspended|cancell?ed|unavailable|not\\s+available)",
].join("|");
const STOP_TAIL =
  "(?:\\s+(?:today(?:\\s+only)?|tonight|until\\s+further\\s+notice|(?:until|through|from|on|starting|beginning)\\s+[0-9][0-9/ \\-]*))?";
/** Sentences that may sit beside a stop restriction without widening it. */
const STOP_COMPANION =
  /^(?:effective(?:\s+(?:immediately|today|from|until|through|to|further|notice|[0-9/–-]+))*|(?:please\s+)?(?:use|board\s+at)\s+[^,&]{1,80}\s+(?:instead|stop)|(?:please\s+)?(?:use|board\s+at)\s+stop\s*#\s*[0-9]+)$/iu;

const unabbreviated = (text: string) => text.replace(ABBREVIATION, "$1");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** True when the text states that service is lost. */
export function statesServiceLoss(text: string): boolean {
  return SERVICE_LOSS.test(text);
}

/** A page cut off in transit lacks its closing tag and must not read as complete. */
export function assertClosedDocument(html: string): void {
  if (!CLOSED_DOCUMENT.test(html)) throw new Error("Truncated service page");
}

/**
 * True only when the notice says nothing beyond restrictions at "this stop", a
 * numbered stop or a declared stop name. `routes` is the published route cell.
 */
export function isStopOnlyNotice(
  lines: readonly string[],
  stopNames: readonly string[] = [],
  routes = "",
): boolean {
  if ([routes, ...lines].some((line) => WIDE.test(line)) || SERVICE_LOSS.test(routes)) return false;
  const names = stopNames
    .map((name) => unabbreviated(name.trim()))
    .sort((a, b) => b.length - a.length)
    .map((name) => `|${escaped(name)}(?:\\s+stop)?`)
    .join("");
  const stopSentence = new RegExp(
    `^(?:${STOP_LEAD})\\s+at\\s+(?:the\\s+)?(?:this\\s+(?:bus\\s+)?(?:stop|location)|(?:bus\\s+)?stop\\s*#\\s*[0-9]+${names})${STOP_TAIL}$`,
    "iu",
  );
  let found = false;
  for (const line of lines) {
    for (const part of unabbreviated(line).split(SENTENCE_END)) {
      const sentence = part.trim();
      if (!sentence) continue;
      if (stopSentence.test(sentence)) found = true;
      else if (!STOP_COMPANION.test(sentence) || SERVICE_LOSS.test(sentence)) return false;
    }
  }
  return found;
}

const SEPARATOR = /\s*,\s*(?:(?:and|&)\s+)?|\s*&\s*|\s+and\s+/iu;
const ROUTE_NUMBER = /^[0-9]{1,3}[a-z]{0,2}$/iu;
/** Words that cannot be part of a street name. */
const NOT_STREET_WORDS = new Set(
  "and or no not all any every route routes bus buses service also plus except but".split(" "),
);
const STREET =
  "(?:(?:north|south|east|west|[nsew]\\.?)\\s+)?(?:(?:mt|st|ft|dr)\\.\\s+)?(?<street>(?:[\\p{L}\\p{M}\\p{N}'’\\-]+\\s+){1,4})(?:ave|avenue|blvd|boulevard|st|street|dr|drive|rd|road|pl|place|ct|court|way|pkwy|parkway|lane|ln|cir|circle|terrace|hwy|highway)";
const END = "\\s*[.!?,;:]*$";
/** The only whole service cells that scope a notice to routes. */
const SINGLE_ROUTE_CELLS = [
  new RegExp(`^no\\s+route\\s+(.+?)\\s+service${END}`, "iu"),
  new RegExp(`^route\\s+(.+?)\\s+detour(?:\\s+on\\s+${STREET})?${END}`, "iu"),
];
const ROUTE_LIST_CELLS = [
  new RegExp(`^no\\s+service\\s+on\\s+routes\\s+(.+?)${END}`, "iu"),
  new RegExp(`^routes\\s+(.+?)\\s+(?:detour|delayed)${END}`, "iu"),
];

/** True when a label is shaped like a route number. */
export function isRouteNumber(label: string): boolean {
  return ROUTE_NUMBER.test(label);
}

/** The items of a route list joined by commas, "and" or "&". */
export function routeList(list: string): string[] {
  return list.split(SEPARATOR);
}

// A hyphen ends a word, so "all-day" is still wording.
const isStreet = (street: string) =>
  !statesServiceLoss(street) &&
  street
    .split(/\s+/u)
    .every((word) => !NOT_STREET_WORDS.has(word.split(/['’-]/u)[0]!.toLowerCase()));

/** Route labels of an allowlisted service cell; none for any other wording. */
export function cellRouteLabels(cell: string, isRoute: (label: string) => boolean): string[] {
  const text = cell.trim();
  for (const [patterns, split] of [
    [SINGLE_ROUTE_CELLS, (label: string) => [label]],
    [ROUTE_LIST_CELLS, routeList],
  ] as const) {
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (!match) continue;
      const street = match.groups?.["street"];
      if (street !== undefined && !isStreet(street)) return [];
      const labels = split(match[1]!);
      return labels.every(isRoute) ? labels : [];
    }
  }
  return [];
}
