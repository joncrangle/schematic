import type { AlertInterpretationRule } from "~/agencies/types";

export type AlertDirectionalScope = "eastbound" | "westbound" | "northbound" | "southbound";

export interface AlertDirectionalScopePattern {
  readonly scope: AlertDirectionalScope | "both";
  readonly patterns: readonly RegExp[];
}

export interface AlertStopClosurePattern {
  /** Captures what a whole notice says has no service. */
  readonly closure: RegExp;
  /** A whole text saying only that manifest-identified stops are closed or moved. */
  readonly identifiedClosure: RegExp;
  /** Captured text that identifies a stop without a station lookup. */
  readonly stop: RegExp;
  /** Closing text that adds no further loss of service. */
  readonly harmlessEnding: RegExp;
  /** Noun that may follow a station name. */
  readonly stopNoun: RegExp;
  /** Station keys that are also area words, so need `stopNoun` after them. */
  readonly genericName: RegExp;
}

export interface AlertLanguageCatalog {
  readonly baselineRules: readonly AlertInterpretationRule[];
  readonly equipmentKeywords: Readonly<Record<string, readonly string[]>>;
  /** Words after an equipment keyword that describe its status, not its name. */
  readonly equipmentNonIdentifierWords?: readonly string[];
  readonly stationSpanConnectors: readonly {
    readonly between: string;
    readonly separator: string;
  }[];
  /** A whole clause saying only that equipment is unavailable or how to get around it. */
  readonly equipmentOnlyClause?: RegExp;
  /** Wording that withdraws service at an identified stop and nowhere else. */
  readonly stopClosurePatterns?: readonly AlertStopClosurePattern[];
  /** Optional operator prose patterns used to infer a directional advisory scope. */
  readonly directionalScopePatterns?: readonly AlertDirectionalScopePattern[];
}

/** Matches lowercase literals in either case inside an otherwise case-sensitive pattern. */
const anyCase = (source: string): string =>
  source.replace(/\\p\{[^}]+\}|\\.|\[(?:\\.|[^\]\\])*\]|[a-z]/g, (token) =>
    token.length === 1 ? `[${token}${token.toUpperCase()}]` : token,
  );

// A place is bounded to a street shape, so free prose can't hide a wider loss inside it.
const NON_PLACE_WORD = anyCase(
  String.raw`all|and|any|between|bus(?:es)?|cancell?ed|closed|each|entire|every|from|midnight|no|noon|not|on|routes?|service|suspended|through|thru|till|to|until|whole|[ap]m|\d{1,2}(?:[ap]m|h(?:\d{2})?)`,
);
// Capitals and digits tell a street name from the prose around it.
const PLACE_WORD = String.raw`(?!(?:${NON_PLACE_WORD})(?![\p{L}\p{N}]))(?:(?:S[tT]|M[tT]|D[rR])\.|(?=[\p{Script=Latin}0-9])[\p{Lu}\p{Lt}0-9][\p{Script=Latin}\p{M}0-9'’-]*)`;
const STREET = String.raw`(?:${PLACE_WORD}[ \t]+){1,4}?(?:${anyCase("st|street|av|ave|avenue|rd|road|dr|drive|blvd|boulevard|way|lane|ln|crescent|cres|court|ct|place|pl|trail|tr|parkway|pkwy|highway|hwy")})(?![\p{L}\p{N}])\.?(?:[ \t]+(?:${anyCase("n|s|e|w|ne|nw|se|sw")})(?![\p{L}\p{N}]))?`;
const PLACE = String.raw`${STREET}(?:[ \t]*(?:${anyCase(String.raw`@|&|/|\b(?:at|before|after|opposite)\b`)})[ \t]*${STREET})?`;
const NUMBERED_STOP = anyCase(
  String.raw`(?:the\s+)?(?:bus\s+)?stops?\s*#?\s*\d+[a-zA-Z]?(?:(?:\s*[,&]|\s+and\b)\s*(?:and\s+)?(?:stop\s*)?#\s*\d+[a-zA-Z]?)*`,
);
const STOP_PLACE = String.raw`(?:${anyCase(String.raw`\s+at\s+`)}${PLACE}|\s*\(\s*${PLACE}\s*\))?`;
const CLOSED = anyCase(
  String.raw`(?:(?:has been|have been|will be|was|were|has|have|is|are)\s+)?(?:(?:temporarily|permanently)\s+)?(?:closed|moved|relocated|removed)`,
);
const IDENTIFIED_CLOSURE_EN = new RegExp(
  `^(?:${anyCase("stop notice:")}\\s*)?(?:${[
    `${NUMBERED_STOP}${STOP_PLACE}\\s+${CLOSED}`,
    // A street on an earlier line is separate prose, not this stop's place.
    `(?:${PLACE}[^\\S\\r\\n\\u2028\\u2029]*)?\\(\\s*\\d+\\s*\\)\\s*${anyCase("stop closure")}`,
    `${anyCase(String.raw`no service at\s+`)}${NUMBERED_STOP}${STOP_PLACE}`,
    anyCase(String.raw`(?:temporary\s+)?(?:bus\s+)?stop (?:closures?|closed)`),
  ].join("|")})$`,
  "u",
);

// A station name is replaced by this mark before a clause is tested.
export const ALERT_STATION_MARK = "\u0001";
const STATION_EN = `${ALERT_STATION_MARK}(?: station)?`;
const EQUIPMENT_EN = "(?:elevator|escalator)s?";
const EQUIPMENT_ONLY_EN = new RegExp(
  `^(?:${[
    [
      String.raw`(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?: ?[-–] ?(?:[a-z]+ )?\d{1,2})?: )?`,
      `(?:${STATION_EN} ?[:–-] ?)?(?:the )?(?:${STATION_EN}(?: (?:and|&) ${STATION_EN})* )?`,
      String.raw`${EQUIPMENT_EN}(?: [a-z]?\d+[a-z]?)?(?: (?:at|in) ${STATION_EN})?`,
      "(?: (?:(?:is|are|will be|has been|have been) )?(?:(?:temporarily|currently) )?(?:closed|unavailable|out of service|out of order|not working|outage))?",
      "(?: (?:for|due to) (?:maintenance|repairs?|construction))?",
      `(?: at ${STATION_EN})?`,
    ].join(""),
    `(?:please )?(?:use|take) (?:the |a )?(?:(?:functioning|other|adjacent|nearby) )?(?:${EQUIPMENT_EN}|stairs|shuttle(?: bus)?)(?: between ${STATION_EN} and ${STATION_EN}| at ${STATION_EN})?(?: instead)?`,
  ].join("|")})$`,
  "iu",
);
const STATION_FR = `(?:(?:à|de) )?(?:(?:la )?station )?${ALERT_STATION_MARK}`;
const EQUIPMENT_ONLY_FR = new RegExp(
  `^(?:${STATION_FR} ?[:–-] ?)?(?:l['’]|le |la )?(?:ascenseur|élévateur|escalier mécanique)(?: [a-z]?\\d+[a-z]?)?(?: ${STATION_FR})?(?: (?:est )?(?:temporairement )?(?:hors service|fermée?))?(?: ${STATION_FR})?$`,
  "iu",
);

/** Protocol-level GTFS effect names and their normalized alert semantics. */
export const STRUCTURED_ALERT_EFFECTS: Readonly<Record<string, AlertInterpretationRule["result"]>> =
  {
    ACCESSIBILITY_ISSUE: { kind: "accessibility", severity: "normal" },
    NO_SERVICE: { kind: "suspension", severity: "severe" },
    REDUCED_SERVICE: { kind: "slow-service", severity: "degraded" },
    SIGNIFICANT_DELAYS: { kind: "delay", severity: "degraded" },
    DETOUR: { kind: "information", severity: "normal", serviceChange: "detour" },
    MODIFIED_SERVICE: { kind: "delay", severity: "degraded" },
    ADDITIONAL_SERVICE: { kind: "information", severity: "normal" },
  };

/** Numeric GTFS-Realtime effect enum values mapped to canonical names. */
export const NUMERIC_ALERT_EFFECTS: Readonly<Record<number, string>> = {
  1: "NO_SERVICE",
  2: "REDUCED_SERVICE",
  3: "SIGNIFICANT_DELAYS",
  4: "DETOUR",
  5: "ADDITIONAL_SERVICE",
  6: "MODIFIED_SERVICE",
  7: "OTHER_EFFECT",
  8: "UNKNOWN_EFFECT",
  11: "ACCESSIBILITY_ISSUE",
};

/** The canonical GTFS-RT effect name of a wire value, or undefined when it names none. */
export function alertEffectName(effect: string | number | undefined): string | undefined {
  const name = typeof effect === "number" ? NUMERIC_ALERT_EFFECTS[effect] : effect;
  if (!name) return undefined;
  return name
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
}

/**
 * Operator-language rules live in data keyed by BCP-47 language subtag.
 * Adding a language means registering its vocabulary here; interpretation
 * composes the matching catalogs with the default catalog without branching
 * on specific language names.
 */
export const ALERT_LANGUAGE_CATALOGS: Readonly<Record<string, AlertLanguageCatalog>> = {
  en: {
    baselineRules: [
      {
        priority: 250,
        match: {
          textIncludes: [
            "detour ended",
            "emergency detour ended",
            "stops have reopened",
            "stop has reopened",
            "road has reopened",
            "road reopened",
            "service resumed",
            "service has resumed",
            "regular service resumed",
          ],
        },
        result: { kind: "information", severity: "normal" },
      },
      {
        priority: 200,
        match: {
          textIncludes: [
            "no service",
            "suspended",
            "suspension",
            "service suspended",
            "route cancelled",
          ],
        },
        result: { kind: "suspension", severity: "severe" },
      },
      {
        priority: 150,
        match: { textIncludes: ["emergency detour", "emergency"] },
        result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
      },
      {
        priority: 100,
        match: {
          textIncludes: [
            "detour",
            "detoured",
            "detouring",
            "bypass",
            "bypassed",
            "reroute",
            "rerouted",
            "rerouting",
            "divert",
            "diverted",
          ],
        },
        result: { kind: "information", severity: "normal", serviceChange: "detour" },
      },
    ],
    equipmentKeywords: {
      escalator: ["escalator"],
      elevator: ["elevator"],
    },
    equipmentNonIdentifierWords: ["out", "unavailable", "closed", "is", "in", "temporarily"],
    stationSpanConnectors: [{ between: "between", separator: "and" }],
    equipmentOnlyClause: EQUIPMENT_ONLY_EN,
    // Allowlisted wording only: anything unrecognised may state a wider loss.
    stopClosurePatterns: [
      {
        closure: /^(?:stop notice:\s*)?no service at\s+(.+)$/is,
        identifiedClosure: IDENTIFIED_CLOSURE_EN,
        stop: /^(?:this (?:bus )?(?:stop|station)|(?:the )?(?:bus )?stop\s*#?\s*\d+[a-z]?|(?:(?:this|the) )?(?:(?:(?:north|south|east|west)[\s-]*bound|upper|lower) )?platform(?:\s*#?\s*\d+[a-z]?)?|(?:the )?platforms\s*#?\s*\d+)$/i,
        harmlessEnding:
          /(?:(?:^|[.!;,\n]|\s[-–—])\s*(?:please\s+)?use\s+(?:the\s+)?(?:bus\s+)?stop\s*#?\s*\d+[a-z]?\s+instead|(?:^|\s+)(?:due to|because of)\s+(?:(?:road|utility|sidewalk|water ?main)\s+)?(?:construction|repairs?|maintenance|road ?works?|work|weather)|[.!])$/i,
        stopNoun: /\s+(?:station|stop)$/i,
        genericName:
          /^(?:(?:down|mid|up)town|(?:city )?cent(?:re|er)|(?:the )?mall|airport|campus|college|hospital|terminal|university)$/,
      },
    ],
    directionalScopePatterns: [
      {
        scope: "both",
        patterns: [
          /\bboth\s*directions\b/i,
          /\bin\s*both\b/i,
          /\b(?:east|west)\s*(?:[/-]|\band\b)\s*(?:west|east)(?:[\s-]*bound)?\b/i,
          /\b(?:north|south)\s*(?:[/-]|\band\b)\s*(?:south|north)(?:[\s-]*bound)?\b/i,
        ],
      },
      {
        scope: "eastbound",
        patterns: [
          /\beast[\s-]*bound\b/i,
          /\beb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?east\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+east\b/i,
          /^\s*east\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "westbound",
        patterns: [
          /\bwest[\s-]*bound\b/i,
          /\bwb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?west\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+west\b/i,
          /^\s*west\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "northbound",
        patterns: [
          /\bnorth[\s-]*bound\b/i,
          /\bnb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?north\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+north\b/i,
          /^\s*north\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
      {
        scope: "southbound",
        patterns: [
          /\bsouth[\s-]*bound\b/i,
          /\bsb\b/i,
          /\b(?:heading|headed|traveling|travelling|moving|proceeding|toward|towards)\s+(?:to\s+)?(?:the\s+)?south\b/i,
          /\bin\s+(?:the\s+)?direction(?:\s+of)?\s+south\b/i,
          /^\s*south\s*[-–—:]\s*(?:(?:route|line)\s*)?\d+\b/i,
        ],
      },
    ],
  },
  fr: {
    baselineRules: [
      {
        priority: 250,
        match: {
          textIncludes: [
            "service rétabli",
            "service rétablie",
            "service repris",
            "service reprise",
            "retour au service normal",
            "arrêt rouvert",
            "arrêts rouverts",
          ],
        },
        result: { kind: "information", severity: "normal" },
      },
      {
        priority: 200,
        match: {
          textIncludes: [
            "aucun service",
            "service interrompu",
            "suspendu",
            "suspendue",
            "suspendus",
            "suspendues",
            "suspension de service",
            "service annulé",
            "trajet annulé",
            "voyage annulé",
            "circuit annulé",
          ],
        },
        result: { kind: "suspension", severity: "severe" },
      },
      {
        priority: 150,
        match: { textIncludes: ["urgence", "déviation d'urgence"] },
        result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
      },
      {
        priority: 125,
        match: { textIncludes: ["déviation", "dévié", "déviée", "déroutement"] },
        // Match the existing English baseline: a routine detour is informational.
        // Agency rules can still refine this for operators with different policy.
        result: { kind: "information", severity: "normal", serviceChange: "detour" },
      },
      {
        priority: 120,
        match: {
          textIncludes: ["retard", "retardé", "retardée", "ralenti", "ralentie", "ralentissement"],
        },
        result: { kind: "delay", severity: "degraded" },
      },
    ],
    equipmentKeywords: {
      // A bare escalier is an ordinary staircase; the qualifier identifies
      // powered equipment and keeps French station-access alerts out of this
      // category.
      escalator: ["escalier mécanique"],
      elevator: ["ascenseur", "élévateur"],
    },
    equipmentNonIdentifierWords: ["fermé", "fermée", "fermés", "fermées", "hors", "service"],
    equipmentOnlyClause: EQUIPMENT_ONLY_FR,
    stationSpanConnectors: [{ between: "entre", separator: "et" }],
    directionalScopePatterns: [
      {
        scope: "both",
        patterns: [
          /\bdans\s+les\s+deux\s+(?:sens|directions)\b/,
          /\b(?:nord|sud)\s*[-/]\s*(?:sud|nord)\b/,
          /\b(?:est|ouest)\s*[-/]\s*(?:ouest|est)\b/,
        ],
      },
      {
        scope: "eastbound",
        patterns: [
          /\ben\s+direction\s+(?:de\s+l['’])?est\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+l['’]est\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "westbound",
        patterns: [
          /\ben\s+direction\s+(?:de\s+l['’])?ouest\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+l['’]ouest\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "northbound",
        patterns: [
          /\ben\s+direction\s+(?:du\s+)?nord\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+le\s+nord\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
      {
        scope: "southbound",
        patterns: [
          /\ben\s+direction\s+(?:du\s+)?sud\b(?![-\u2010-\u2015]\p{L})/u,
          /\bvers\s+le\s+sud\b(?![-\u2010-\u2015]\p{L})/u,
        ],
      },
    ],
  },
};

/** Language catalog used when a feed does not identify its content language. */
export const DEFAULT_ALERT_LANGUAGE = "en";

export interface ComposedAlertLanguageData {
  readonly baselineRules: readonly AlertInterpretationRule[];
  readonly equipmentKeywords: Readonly<Record<string, readonly string[]>>;
  readonly equipmentNonIdentifierWords: readonly string[];
  readonly stationSpanConnectors: readonly {
    readonly between: string;
    readonly separator: string;
  }[];
  readonly directionalScopePatterns: readonly AlertDirectionalScopePattern[];
  readonly stopClosurePatterns: readonly AlertStopClosurePattern[];
  readonly equipmentOnlyClauses: readonly RegExp[];
}

/**
 * Composes every registered alert-language catalog. Operator feeds can return
 * fallback or mixed-language text independently of the rider's UI locale, so
 * every configured vocabulary participates in safety classification.
 */
export function composeAlertLanguageData(): ComposedAlertLanguageData {
  const catalogs = [
    ALERT_LANGUAGE_CATALOGS[DEFAULT_ALERT_LANGUAGE],
    ...Object.entries(ALERT_LANGUAGE_CATALOGS)
      .filter(([language]) => language !== DEFAULT_ALERT_LANGUAGE)
      .map(([, catalog]) => catalog),
  ];
  const equipmentKeywords = new Map<string, string[]>();
  const equipmentNonIdentifierWords = new Set<string>();
  for (const catalog of catalogs) {
    for (const [type, words] of Object.entries(catalog.equipmentKeywords)) {
      const entries = equipmentKeywords.get(type) ?? [];
      for (const word of words) if (!entries.includes(word)) entries.push(word);
      equipmentKeywords.set(type, entries);
    }
    for (const word of catalog.equipmentNonIdentifierWords ?? []) {
      equipmentNonIdentifierWords.add(word);
    }
  }
  return {
    baselineRules: catalogs.flatMap((catalog) => catalog.baselineRules),
    equipmentKeywords: Object.fromEntries(equipmentKeywords),
    equipmentNonIdentifierWords: [...equipmentNonIdentifierWords],
    stationSpanConnectors: catalogs.flatMap((catalog) => catalog.stationSpanConnectors),
    directionalScopePatterns: catalogs.flatMap((catalog) => catalog.directionalScopePatterns ?? []),
    stopClosurePatterns: catalogs.flatMap((catalog) => catalog.stopClosurePatterns ?? []),
    equipmentOnlyClauses: catalogs.flatMap((catalog) => catalog.equipmentOnlyClause ?? []),
  };
}

/** Default composed set retained for callers that consume baseline rules directly. */
export const BASELINE_ALERT_RULES: readonly AlertInterpretationRule[] =
  composeAlertLanguageData().baselineRules;

/** Default composed equipment vocabulary for callers without locale context. */
export const DEFAULT_EQUIPMENT_KEYWORDS = composeAlertLanguageData().equipmentKeywords;

/** Default composed station-span connectors for callers without locale context. */
export const STATION_SPAN_CONNECTORS = composeAlertLanguageData().stationSpanConnectors;
