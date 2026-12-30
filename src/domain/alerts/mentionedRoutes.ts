import type { AlertInterpretationConfig } from "~/agencies/types";
import { withoutOtherNumbers } from "./otherNumbers";

type MentionedRoutes = NonNullable<AlertInterpretationConfig["mentionedRoutes"]>;

const NUMBER = String.raw`\d{1,4}[a-z]?(?![\p{L}\p{N}]|:\d)`;
const JOINER = String.raw` ?(?:, ?(?:and |& ?)?|and |& ?|/ ?|\+ ?)`;
/** A count or a clock time, as in "run 15 minutes late". */
const UNIT = String.raw`(?! ?-?(?:min|minutes?|mins|hours?|hrs?|days?|weeks?|times?|trips?|percent|%|[ap]\.?m)(?!\p{L}))`;
/** A road, stop or building number says nothing about a route. */
const OTHER_LABEL = String.raw`(?:i|sr|ct|us|rt|rte|hwy|highway|interstate|state road|state route|exit|exits|stop|gate|bay|pier|unit|suite)[ .#-]{0,3}`;
const NUMERIC_DATE = /(?<![\d/])\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?(?![\d/])/gu;

const NO_CLAIM =
  /\b(?:service|route|bus) (?:updates?|alerts?|notices?|advisory|advisories|changes?)\b|\bbus stops?\b/gu;
/** Service words that belong to a mention, so they claim nothing about other routes. */
const BESIDE_MENTION =
  /\b(?:bus(?:es)?|services?|trips?) (?:on|for|to|along) (?:the )?<>|<> (?:bus(?:es)?|services?)\b|\bto service\b/gu;
/** Any service words left may be about every rider. */
const WIDER =
  /\b(?:services?|bus|buses|routes?|runs|lines|system|systemwide|network|all|every|everyone|other|others|we (?:are|will be) closed)\b/u;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/**
 * The routes an untagged notice names by number, or none when anything in it may reach riders of
 * another route. It must account for every route-like number and every mention of service.
 */
export function mentionedRoutes(
  published: string,
  { labels, words, roadNumbers = [] }: MentionedRoutes,
  agencyNames: readonly string[],
): string[] {
  const text = published
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/\s+/gu, " ");
  const word = `(?:${words.map((name) => escaped(name.toLowerCase())).join("|")})s?`;
  const mention = new RegExp(
    String.raw`(?<!\b(?:state|us|ct) )\b(${word}):? #?(${NUMBER}(?:${JOINER}${NUMBER})*)${UNIT}`,
    "gu",
  );
  // A range, or a list that goes on to something this can't read.
  const runsOn = new RegExp(
    String.raw`^(?: ?[&/+,]? ?(?:and |or )?#?\d| ?[&/+]| (?:and|or) (?!${word}\b)| ?(?:-|to|through|thru) ?\d)`,
    "u",
  );
  const byLabel = new Map(
    Object.entries(labels).map(([label, routeId]) => [label.toLowerCase(), routeId]),
  );
  const roads = new Set(roadNumbers.map((road) => road.toLowerCase()));
  const routeIds = new Set<string>();
  let isUnclear = false;
  const rest = text.replace(mention, (found, label: string, list: string, at: number) => {
    if (runsOn.test(text.slice(at + found.length))) isUnclear = true;
    for (const [number] of list.matchAll(/\d+[a-z]?/gu)) {
      const routeId = byLabel.get(number);
      const mayBeRoad = roads.has(number) && label.startsWith("route");
      // A road no bus is numbered after is only a place.
      if (mayBeRoad && !routeId) continue;
      if (!routeId || mayBeRoad) isUnclear = true;
      else routeIds.add(routeId);
    }
    return "<>";
  });
  if (isUnclear || routeIds.size === 0) return [];
  const numbers = withoutOtherNumbers(rest.replace(NUMERIC_DATE, " "));
  const loose = new RegExp(
    String.raw`(?<![\p{L}\p{N}:.$])(?<!\b${OTHER_LABEL})(${NUMBER})${UNIT}`,
    "gu",
  );
  if ([...numbers.matchAll(loose)].some(([, number]) => byLabel.has(number!))) return [];
  const claims = rest.replace(NO_CLAIM, " ").replace(BESIDE_MENTION, " ");
  const agency = agencyNames.map((name) => escaped(name.toLowerCase())).join("|");
  const speaksForAgency =
    agency !== "" && new RegExp(String.raw`\b(?:${agency}) (?:is|are|will|has)\b`, "u").test(rest);
  return WIDER.test(claims) || speaksForAgency ? [] : [...routeIds];
}
