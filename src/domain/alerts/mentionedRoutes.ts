/** Any of these may reach riders of another route, however the rest of the notice reads. */
const LOSS =
  /suspen|cancel|clos(?:e|ing|ure)|\bno\b|\bnot\b|n't\b|\bend(?:s|ed|ing)?\b|\blast\b|discontinu|eliminat|out of service|shut|strike|shortage|holiday|\bonly\b|except|without|unavailable/u;
/** The one closure a route's own notice may report. */
const LOCAL_CLOSURE =
  /\b(?:stops?|road|st(?:reet)?|ave|rd|blvd|dr)(?: (?:is|are|has been|have been|will be))?(?: temporarily)? clos(?:ed|ures?)\b/gu;
/** A shortened word's full stop ends no sentence. */
const SHORTENED =
  /\b(rte?|st|ave?|rd|dr|ln|blvd|pkwy|hwy|jan|feb|mar|apr|aug|sept?|oct|nov|dec)\.(?=\s)/gu;

const either = (...patterns: string[]) => `(?:${patterns.join("|")})`;
const DAY = either(
  "today|tonight|tomorrow|noon|midnight|further notice",
  String.raw`(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,? ?)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) \d{1,2}(?:st|nd|rd|th)?(?:,? 20\d\d)?`,
  "(?:mon|tues|wednes|thurs|fri|satur|sun)day",
  String.raw`\d{1,2}/\d{1,2}(?:/(?:20)?\d\d)?`,
  String.raw`20\d\d`,
);
const TIME = String.raw`\d{1,2}(?::\d\d)?(?: ?[ap]m)?`;
const AMOUNT = String.raw`(?:about |approximately |up to )?\d{1,3}(?:-\d{1,3})? ?(?:min(?:ute)?s?|hours?)`;
/** A street by its type, as any other name could be a service. */
const STREET = String.raw`(?:(?!(?:and|or|the|on|at|to|is|are|has|will|bus|line|route|loop|express|shuttle|detour|delay|late)\p{L}{0,3}\b)[\p{L}\d'-]+ ){1,3}(?:st|street|ave?|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|pkwy|parkway|hwy|highway)`;
const CAUSE = either(
  "(?:an? |the )?(?:accident|crash|fire|house fire|water main break|oil spill|parade|disabled vehicle)",
  "(?:road |street |bridge )?(?:construction|repairs|work)|(?:road|street) closures?",
  "(?:heavy |inclement )?(?:weather|snow|ice|rain|traffic|flooding)|police activity|mechanical (?:issues?|problems?)",
);
const LABEL = String.raw`\d{1,4}[a-z]?\b`;
const ROUTES = String.raw`(?:the )?(?:buses on )?(?:routes?|rte?s?) ?#?${LABEL}(?: ?(?:, ?(?:and |& ?)?|and |& ?|/ ?)(?:(?:routes?|rte?s?) ?)?#?${LABEL})*(?: (?:north|south|east|west|in|out)bound)?`;
const REPORT = either(
  "(?:possible |temporary |long-term )?(?:detours?|reroutes?|delays?)",
  "(?:(?:is|are|will be) )?(?:currently |temporarily )?(?:on (?:an? )?(?:long-term )?detour|detoured|detouring|rerouted)",
  `(?:is|are|will be) (?:currently |running )?(?:${AMOUNT} )?(?:delayed|late)`,
  `stops? (?:(?:on|at) ${STREET} )?(?:(?:is|are|has been|have been|will be) )?(?:temporarily )?(?:closed|moved|relocated|skipped|closure|relocation)`,
  `will skip the stops? (?:on|at) ${STREET}`,
);
const DETAIL = either(
  `(?:by )?${AMOUNT}`,
  `(?:on|at|near) ${STREET}`,
  `between ${STREET} and ${STREET}`,
  `due to ${CAUSE}`,
  `(?:(?:on|from|starting|beginning|effective|until|through|to) )?${DAY}`,
  `(?:at|from|until|to) ${TIME}`,
);
const HEADING = `(?:(?:service alert|rider ?alert|service update|attention riders|${DAY}) ?[:-] ?)?`;
const ABOUT_ROUTES = new RegExp(
  `^${HEADING}${either(
    `${ROUTES}(?: ?(?:at|@) ${TIME}(?: from ${STREET})?)? ?[:-]? ?${REPORT}(?:,? ${DETAIL}){0,4}`,
    `stop closure on ${ROUTES}`,
    `stop closure between ${ROUTES} at --- and ${ROUTES} at ---`,
  )}$`,
  "u",
);

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/\[(details)\]\([^)]*\)/gu, "\n$1\n")
    .replace(/[\u2010-\u2015]/gu, "-")
    .replace(/\u2019/gu, "'")
    .replace(/[^\S\n]+/gu, " ")
    .replace(SHORTENED, "$1");

/**
 * The routes an untagged notice is about, or none. Each sentence must match in full: one that names
 * its own routes and reports only a detour, a delay or a stop, or a courtesy.
 */
export function mentionedRoutes(
  title: string,
  description: string,
  routes: Readonly<Record<string, string>>,
  agencyNames: readonly string[],
): string[] {
  const text = plain(`${title}\n${description}`);
  if (/…|\.\./u.test(text) || LOSS.test(text.replace(LOCAL_CLOSURE, ""))) return [];
  const courtesies = new Set([
    "details",
    "thank you",
    "thank you for your patience",
    "sorry for any inconvenience",
    "sorry for the inconvenience",
    "we apologize for any inconvenience",
    "we apologize for the inconvenience",
    ...agencyNames.map((name) => `thank you for riding with ${plain(name)}`),
  ]);
  const known = new Map(Object.entries(routes).map(([label, id]) => [label.toLowerCase(), id]));
  const routeIds = new Set<string>();
  const sentences = text.split(/[.!?;\n]/u).flatMap((sentence) => sentence.trim() || []);
  for (const [index, sentence] of sentences.entries()) {
    if (index > 0 && courtesies.has(sentence)) continue;
    if (!ABOUT_ROUTES.test(sentence)) return [];
    for (const [list] of sentence.matchAll(new RegExp(ROUTES, "gu")))
      for (const [label] of list.matchAll(new RegExp(LABEL, "gu"))) {
        const id = known.get(label);
        if (!id) return [];
        routeIds.add(id);
      }
  }
  return [...routeIds];
}
