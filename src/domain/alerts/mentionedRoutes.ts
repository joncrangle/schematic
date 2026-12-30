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
const STATE =
  "state|us|al|az|ar|ca|ct|fl|ga|ia|il|ky|ma|md|mi|mn|mo|ms|mt|nc|nd|nh|nj|nm|nv|ny|pa|ri|sc|sd|tn|tx|ut|va|vt|wa|wi|wv|wy";
const NUMERIC_DATE =
  /(?<![\d/])\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?(?![\d/])|\b\d{1,2}\.\d{1,2}\.\d{2,4}\b|\b\d{1,2} de \p{L}+|\b\d{1,3} (?:st|nd|rd|th)\b/gu;
/** A bus going one way, or the stretch between two of a route's stops. */
const DIRECTION = /<> (?:(?:north|south|east|west)(?:bound)?|(?:in|out)bound)\b/gu;
const STRETCH = /\bbetween <>(?: at [^.,]{1,60}?)? and <>/gu;
/** A link's address repeats the notice's words out of order; its text stays. */
const ADDRESS = /\]\([^)]*\)|\bhttps?:\/\/\S+/gu;

/** A named route listed with anything this can't read, on either side. */
const JOINED =
  /<>(?:,? ?(?:and |or |& ?)?#?\d| ?[&/+](?! ?<>)|,? (?:and|or) (?!<>)|, ?[a-z0-9]+(?:, ?[a-z0-9]+)*,? (?:and|or|&) | ?(?:-|to|through|thru) ?\d)|(?<!<>,? ?)(?:\b(?:and|or)|[&/+]) ?<>/u;

/** Service on the named route alone is a loss for every other. */
const ONLY =
  /\b(?:only|except|besides|excluding|other than|apart from|solo|excepto)(?: (?:for|on|the|is|are|en|la|las))* <>|<>,? only\b/u;

/** Wording that claims nothing about any other route. */
const NO_CLAIM = new RegExp(
  [
    String.raw`\b(?:service|route|bus) (?:updates?|alerts?|notices?|advisory|advisories|changes?|adjustments?|detours?)\b`,
    String.raw`\b(?:bus |all (?:regular |other )?)?(?:stops?|shelters?)\b`,
    String.raw`\bcustomer service\b`,
    String.raw`\b(?:to|not|longer|will) service\b`,
    // The named route's own bus and path.
    String.raw`\bthe bus\b(?! (?:system|network|service))`,
    String.raw`\bbus(?:es)? will (?:travel|turn|proceed|follow|take|use|go)\b`,
    String.raw`\b(?:(?:its|their|this|back on) (?:regular |normal )?|regular )route\b`,
    String.raw`\b(?:bus(?:es)?|services?|trips?|runs) (?:on|of|for|to|along|with) (?:the )?<>`,
    String.raw`\ball (?:passengers|riders|customers) (?:traveling |riding )?on (?:the )?<>`,
    String.raw`\broutes? <>`,
    String.raw`(?<=[.!?] )bus is\b`,
    String.raw`\b(?:county|city|phone|property|on)[ -]?line\b`,
    String.raw`<> (?:bus(?:es)?|services?)\b`,
    String.raw`<> will be (?:running )?[a-z]+ service\b`,
    String.raw`<> will not provide service\b`,
    String.raw`<> (?:is|are|will (?:be|go)) (?:temporarily |currently )?out of service\b`,
    String.raw`<> delays? service\b`,
    String.raw`\bonly one <> in service\b`,
    String.raw`\b(?:along|on) the following route\b`,
    String.raw`\bservice will return to normal\b`,
    String.raw`\blive bus tracking\b`,
    String.raw`\bby bus #?\d+`,
    String.raw`\ball (?:day|the way)\b`,
    String.raw`\bevery (?:\d|hour|day)`,
  ].join("|"),
  "gu",
);
/** Any service words left may be about every rider. */
const WIDER =
  /\b(?:services?|bus|buses|routes?|runs|lines?|shuttles?|trolleys?|system|systemwide|network|all|every|everyone|other|others|we (?:are|will be) closed|(?:no habrá|sin) servicio|servicios|tod[oa]s|rutas|autobuses)\b/u;
/** An agency acting on the route it then names. */
const OWN_ACT = String.raw` (?:is|will(?: be)?) (?:mak(?:e|ing) (?:a )?(?:temporary )?changes? to|discontinu(?:e|ing)|detour(?:ing)?|rerout(?:e|ing)) (?:the )?<>`;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/\s+/gu, " ");
const idsByLabel = (labels: MentionedRoutes["labels"] = {}) =>
  new Map(Object.entries(labels).map(([label, ids]) => [plain(label), [ids].flat()]));

const longestFirst = (texts: readonly string[]) =>
  `(?:${[...texts]
    .sort((a, b) => b.length - a.length)
    .map(escaped)
    .join("|")})`;

/**
 * The routes an untagged notice names, or none when anything in it may reach riders of another
 * route. It must account for every route-like number and every mention of service.
 */
export function mentionedRoutes(
  published: string,
  { labels, words = [], names, roadNumbers = [] }: MentionedRoutes,
  agencyNames: readonly string[],
): string[] {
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
  let rest = plain(published.replace(ADDRESS, " "));
  if (byName.size > 0) {
    const name = new RegExp(
      String.raw`(?<![\p{L}\p{N}])(?:the )?(${longestFirst([...byName.keys()])})(?![\p{L}\p{N}])`,
      "gu",
    );
    rest = rest.replace(name, (_, found: string) => {
      for (const id of byName.get(found) ?? []) routeIds.add(id);
      return "<>";
    });
  }
  if (words.length > 0) {
    const word = `(?:${words.map((text) => escaped(plain(text))).join("|")})(?:s|\\(s\\))?`;
    const mention = new RegExp(
      String.raw`(?<!\b(?:${STATE}) )(\b(?:trips?|runs?) (?:on|of|for|along) (?:the )?)?\b(${word})([.:]{0,2} ?#?)(${item}(?:${JOINER}#?${item})*)${UNIT}`,
      "gu",
    );
    rest = rest.replace(
      mention,
      (_, trip: string | undefined, label: string, mark: string, list: string) => {
        let isPlace = true;
        for (const [number] of list.matchAll(new RegExp(item, "gu"))) {
          const ids = byLabel.get(number);
          const mayBeRoad =
            !trip && !mark.includes("#") && roads.has(number) && /^r(?:oute|te?)/u.test(label);
          // A road no bus is numbered after is only a place.
          if (mayBeRoad && !ids) continue;
          isPlace = false;
          if (!ids || mayBeRoad) isUnclear = true;
          else for (const id of ids) routeIds.add(id);
        }
        return `${trip ?? ""}${isPlace ? "road" : "<>"}`;
      },
    );
  }
  rest = rest
    .replace(NUMERIC_DATE, "")
    .replace(/ +/gu, " ")
    .replace(DIRECTION, "<>")
    .replace(STRETCH, "<>");
  if (isUnclear || routeIds.size === 0 || JOINED.test(rest) || ONLY.test(rest)) return [];
  const numbers = withoutOtherNumbers(rest);
  const loose = new RegExp(
    String.raw`(?<![\p{L}\p{N}:.$'])(?<!\b${OTHER_LABEL})(${item})(?!\.\p{L})${UNIT}`,
    "gu",
  );
  if ([...numbers.matchAll(loose)].some(([, number]) => byLabel.has(number!))) return [];
  const agency = agencyNames.map((name) => escaped(plain(name))).join("|");
  let claims = rest;
  if (agency !== "") {
    const own = String.raw`\b(?:${agency})(?: \([a-z]+\))?`;
    claims = rest.replace(new RegExp(own + OWN_ACT, "gu"), "<>");
    if (
      new RegExp(`${own} (?:is|are|will|has|closed|closes|won't|suspends?|cancels?)\\b`, "u").test(
        claims,
      )
    ) {
      return [];
    }
  }
  return WIDER.test(claims.replace(NO_CLAIM, " ")) ? [] : [...routeIds];
}
