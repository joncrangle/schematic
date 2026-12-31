import type { AgencyAlert, RouteIdNormalization } from "~/agencies/types";
import {
  composeAlertLanguageData,
  type AlertBadgeWording,
  type AlertDirectionalScope,
} from "~/domain/alerts/rules";
import { unnamedSpanRoutes } from "~/domain/alerts/runLines";
import { isNetworkDisruption } from "~/domain/networkAlerts";
import { withoutOtherNumbers } from "~/domain/alerts/otherNumbers";
import { normalizeRouteId } from "~/domain/routeId";
import { translateRawRouteId } from "~/domain/surface/routeIds";
import { SEVERITY_RANK } from "~/domain/severity";

/**
 * Surface route alert presentation severity.
 *
 * Semantics follow the GLOSSARY.md surface-transit taxonomy:
 * - `severe`   -> route suspension, line cancellation, major corridor detour (Red #ef4444)
 * - `degraded` -> traffic congestion delay, minor short turn, stop relocation (Amber #f59e0b)
 */
export type SurfaceAlertSeverityKind = "severe" | "degraded";

export const SURFACE_SEVERE_COLOR = "#ef4444";
export const SURFACE_DEGRADED_COLOR = "#f59e0b";

const normalizeAlertText = (alert: Pick<AgencyAlert, "title" | "description">): string =>
  `${alert.title || ""} ${alert.description || ""}`
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export interface SurfaceAlertPresentation {
  readonly severity: SurfaceAlertSeverityKind;
  /** Exact semantic color (#ef4444 severe / #f59e0b degraded). */
  readonly color: string;
  /** Numeric rank for severity sorting (2 severe > 1 degraded). */
  readonly rank: number;
}

/**
 * Directional advisory scope parsed from alert text heuristics.
 * Defaults to `both` when no direction is mentioned so opposite-direction
 * advisories are never dropped.
 */
export type DirectionalScope = AlertDirectionalScope | "both";

/**
 * Projects an already interpreted alert into surface presentation. The source
 * adapter/interpreter owns all semantic classification; this function never
 * re-parses operator prose.
 */
export function classifySurfaceAlert(
  alert: Pick<AgencyAlert, "kind" | "severity">,
): SurfaceAlertPresentation {
  const structuredSevere = alert.severity === "severe" || alert.kind === "suspension";

  return {
    severity: structuredSevere ? "severe" : "degraded",
    color: structuredSevere ? SURFACE_SEVERE_COLOR : SURFACE_DEGRADED_COLOR,
    rank: structuredSevere ? SEVERITY_RANK.severe : SEVERITY_RANK.degraded,
  };
}

const { directionalScopePatterns: DIRECTIONAL_SCOPE_PATTERNS, badgeWording: BADGE_WORDING } =
  composeAlertLanguageData();

/** Badge labels in the order that settles a tie, the one riders most need first. */
const SURFACE_ALERT_LABELS = [
  "Service Suspension",
  "Stop closure",
  "Delay",
  "Detour",
  "Service alert",
] as const;
export type SurfaceAlertLabel = (typeof SURFACE_ALERT_LABELS)[number];

/**
 * Names what a notice tells riders, for the collapsed badge and pill.
 *
 * The kind alone can't: "delay" also holds closed stops and holiday schedules, and
 * "information" can hold a real delay. A delay notice whose wording names no other
 * change stays a delay.
 */
export function surfaceAlertLabel(
  alert: Pick<AgencyAlert, "kind" | "scope" | "serviceChange" | "title" | "description">,
): SurfaceAlertLabel {
  if (alert.kind === "suspension") {
    return alert.scope === "station" ? "Stop closure" : "Service Suspension";
  }
  if (alert.serviceChange === "detour") return "Detour";
  const text = normalizeAlertText(alert);
  const says = (change: keyof AlertBadgeWording) =>
    BADGE_WORDING.some((wording) => wording[change].test(text));
  if (says("delay")) return "Delay";
  if (says("detour")) return "Detour";
  const slowsService = alert.kind === "delay" || alert.kind === "slow-service";
  return slowsService && !says("otherChange") ? "Delay" : "Service alert";
}

const matchesAny = (text: string, patterns: readonly RegExp[]): boolean =>
  patterns.some((pattern) => {
    // Catalog patterns are shared across alert evaluations, so normalize
    // stateful flags before matching to keep every call deterministic.
    const matcher =
      pattern.global || pattern.sticky
        ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
        : pattern;
    return matcher.test(text);
  });

/**
 * Parses the directional scope of a surface alert from its text.
 * Both compass directions (or explicit "both directions") yield "both";
 * an unspecified direction also defaults to "both" so no advisory is dropped.
 */
export function parseDirectionalScope(
  alert: Pick<AgencyAlert, "title" | "description">,
): DirectionalScope {
  const text = normalizeAlertText(alert);

  if (
    DIRECTIONAL_SCOPE_PATTERNS.some(
      (rule) => rule.scope === "both" && matchesAny(text, rule.patterns),
    )
  ) {
    return "both";
  }

  const matched = new Set<Exclude<DirectionalScope, "both">>();
  for (const rule of DIRECTIONAL_SCOPE_PATTERNS) {
    if (rule.scope !== "both" && matchesAny(text, rule.patterns)) {
      matched.add(rule.scope);
    }
  }

  const hasEastWest = matched.has("eastbound") && matched.has("westbound");
  const hasNorthSouth = matched.has("northbound") && matched.has("southbound");
  if (hasEastWest || hasNorthSouth) {
    return "both";
  }

  if (matched.size === 1) {
    return [...matched][0];
  }

  return "both";
}

/**
 * Formats a directional scope as the display chip label,
 * e.g. `[Eastbound]` or `[Both Directions]`. Derived from the scope name so
 * the canonical compass vocabulary lives in one place (direction seam).
 */
export function formatDirectionalChip(scope: DirectionalScope): string {
  if (scope === "both") return "[Both Directions]";
  const word = scope[0].toUpperCase() + scope.slice(1);
  return `[${word}]`;
}

/**
 * Sorts surface alerts for display: most severe first, then by label so a newer
 * routine notice can't cover a delay, then most recently updated.
 */
export function sortSurfaceAlerts(alerts: readonly AgencyAlert[]): readonly AgencyAlert[] {
  return alerts
    .map((alert) => ({
      alert,
      rank: classifySurfaceAlert(alert).rank,
      order: SURFACE_ALERT_LABELS.indexOf(surfaceAlertLabel(alert)),
    }))
    .sort((a, b) => b.rank - a.rank || a.order - b.order || b.alert.updatedAt - a.alert.updatedAt)
    .map(({ alert }) => alert);
}

/**
 * Pure collapse/expand state derivation: toggles an alert id inside an
 * immutable expanded-ids set (used by banner and pill accordions).
 */
export function toggleAlertId(
  expandedIds: ReadonlySet<string>,
  alertId: string,
): ReadonlySet<string> {
  const next = new Set(expandedIds);
  if (next.has(alertId)) {
    next.delete(alertId);
  } else {
    next.add(alertId);
  }
  return next;
}

/**
 * Escapes a string for literal (non-pattern) use inside a RegExp.
 * Single home for this helper, shared by every dynamic-pattern site.
 */
export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bounded get-or-compile cache for dynamic regex patterns. Inputs are
 * escaped internally; the factory receives the escaped key. The cache resets
 * at the entry bound so arbitrary user input cannot grow it without limit —
 * recompiling after a reset is cheap relative to matching.
 */
export function createPatternCache(
  buildFromEscaped: (escapedKey: string) => RegExp,
  maxEntries = 512,
): (rawInput: string) => RegExp {
  const cache = new Map<string, RegExp>();
  return (rawInput: string) => {
    const key = escapeRegExp(rawInput);
    let pattern = cache.get(key);
    if (!pattern) {
      if (cache.size >= maxEntries) cache.clear();
      pattern = buildFromEscaped(key);
      cache.set(key, pattern);
    }
    return pattern;
  };
}

// A bay is a platform label only where one can start; "North Bay 3" names a place.
const BAY_LABEL =
  /(?:^|[-:]|\b(?:at|from|to|stn\.?|station|terminal|transit cent(?:er|re)|platform|gate))[ \t]*\bbay(s?)[ \t:#-]*(?=\d)/gimu;
// Each reads one item, suffix included, and its separator, ending at the next number.
const BAY_COMMA = /\d+(?:(?!and(?!\p{L}))\p{L})*[ \t]*,[ \t:#-]*(?=\d)/iuy;
const BAY_CLOSE = /\d+(?:(?!and(?!\p{L}))\p{L})*[ \t]*(,[ \t]*)?(?:and|&)[ \t:#-]*(?=\d)/iuy;
// Real bays are small bare numbers, so a longer or lettered item may be a route.
const BAY_NUMBER = /\d{1,2}(?!\d|(?!and(?!\p{L}))\p{L})/iuy;

// Read list by list: Bun reports no match when one pattern backtracks through long lists.
function bayNumberStarts(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  for (const label of text.matchAll(BAY_LABEL)) {
    let next = label.index + label[0].length;
    const list = [next];
    const plural = label[1] !== "";
    BAY_COMMA.lastIndex = next;
    while (plural && BAY_COMMA.test(text)) list.push((next = BAY_COMMA.lastIndex));
    BAY_CLOSE.lastIndex = next;
    const close = plural ? BAY_CLOSE.exec(text) : null;
    if (close) list.push(BAY_CLOSE.lastIndex);
    const isBay = (start: number) => {
      BAY_NUMBER.lastIndex = start;
      return BAY_NUMBER.test(text);
    };
    if (plural && !list.every(isBay)) continue;
    // Only a plural list with one closing "and" or "&" is all bays; others may name routes.
    if (!close || (list.length === 2 && close[1])) list.length = 1;
    for (const start of list) starts.add(start);
  }
  return starts;
}

// Capitals mark where a word is glued on ("RedExpress", "toRed").
const GLUED_WORD = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})/gu;

// Word-like ids ("RED") sit inside ordinary words, so only a word that is, pluralises or folds
// to one counts; a possessive already splits into its own word.
function namesRouteWord(text: string, routeId: string, normalization: RouteIdNormalization) {
  const wanted = routeId.toUpperCase();
  const words = [text, text.replace(GLUED_WORD, " ")].flatMap(
    (value) => value.match(/[\p{L}\p{N}]+/gu) ?? [],
  );
  return words.some((word) => {
    const upper = word.toUpperCase();
    return [upper, upper.replace(/S$/, ""), upper.replace(/ES$/, "")].some(
      (form) => normalizeRouteId(form, normalization).toUpperCase() === wanted,
    );
  });
}

// Whole route tokens: never part of a longer number ("9" in "95"), a street
// ordinal, or another prefixed route ("M1" in "SIM1"). Letters may otherwise
// touch a token that has a digit, as operators glue branches and words onto ids.
// Ids with no digit are whole words; unspaced scripts glue particles on, so they end one.
const UNSPACED = String.raw`\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}`;
const WORD_CHAR = String.raw`(?![${UNSPACED}])[\p{L}\p{N}]`;
// "don't", "it's" and "we'd" end in no route; French "l'S" does, as its stem is one letter.
const CONTRACTION_ENDING = /^(?:t|s|d|m|ll|re|ve)$/i;
const ENGLISH_STEM = String.raw`(?<!\p{L})(?:i|\p{L}{2,}(?<!qu))['’]`;
const routeTokenPattern = createPatternCache((key) => {
  if (!/\d/.test(key) && /^\p{L}/u.test(key) && /\p{L}$/u.test(key)) {
    const afterContraction = CONTRACTION_ENDING.test(key) ? `(?<!${ENGLISH_STEM})` : "";
    return new RegExp(`(?<!${WORD_CHAR})${afterContraction}${key}(?!${WORD_CHAR})`, "gimu");
  }
  const start = /^\d/.test(key)
    ? // A clock hour after "bay" ("Thunder Bay 2:30") is not a route.
      `(?<!\\d)(?!(?<=\\bbays?[ \\t]+)${key}:[0-5]\\d)`
    : /^\p{L}.*\d/u.test(key)
      ? // A label or a list's "and" may be glued on ("M2andM3"); "BrandM1" is neither.
        "(?:(?<![\\p{L}\\d])|(?<=routes?|rtes?|rts?|bus|buses|shuttles?|(?:(?<![\\p{L}\\d])|\\d\\p{L}{0,3})and))"
      : "(?<!\\d)";
  // Only the number's own ordinal suffix excludes it ("21st", "8TH"), so
  // "5St. Clair" is route 5 glued to a street name. A route label before the
  // id ("Routes 1St. Clair") always wins.
  const suffix = /1[123]$/.test(key)
    ? "th"
    : (({ 1: "st", 2: "nd", 3: "rd" } as Record<string, string>)[key.slice(-1)] ?? "th");
  const end = /\d$/.test(key)
    ? `(?!\\d)(?:(?<=\\b(?:routes?|rtes?|rts?|bus|buses)[ \\t#-]*${key})|(?!${suffix}(?!\\p{L})))`
    : "(?!\\d)";
  return new RegExp(`${start}${key}${end}`, "gimu");
});

// A declared id matches only a whole word in its own case, so "AT" is not the preposition "at".
const caseSensitiveWordPattern = createPatternCache(
  (key) => new RegExp(`(?<!${WORD_CHAR})${key}(?!${WORD_CHAR})`, "u"),
);

// A declared single letter also counts in lower case beside "line" ("the a line", "a/b lines",
// "línea a"), unless it is plainly an article, as in "a line of cars" or "a line will form".
const letterLinePattern = createPatternCache((key) => {
  const letter = `(?<!${WORD_CHAR})${key}(?!${WORD_CHAR}|\\.m)`;
  const listed = String.raw`[ \t]*(?:,[ \t]*and\b|,|/|&|\band\b)[ \t]*`;
  const line = String.raw`l(?:ine|[ií]nea)s?(?!${WORD_CHAR})`;
  const article = String.raw`(?<!\bthe[ \t]+)${letter}[ \t]+line[ \t]+(?:of|(?:(?:will|may|might|could|can)[ \t]+)?form(?:s|ed|ing)?)\b`;
  return new RegExp(
    `(?!${article})${letter}(?:${listed}\\p{L}(?!${WORD_CHAR}))*[ \\t-]+lines?(?!${WORD_CHAR})` +
      `|(?<!${WORD_CHAR})${line}[ \\t:-]+(?:\\p{L}${listed})*${letter}`,
    "iu",
  );
});

const ownRoutePattern = createPatternCache(
  (key) => new RegExp(`(?<![\\p{L}\\p{N}])${key}(?![\\p{L}\\p{N}])`, "giu"),
);

/**
 * Text-pattern matcher linking alerts to a surface route for ROUTE CHIPS and
 * banners. Alerts carrying structured `routeIds` attribution (populated at
 * ingest from informedEntity.route_id / live-alerts `route`) match ONLY
 * through that attribution, title/description text is never consulted, so
 * non-surface advisories mentioning unrelated numbers cannot leak into a
 * route chip. Stored tokens are compared exactly: ingest owns their
 * normalization (normalizeRouteIdList at every ingest point), while this
 * matcher normalizes only its own routeId argument. Unattributed alerts fall
 * back to the text heuristic: the route id matched as a whole token against
 * title/description. Accessibility and station equipment outage alerts
 * (elevators, escalators) are excluded either way so Surface Transit cards only
 * display direct SurfaceAlert disruptions (see GLOSSARY.md "SurfaceAlert"
 * taxonomy). A network disruption matches every route, and a segment notice
 * naming no route matches each route its span runs along.
 *
 * For favourite/notification matching use matchAlertsForSubscribedRoute,
 * which trades some of this precision for recall.
 */
export function matchAlertsForRoute(
  routeId: string,
  alerts: readonly AgencyAlert[],
  routeIdNormalization?: RouteIdNormalization,
  routeLineMap?: Readonly<Record<string, string>>,
): readonly AgencyAlert[] {
  return matchRouteAlerts(routeId, alerts, false, routeIdNormalization, routeLineMap);
}

/**
 * Text-pattern matcher linking alerts to a user's SUBSCRIBED surface route
 * during push-notification evaluation. Structured attribution is consulted
 * first (same exact-token contract as matchAlertsForRoute), but an
 * attribution MISS falls through to the title/description heuristic: a
 * severe advisory mis-attributed at ingest must still reach a subscriber
 * whose favourited route appears only in its text.
 *
 * NOT for chips or banners, those surfaces keep matchAlertsForRoute's
 * strict-attribution semantics. Only favourite/notification matching
 * (doesAlertMatchSubscription) may call this; accessibility/equipment
 * exclusions apply on both paths.
 */
export function matchAlertsForSubscribedRoute(
  routeId: string,
  alerts: readonly AgencyAlert[],
  routeIdNormalization?: RouteIdNormalization,
  routeLineMap?: Readonly<Record<string, string>>,
): readonly AgencyAlert[] {
  return matchRouteAlerts(routeId, alerts, true, routeIdNormalization, routeLineMap);
}

interface ReadText {
  readonly text: string;
  readonly lowered: string;
  readonly bays: () => ReadonlySet<number>;
}

function once<T>(read: () => T): () => T {
  let result: { readonly value: T } | undefined;
  return () => (result ??= { value: read() }).value;
}

function readText(text: string): ReadText {
  const lowered = text.toLowerCase();
  return { text, lowered, bays: once(() => bayNumberStarts(lowered)) };
}

function readAlertWords(alert: AgencyAlert) {
  // A line break keeps a title's last word from labelling the description's first number.
  const published = readText(`${alert.title}\n${alert.description || ""}`);
  const routesOnly = once(() => {
    const text = withoutOtherNumbers(published.text);
    return text === published.text ? published : readText(text);
  });
  return {
    published,
    aboutEquipment: ["elevator", "escalator", "accessibility alert"].some((word) =>
      published.lowered.includes(word),
    ),
    routesOnly,
    /** What a route that starts with a digit is read from. */
    numberedRoutesOnly: once(() => {
      const { text } = routesOnly();
      const rest = withoutOwnRouteNames(text, alert.affectedRouteIds);
      return rest === text ? routesOnly() : readText(rest);
    }),
  };
}

/** An id such as "AB3", but not a label glued to a number, as in "RT3". */
const LETTERED_ID =
  /^(?!(?:routes?|rtes?|rts?|lines?|lignes?|l[ií]neas?|rutas?|tram|no|bus|buses|shuttles?|and)\d)\p{L}+\d+\p{L}*$/iu;

/** Blanks the lettered routes a notice is filed under, as the 3 in "AB3" is no Route 3. */
function withoutOwnRouteNames(text: string, routeIds: readonly string[] | undefined): string {
  return (routeIds ?? [])
    .filter((id) => LETTERED_ID.test(id))
    .reduce(
      (rest, id) => rest.replace(ownRoutePattern(id), (found) => "\u0000".repeat(found.length)),
      text,
    );
}

/** Every route is matched against the same notices, so each notice's text is read once. */
const wordsByAlert = new WeakMap<AgencyAlert, ReturnType<typeof readAlertWords>>();

function alertWords(alert: AgencyAlert) {
  let words = wordsByAlert.get(alert);
  if (!words) wordsByAlert.set(alert, (words = readAlertWords(alert)));
  return words;
}

/**
 * Shared matcher core behind both public variants. `rescueAttributionMiss`
 * selects the policy: false = chip/banner strictness (an attribution miss
 * never text-matches), true = notification recall (a miss consults
 * title/description text).
 */
function matchRouteAlerts(
  routeId: string,
  alerts: readonly AgencyAlert[],
  rescueAttributionMiss: boolean,
  routeIdNormalization?: RouteIdNormalization,
  routeLineMap?: Readonly<Record<string, string>>,
): readonly AgencyAlert[] {
  const matching: AgencyAlert[] = [];
  const routeNum = normalizeRouteId(routeId, routeIdNormalization);
  if (!routeNum) return matching;
  // A span's routes are canonical, so the route is read as the map's own line before comparing.
  const canonical = (id: string) =>
    translateRawRouteId(normalizeRouteId(id, routeIdNormalization), routeLineMap);
  const wanted = canonical(routeId);

  const routeToken = routeTokenPattern(routeNum);

  for (const alert of alerts) {
    if (alert.lifecycle !== "active" || alert.kind === "upcoming") {
      continue;
    }

    // Exclude accessibility alerts (which carry station equipment outages —
    // elevators, escalators, by construction of every provider's ingest
    // pipeline) from surface route alerts
    if (alert.kind === "accessibility") {
      continue;
    }

    if (isNetworkDisruption(alert)) {
      matching.push(alert);
      continue;
    }

    // A span naming no route reaches the routes it runs along, which no attribution lists.
    if (unnamedSpanRoutes(alert).some((id) => canonical(id) === wanted)) {
      matching.push(alert);
      continue;
    }

    // Trip-level notices name a small set of departures. Resolve their route
    // from static trip data at ingest; never infer it from clock times or prose.
    if (alert.scope === "trip") {
      if (alert.affectedRouteIds?.includes(routeNum)) matching.push(alert);
      continue;
    }

    // Structured attribution is consulted first on every path: exact
    // equality against stored tokens, they are already normalized by the
    // ingest contract on AgencyAlert.affectedRouteIds. On the strict path a miss ends
    // the alert's candidacy; on the notification path it falls through to
    // the text heuristic below.
    if (alert.affectedRouteIds && alert.affectedRouteIds.length > 0) {
      if (alert.affectedRouteIds.includes(routeNum)) {
        matching.push(alert);
        continue;
      }
      // A stopped mode lists the map's lines, which stand for the routes folded into them.
      if (alert.wholeModes && alert.affectedRouteIds.some((id) => canonical(id) === wanted)) {
        matching.push(alert);
        continue;
      }
      if (!rescueAttributionMiss || alert.routesFixed) {
        continue;
      }
    }

    const { published, aboutEquipment, routesOnly, numberedRoutesOnly } = alertWords(alert);

    // Secondary text safety check for elevator/escalator outages
    if (aboutEquipment) continue;

    const isNamedIn = ({ text, lowered, bays }: ReadText): boolean => {
      if (routeIdNormalization?.caseSensitiveRouteIds?.includes(routeNum)) {
        return (
          caseSensitiveWordPattern(routeNum).test(text) ||
          (/^\p{L}$/u.test(routeNum) && letterLinePattern(routeNum).test(text))
        );
      }
      if (routeIdNormalization?.wholeWordRouteIds) {
        return namesRouteWord(text, routeNum, routeIdNormalization);
      }
      return Array.from(lowered.matchAll(routeToken)).some((match) => !bays().has(match.index));
    };
    // Most texts never mention the route, so only one that does is read for what its numbers are.
    if (!isNamedIn(published)) continue;
    const words = /^\d/.test(routeNum) ? numberedRoutesOnly() : routesOnly();
    if (isNamedIn(words)) matching.push(alert);
  }

  return matching;
}
