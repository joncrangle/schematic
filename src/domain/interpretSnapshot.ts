import { MONTH, sentencesOf as splitSentences } from "~/domain/alerts/datedSentences";
import { addedServiceDenialRemover } from "~/domain/alerts/addedService";
import type {
  AgencyAlert,
  AgencyStationReference,
  AgencySnapshot,
  AlertKind,
  AlertInterpretationConfig,
  AlertInterpretationRule,
  AlertSourceValue,
  AgencyManifest,
  AlertScope,
  AlertServiceChange,
  EquipmentOutage,
  RouteIdNormalization,
  Schematic,
  SchematicStationId,
  SchematicStationIndexEntry,
} from "~/agencies/types";
import { harmlessSuspensionRemover } from "~/domain/alerts/endedLosses";
import { withoutOtherNumbers } from "~/domain/alerts/otherNumbers";
import { frenchPartialLoss, namedLines } from "~/domain/alerts/frenchPartialLoss";
import { namedRouteLoss } from "~/domain/alerts/namedRouteLoss";
import { losesOnlyNamedTrips } from "~/domain/alerts/namedTripLoss";
import { frenchRouteLossDays } from "~/domain/alerts/frenchWording";
import { reconcilePublishedRestorations } from "~/domain/alerts/publishedRestorations";
import {
  publishedImpactPeriod,
  statedNoServiceDay,
  splitPublishedCancellations,
} from "~/domain/alerts/publishedImpactPeriod";
import {
  isRecordedClosure,
  type ManifestClosure,
  manifestClosures,
  recordedClosureIdentity,
  onlyDate,
  statedClosedDate,
  statesClosure,
} from "~/domain/alerts/manifestClosures";
import { datedNotices, defaultDatedNotices, leftLongAfter } from "~/domain/alerts/statedClosures";
import { besideOfficeClosures } from "~/domain/alerts/officeClosures";
import { noticeClosedDay } from "~/domain/alerts/noticeClosedDay";
import { isEquipmentNotice } from "~/domain/alerts/equipmentNotice";
import { dayPeriod, isPartId } from "~/domain/alerts/datedSentences";
import {
  isListedOutage,
  listedOutageAlert,
  withListedOutages,
} from "~/domain/alerts/listedOutages";
import { readableNotice } from "~/domain/alerts/postedDay";
import { riderWordingRestorer } from "~/domain/alerts/riderWording";
import {
  runModes,
  statesWholeServiceStop,
  stoppedModes,
  type RunMode,
} from "~/domain/alerts/wholeServiceStop";
import { routesOfModes } from "~/domain/alerts/modeRoutes";
import { labelledStopClosure } from "~/domain/alerts/labelledStopClosure";
import { besideLaterLosses, mayBeInForce } from "~/domain/alerts/laterLosses";
import { isOutdatedNotice } from "~/domain/alerts/outdatedNotice";
import { partialImpactOf, plainImpactOf } from "~/domain/alerts/plainImpact";
import { PLACEHOLDER_ALERT_TITLE, UNEXPLAINED_LOSS } from "~/domain/alerts/placeholderTitle";
import { normalizedNoticeText } from "~/domain/alerts/noticeText";
import {
  alertPeriodsSignature,
  alertWindowsCanMerge,
  foldAlertPeriods,
  mergeAlertPeriods,
  periodsForAlert,
  summarizeAlertPeriods,
} from "~/domain/alerts/periods";
import { ROUTE_LOSS_TRIP_COUNT } from "~/domain/alerts/routeLossTrips";
import { stableAlertFallbackId } from "~/domain/alerts/stableAlertId";
import type { DecodedFeed, GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { SEVERITY_COLORS, SEVERITY_RANK, SeverityLadder, type Severity } from "~/domain/severity";
import { resolveContentLocale, type UiLocale } from "~/domain/locale";
import {
  composeAlertLanguageData,
  alertEffectName as effectName,
  STRUCTURED_ALERT_EFFECTS,
  type AlertStopClosurePattern,
  NO_SERVICE_CHANGE,
  RAISE_EXEMPT_CLAUSES,
} from "~/domain/alerts/rules";
import {
  alertDisplayStationReferences,
  alertNamedStationReferences,
  alertStationKey,
  alertStationReferences,
  alertStationRouteImpact,
  resolveAgencyStationReference,
  wholeRoutes,
  type StationReferenceResolutionOptions,
} from "~/domain/stationAlerts";
import { normalizeRouteIdList } from "~/domain/routeId";
import { alertRunLines, alertTargetRoutes } from "~/domain/alerts/runLines";
import { riderStationName, type RouteNaming, canonicalAlertRouteId } from "~/domain/riderNames";
import { segmentEndScopes, segmentSpan, type SegmentSpan } from "~/domain/alerts/segmentSpan";
import { createPatternCache } from "~/domain/surface/surfaceAlerts";
import { isNetworkDisruption, isSevereNetworkDisruption } from "~/domain/networkAlerts";

/** Station names resolve spans' ends, and sequences order the stations between them. */
export type InterpretationSchematic = Pick<Schematic, "stations" | "stationAliases"> &
  Partial<Pick<Schematic, "lines" | "sequences" | "branchSequences">>;

export interface InterpretSnapshotOptions {
  readonly agencyId: string;
  readonly now?: number | (() => number);
  /** Validated rider locale carried with the feed that produced this snapshot. */
  readonly locale?: UiLocale;
  readonly lineIds?: readonly string[];
  readonly routeLineMap?: Readonly<Record<string, string>>;
  readonly rules?: readonly AlertInterpretationRule[];
  readonly routeIdNormalization?: RouteIdNormalization;
  readonly equipmentKeywords?: Readonly<Record<string, readonly string[]>>;
  readonly interpretation?: AlertInterpretationConfig;
  readonly manifest?: Pick<AgencyManifest, "alertInterpretation"> &
    Partial<
      Pick<
        AgencyManifest,
        | "locale"
        | "name"
        | "shortName"
        | "modes"
        | "timezone"
        | "jurisdiction"
        | "routeInterpretation"
      >
    >;
  /** Provider-owned station identity index used to canonicalize feed stop ids. */
  readonly stationIndex?: readonly SchematicStationIndexEntry[];
  /** Optional schematic station names and aliases used for bounded name resolution. */
  readonly schematic?: InterpretationSchematic;
  /** Zone of the days in `statedClosures`; the manifest's own by default. */
  readonly timeZone?: string;
  /**
   * Set when a source declares partial coverage: a closed day its own words state is then an
   * incident named by its date, except in a last good copy of a partial source.
   */
  readonly closedDays?: { readonly outdatedIds: ReadonlySet<string> };
  /** A successfully fetched but partially degraded feed remains stale. */
  readonly feedIsStale?: boolean;
  /** Every stop the static feed lists; a detour widens off its stops only when this is known. */
  readonly knownStopIds?: ReadonlySet<string>;
  /** Every route the static feed lists; a stop of all buses narrows to them only when this is known. */
  readonly knownRouteIds?: ReadonlySet<string>;
  /** Names seeded routes go by, which only tell the line a French partial loss is about. */
  readonly seededRouteNames?: ReadonlyMap<string, string>;
}

export interface LineStatus {
  readonly lineId: string;
  readonly severity: Severity;
  readonly alerts: readonly AgencyAlert[];
}

/** Canonical colors are exported here as part of the interpretation seam. */
export { SEVERITY_COLORS, SEVERITY_RANK, SeverityLadder };
export { BASELINE_ALERT_RULES } from "~/domain/alerts/rules";

const ALERT_LANGUAGE_DATA = composeAlertLanguageData();
const EQUIPMENT_NON_IDENTIFIER_WORDS = new Set(
  ALERT_LANGUAGE_DATA.equipmentNonIdentifierWords.map(normalizeText),
);

interface AlertClassification {
  readonly kind: AlertKind;
  readonly severity: Severity;
  readonly serviceChange?: AlertServiceChange;
  /** The only routes the rule behind this reading is about. */
  readonly routeIds?: readonly string[];
  /** The kind enough unplaced trips would have had if severe; it still holds all-clears. */
  readonly unplacedLoss?: AlertKind;
}

function normalizeText(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function structuredEffect(effect: string | number | undefined): AlertClassification | undefined {
  if (effect === undefined) return undefined;
  const key = effectName(effect);
  if (!key) return undefined;
  return STRUCTURED_ALERT_EFFECTS[key];
}

const indexedPlatforms = new WeakMap<readonly SchematicStationIndexEntry[], ReadonlySet<string>>();
/** The multi-platform stations an alert closes only part of, when that is all it selects. */
function partiallyClosedStations(
  alertStops: readonly string[] | undefined,
  stationIndex: readonly SchematicStationIndexEntry[] | undefined,
): readonly SchematicStationIndexEntry[] | undefined {
  if (!alertStops || alertStops.length === 0 || !stationIndex || stationIndex.length === 0) {
    return undefined;
  }
  let platformIds = indexedPlatforms.get(stationIndex);
  if (!platformIds) {
    platformIds = new Set(stationIndex.flatMap((station) => station.platformIds));
    indexedPlatforms.set(stationIndex, platformIds);
  }
  if (alertStops.some((stopId) => !platformIds.has(stopId))) return undefined;
  const matchedStations = stationIndex.filter((station) =>
    station.platformIds.some((platformId) => alertStops.includes(platformId)),
  );
  const partly = matchedStations.every((station) => {
    if (station.platformIds.length <= 1) return false;
    const closedPlatforms = station.platformIds.filter((platformId) =>
      alertStops.includes(platformId),
    );
    return closedPlatforms.length < station.platformIds.length;
  });
  return partly && matchedStations.length > 0 ? matchedStations : undefined;
}

/** Unaffected routes may own the remaining platforms, so they cannot prove partial service. */
function routesCoverStations(
  alertRoutes: readonly string[],
  stations: readonly SchematicStationIndexEntry[],
): boolean {
  return (
    alertRoutes.length === 0 ||
    stations.every((station) =>
      (station.departureRouteIds ?? station.lines).every((routeId) =>
        alertRoutes.includes(routeId),
      ),
    )
  );
}

function interpretationRules(
  options: InterpretSnapshotOptions,
): readonly AlertInterpretationRule[] {
  return interpretationConfig(options).rules ?? [];
}

// Rule terms and stop-id patterns are manifest-bounded, so every snapshot
// reuses the same compiled expressions instead of rebuilding them per alert.
const rulePhrasePattern = createPatternCache(
  (escaped) => new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`),
);
const stopIdPatterns = new Map<string, RegExp>();
function stopIdPattern(source: string): RegExp {
  let pattern = stopIdPatterns.get(source);
  if (!pattern) {
    pattern = new RegExp(source, "gi");
    stopIdPatterns.set(source, pattern);
  }
  return pattern;
}

const textPatternCache = new Map<string, RegExp>();
function textPattern(source: string): RegExp {
  let pattern = textPatternCache.get(source);
  if (!pattern) {
    pattern = new RegExp(source, "u");
    textPatternCache.set(source, pattern);
  }
  return pattern;
}

/**
 * Every published text must be the one declared reminder, so added wording ends the match,
 * and so does any effect that states an impact.
 */
function isStandingNotice(alert: GenericAlert, notices: readonly string[] | undefined): boolean {
  if (!notices?.length) return false;
  const effect = effectName(alert.effect);
  if (effect && effect !== "NO_EFFECT" && effect !== "UNKNOWN_EFFECT") return false;
  const texts = [alert.title === PLACEHOLDER_ALERT_TITLE ? "" : alert.title, alert.description]
    .map((text) => normalizedNoticeText(text))
    .filter(Boolean);
  return (
    texts.length > 0 &&
    notices.some((notice) => texts.every((text) => text === normalizedNoticeText(notice)))
  );
}

const normalizedRuleTerms = new Map<string, string>();

/** Rule terms come from manifests, so the cache stays small. */
function normalizedRuleTerm(term: string): string {
  let normalized = normalizedRuleTerms.get(term);
  if (normalized === undefined) {
    normalized = normalizeText(term);
    normalizedRuleTerms.set(term, normalized);
  }
  return normalized;
}

/** Who a rule's wording is read for, and the places it may name. */
type RuleContext = Pick<InterpretSnapshotOptions, "manifest" | "schematic">;

function ruleMatches(
  alert: GenericAlert,
  rule: AlertInterpretationRule,
  { manifest: agency, schematic }: RuleContext = {},
): boolean {
  const { effects, sourceField, sourceValue, textIncludes, titleIncludes, textPatterns } =
    rule.match;
  if (effects && effects.length > 0) {
    const actualEffect = effectName(alert.effect);
    const matchesEffect = effects.some((candidate) => {
      return actualEffect === effectName(candidate);
    });
    if (!matchesEffect) return false;
  }

  if (sourceField !== undefined) {
    const value = alert.sourceFields?.[sourceField];
    if (value === undefined) return false;
    if (sourceValue !== undefined && !sourceValuesEqual(value, sourceValue)) {
      return false;
    }
  }

  const { wholeServiceStopTimezone, outdatedTimezone, plainImpact } = rule.match;
  if (outdatedTimezone && !isOutdatedNotice(alert, outdatedTimezone)) return false;
  if (plainImpact === "partial") {
    if (!partialImpactOf(alert, agency, schematic)) return false;
  } else if (plainImpact && plainImpactOf(alert, agency) !== plainImpact) return false;
  if (wholeServiceStopTimezone && !statesWholeServiceStop(alert, wholeServiceStopTimezone, agency))
    return false;
  if (!titleIncludes?.length && !textIncludes?.length && !textPatterns?.length) return true;
  const words = ruleWords(alert);
  let matches = words.matches.get(rule);
  if (matches === undefined) words.matches.set(rule, (matches = wordsMatch(words, rule)));
  return matches;
}

function wordsMatch({ source, texts }: RuleWords, rule: AlertInterpretationRule): boolean {
  const { textIncludes, titleIncludes, textPatterns } = rule.match;
  const body = rule.raisesOnly ? "raisingBody" : "body";
  const read = (kind: RuleText) => (texts[kind] ??= readRuleText(source, kind));
  if (textPatterns?.length) {
    const text = read(body);
    if (!textPatterns.some((pattern) => textPattern(pattern).test(text))) return false;
  }
  return (
    [
      [titleIncludes, "title"],
      [textIncludes, body],
    ] as const
  ).every(([terms, field]) => {
    if (!terms?.length) return true;
    const text = read(field);
    return terms.some((term) => {
      const normalizedTerm = normalizedRuleTerm(term);
      return normalizedTerm.length > 0 && rulePhrasePattern(normalizedTerm).test(text);
    });
  });
}

type RuleText = "title" | "body" | "raisingBody";
type PublishedWords = Pick<
  GenericAlert,
  "title" | "description" | "category" | "sourceTranslations"
>;
/** One wording as the rules read it, and which of them it matches. */
interface RuleWords {
  readonly source: PublishedWords;
  readonly texts: Partial<Record<RuleText, string>>;
  readonly matches: Map<AlertInterpretationRule, boolean>;
}
const MAX_RULE_WORDS = 1_000;
/** A notice comes back on every read, and some come once per route, so each wording is read once. */
const wordings = new Map<string, RuleWords>();
const ruleWordsOf = new WeakMap<GenericAlert, RuleWords>();

function ruleWords(alert: GenericAlert): RuleWords {
  let words = ruleWordsOf.get(alert);
  if (words) return words;
  const { title, description, category, sourceTranslations } = alert;
  const source: PublishedWords = { title, description, category, sourceTranslations };
  const key = JSON.stringify([title, description, category, sourceTranslations]);
  words = wordings.get(key);
  if (!words) {
    if (wordings.size >= MAX_RULE_WORDS) wordings.clear();
    wordings.set(key, (words = { source, texts: {}, matches: new Map() }));
  }
  ruleWordsOf.set(alert, words);
  return words;
}

function readRuleText(alert: PublishedWords, kind: RuleText): string {
  const translated = (field: "title" | "description") =>
    alert.sourceTranslations
      ?.filter((translation) => translation.field === field)
      .map((translation) => translation.text)
      .join(" ");
  const titles = [alert.title, translated("title")];
  const fields =
    kind === "title"
      ? titles
      : [...titles, alert.description, translated("description"), alert.category];
  // A raising rule reads each field alone and without clauses that deny a loss or report
  // its end, so a heading's end never takes the next field's words.
  return kind === "raisingBody"
    ? fields.map((field) => withoutExemptClauses(normalizeText(field ?? ""))).join(" ")
    : normalizeText(fields.map((field) => field ?? "").join(" "));
}

const withoutExemptClauses = (text: string) =>
  RAISE_EXEMPT_CLAUSES.reduce((rest, clause) => rest.replace(clause, " . "), text);

/** A notice's own excluded effect keeps a rule off every reading of it. */
function applicableRules(
  alert: GenericAlert,
  rules: readonly AlertInterpretationRule[],
): readonly AlertInterpretationRule[] {
  const effect = effectName(alert.effect);
  if (!effect) return rules;
  return rules.filter(
    (rule) => !rule.match.excludeEffects?.some((excluded) => effectName(excluded) === effect),
  );
}

function sourceValuesEqual(actual: AlertSourceValue, expected: AlertSourceValue): boolean {
  if (typeof actual !== typeof expected) return false;
  if (typeof actual === "string" && typeof expected === "string") {
    return normalizeText(actual) === normalizeText(expected);
  }
  return actual === expected;
}

/** A delay would hold back the all-clear for a closed day, so only a changed service is one. */
const closedDaysRating = (isChanged: boolean | undefined): AlertClassification =>
  isChanged ? { kind: "delay", severity: "degraded" } : { kind: "information", severity: "normal" };

function classifyWhole(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[],
): AlertClassification {
  const evidence = classifyEvidence(alert, options, baselineRules, rules);
  if (evidence.kind !== "accessibility" && isOnlyAboutEquipment(alert)) return ACCESSIBILITY;
  const winner = winningRule(alert, rules, options);
  const plainImpact = winner?.match.plainImpact;
  const isBelowMinimum = plainImpact !== undefined || winner?.belowMinimum === true;
  // Its place is bounded, but riders there have no service.
  const isLost =
    plainImpact === "partial" &&
    partialImpactOf(alert, options.manifest, options.schematic)?.isLost === true;
  return isLost || (interpretationConfig(options).minimumSeverity === "severe" && !isBelowMinimum)
    ? { ...evidence, kind: "suspension", severity: "severe" }
    : evidence;
}

const ACCESSIBILITY: AlertClassification = { kind: "accessibility", severity: "normal" };

/** An elevator or escalator is a station's accessibility, whatever its agency's rules rate it. */
function isOnlyAboutEquipment(alert: PreparedAlert): boolean {
  if (alert.statedClosure) return false;
  const copies = [alert, ...(alert.sourceCopies ?? [])];
  return isEquipmentNotice({
    heading: readableAlertTitle(alert),
    texts: [
      ...[...wordingOf(alert), ...copies].flatMap(({ title, description }) => [
        { field: "title" as const, text: isPlaceholderTitle(title, false) ? "" : title },
        { field: "description" as const, text: description ?? "" },
      ]),
      ...copies.flatMap((copy) => copy.sourceTranslations ?? []),
    ],
    effects: copies.flatMap((copy) => [copy.effect, ...(copy.raisingEffects ?? [])]),
    category: alert.category,
  });
}

function classifyEvidence(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[],
): AlertClassification {
  if (alert.statedClosure) return { kind: "suspension", severity: "severe" };
  const structured = structuredEffect(alert.effect);

  if (isStandingNotice(alert, interpretationConfig(options).standingNotices)) {
    return { kind: "information", severity: "degraded" };
  }
  // When an alert only closes a subset of platforms at multi-platform stations
  // (and other platforms remain open), it is a platform relocation or partial closure.
  // A published non-suspension effect already states the alert's meaning.
  const partialStations =
    !alert.statedImpact && (!structured || structured.kind === "suspension")
      ? partiallyClosedStations(alert.affectedStations, options.stationIndex)
      : undefined;
  if (!partialStations) return classifyStatement(alert, baselineRules, rules, structured, options);
  const softens = routesCoverStations(
    [...(alert.routeIds ?? []), ...(alert.lineId ? [alert.lineId] : [])],
    partialStations,
  );
  const stated = classifyStatement(alert, baselineRules, rules, structured, options);
  const partialImpact: AlertClassification = {
    kind: "delay",
    severity: "degraded",
    // A raised detour notice keeps its label.
    ...(!structured && stated.serviceChange ? { serviceChange: stated.serviceChange } : {}),
  };
  if (softens && alert.stopScoped !== false) return partialImpact;

  // A source that denies stop scope means more than the platforms another copy
  // selects, so it may read worse than a partial closure but never better.
  if (softens) return stated.severity !== "severe" ? partialImpact : stated;
  // A trip never suspends a route, so route coverage has no suspension to guard on one.
  if (alert.tripScoped && stated.kind === "suspension") return partialImpact;
  // Whatever routes it names, an unrated partial closure never reads as normal service.
  // Station cards list an accessibility notice by its kind, so that one keeps it.
  const unratedNormal =
    !structured && stated.severity === "normal" && stated.kind !== "accessibility";
  return unratedNormal ? partialImpact : stated;
}

function winningRule(
  alert: GenericAlert,
  rules: readonly AlertInterpretationRule[],
  context: RuleContext,
): AlertInterpretationRule | undefined {
  return rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => ruleMatches(alert, rule, context))
    .sort((a, b) => (b.rule.priority ?? 0) - (a.rule.priority ?? 0) || a.index - b.index)[0]?.rule;
}

/**
 * Whether a rule still reads this part of a notice's text as severe. A rule that rates any
 * wording it doesn't know would, so its rating never came from the losses left out.
 */
function ratesTextSevere(
  source: GenericAlert,
  text: string,
  rules: readonly AlertInterpretationRule[],
  context: RuleContext,
): boolean {
  const part = { ...source, title: text, description: undefined, sourceTranslations: undefined };
  const rule = winningRule(part, applicableRules(part, rules), context);
  if (rule?.result.severity !== "severe") return false;
  const { textPatterns, textIncludes, titleIncludes } = rule.match;
  return Boolean(textPatterns ?? textIncludes ?? titleIncludes);
}

/**
 * Leaves out losses a notice denies or says are over. Returns the alert itself when it has none,
 * so texts read for its rules are reused.
 */
function withoutDenials(source: GenericAlert): GenericAlert {
  const texts = [
    source.title,
    source.description,
    ...(source.sourceTranslations ?? []).map(({ text }) => text),
  ];
  const withoutMore = addedServiceDenialRemover(texts);
  const withoutHarmless = harmlessSuspensionRemover(texts) ?? ((text: string) => text);
  const strip = (text: string) =>
    withoutMore(withoutHarmless(text).replace(NO_SERVICE_CHANGE, "."));
  if (texts.every((text) => !text || strip(text) === text)) return source;
  return {
    ...source,
    title: source.title && strip(source.title),
    description: source.description && strip(source.description),
    sourceTranslations: source.sourceTranslations?.map((translation) => ({
      ...translation,
      text: strip(translation.text),
    })),
  };
}

/** What an alert's rules, effect and wording state, apart from the platforms it selects. */
function classifyStatement(
  source: PreparedAlert,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[],
  structured: AlertClassification | undefined,
  context: RuleContext,
): AlertClassification {
  const alert = withoutDenials(source);
  const matchingRule = winningRule(alert, rules, context);
  // A matching manifest rule is an explicit, agency-owned refinement. It
  // therefore wins over the protocol fallback; priority resolves overlaps.
  if (matchingRule) return matchingRule.result;

  // A structured effect is the operator's own machine-readable statement, and it
  // outranks anything we infer from prose. Baseline rules may still ELEVATE above
  // it, because a feed that publishes a bland effect while the text announces an
  // emergency is understating itself and the text is worth trusting.
  //
  // They may not CLEAR it. A resolution rule matches on prose anywhere in the
  // alert, and its terms are not specific to a resolution: "lifted" also appears
  // in "speed restriction lifted" and "cleared" in "snow has cleared", both of
  // which describe an ongoing severe disruption. Because the resolution tier is
  // applied before the structured effect, a structured NO_SERVICE reading "The
  // incident has cleared" was downgraded to information/normal and then dropped
  // from station status entirely, hiding a live severe alert because of a word
  // in its description.
  //
  // So: a resolution only wins when there is no structured effect to contradict.
  const highPriorityBaselineRule = baselineRules
    .filter((rule) => (rule.priority ?? 0) >= 150 && ruleMatches(alert, rule))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
  const clearsAlert =
    highPriorityBaselineRule !== undefined &&
    SEVERITY_RANK[highPriorityBaselineRule.result.severity] <=
      SEVERITY_RANK[structured?.severity ?? "normal"];
  if (highPriorityBaselineRule && (!structured || !clearsAlert)) {
    return highPriorityBaselineRule.result;
  }
  // "Pas de service sur la ligne 5" is no phrase of the rules, which can't tell what it is limited to.
  if (source.isPartLost && !highPriorityBaselineRule)
    return { kind: "suspension", severity: "severe" };

  if (structured) return structured;

  // Low-priority baseline rules (routine detour phrasing for unstructured feeds).
  const lowPriorityBaselineRule = baselineRules
    .filter((rule) => (rule.priority ?? 0) < 150 && ruleMatches(alert, rule))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
  if (lowPriorityBaselineRule) return lowPriorityBaselineRule.result;

  return { kind: "information", severity: "normal" };
}

const currentTime = ({ now }: InterpretSnapshotOptions): number =>
  typeof now === "function" ? now() : (now ?? Date.now());

/** Read only for a notice that doesn't rate normal, as an old one is read a second time. */
function leftToday(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
): Pick<PreparedAlert, "lossLeft" | "changeLeft" | "isOver"> {
  const { manifest = {} } = options;
  const timeZone = interpretationConfig(options).datedSentencesTimezone ?? manifest.timezone;
  if (alert.lossLeft !== undefined || !timeZone) return alert;
  return leftLongAfter(alert, timeZone, manifest, currentTime(options)) ?? {};
}

/**
 * A closed office stops no service, so a notice rated severe takes the rating of what else it says.
 * The feed's own effect for a loss always stands.
 */
function classifyAlert(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[],
): AlertClassification {
  const reading = classifyLosses(alert, options, baselineRules, rules);
  if (reading.severity !== "severe" || alert.statedClosure) return reading;
  if (structuredEffect(alert.effect)?.severity === "severe") return reading;
  const beside = besideOfficeClosures(alert);
  if (beside === undefined) return reading;
  if (!beside) return { kind: "information", severity: "normal" };
  const rest = { ...alert, title: beside, description: undefined, sourceTranslations: undefined };
  return classifyLosses(rest, options, baselineRules, rules);
}

/**
 * A notice's closed days have parts of their own, so one rated severe takes the rating of what else
 * it loses today. Only a manifest's rule for closed days that were read says more.
 */
function classifyLosses(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[],
): AlertClassification {
  const reading = classifyWhole(alert, options, baselineRules, rules);
  if (alert.statedClosure) return reading;
  if (reading.severity !== "severe")
    return isDoneButForClosedDays(alert, reading, options) ? closedDaysRating(false) : reading;
  const { lossLeft, changeLeft } = leftToday(alert, options);
  // Weather, a strike or an open end may cost more than any rule says.
  if (lossLeft === undefined || mayBeInForce(lossLeft)) return reading;
  if (winningRule(alert, rules, options)?.match.sourceField === "closedDaysRead") return reading;
  const calm = closedDaysRating(changeLeft);
  if (!lossLeft) return calm;
  const rest = { ...alert, title: lossLeft, description: undefined, sourceTranslations: undefined };
  const own = classifyWhole(rest, options, baselineRules, rules);
  return isWorse(own, calm) ? own : calm;
}

/**
 * Whether a delay was only about days now past and closed days, which have parts of their own. The
 * feed's own effect and a detour always stand.
 */
function isDoneButForClosedDays(
  alert: PreparedAlert,
  { kind, severity, serviceChange }: AlertClassification,
  options: InterpretSnapshotOptions,
): boolean {
  if (kind !== "delay" || severity !== "degraded" || serviceChange) return false;
  if (structuredEffect(alert.effect) || alert.mergedWording?.length) return false;
  if (isStandingNotice(alert, interpretationConfig(options).standingNotices)) return false;
  const { lossLeft, changeLeft, isOver } = leftToday(alert, options);
  return lossLeft === "" && changeLeft === false && isOver === true;
}

function isWorse(reading: AlertClassification, than: AlertClassification): boolean {
  return SEVERITY_RANK[reading.severity] > SEVERITY_RANK[than.severity];
}

/** Route rows, station cards and line status sort by kind, so accessibility can't switch. */
function withReading(
  current: AlertClassification,
  reading: AlertClassification,
): AlertClassification {
  const kind = [current.kind, reading.kind].includes("accessibility") ? current.kind : reading.kind;
  return { ...current, ...reading, routeIds: reading.routeIds, kind };
}

/** The alert's own classification, worsened by any raising effect that reads worse. */
function classifyReadings(
  alert: GenericAlert,
  options: InterpretSnapshotOptions,
  baselineRules: readonly AlertInterpretationRule[],
  rules: readonly AlertInterpretationRule[] = interpretationRules(options),
): AlertClassification {
  const applicable = applicableRules(alert, rules);
  return (alert.raisingEffects ?? []).reduce(
    (worst, effect) => {
      if (worst.kind === "upcoming") return worst;
      const reading = classifyAlert({ ...alert, effect }, options, baselineRules, applicable);
      const silent = worst.severity === "normal" && !worst.serviceChange;
      if (!silent && !isWorse(reading, worst)) return worst;
      return withReading(worst, reading);
    },
    classifyAlert(alert, options, baselineRules, applicable),
  );
}

/**
 * The kind and severity an alert's own evidence supports, for comparing copies of it.
 * Raises are left out, so a raised copy never replaces one that is severe without them.
 */
export function alertImpact(alert: GenericAlert, options: InterpretSnapshotOptions) {
  const standing = interpretationRules(options).filter((rule) => !rule.raisesOnly);
  return classifyReadings(alert, options, ALERT_LANGUAGE_DATA.baselineRules, standing);
}

function lifecycleFor(
  alert: Pick<GenericAlert, "startsAt" | "endsAt" | "activePeriods">,
  now: number,
): AgencyAlert["lifecycle"] {
  if (alert.activePeriods?.length) {
    if (
      alert.activePeriods.some(
        ({ startsAt, endsAt }) =>
          (startsAt === undefined || now >= startsAt) && (endsAt === undefined || now < endsAt),
      )
    ) {
      return "active";
    }
    if (alert.activePeriods.some(({ startsAt }) => startsAt !== undefined && now < startsAt)) {
      return "upcoming";
    }
    return "expired";
  }
  if (alert.endsAt !== undefined && now >= alert.endsAt) return "expired";
  if (now < alert.startsAt) return "upcoming";
  return "active";
}

function freshnessFromReceipt(
  timestamp: number | undefined,
  feedIsStale = false,
): AgencySnapshot["freshness"] {
  if (!timestamp || timestamp <= 0) return "unavailable";
  if (feedIsStale) return "stale";
  // The source header describes the operator's last content change, not when
  // this application successfully received the feed. A quiet but healthy
  // feed must not become stale merely because its payload is unchanged.
  return "live";
}

function interpretationConfig(options: InterpretSnapshotOptions): AlertInterpretationConfig {
  return {
    stopIdPattern:
      options.interpretation?.stopIdPattern ?? options.manifest?.alertInterpretation?.stopIdPattern,
    inferSpans:
      options.interpretation?.inferSpans ?? options.manifest?.alertInterpretation?.inferSpans,
    openEndedEndTimestamp:
      options.interpretation?.openEndedEndTimestamp ??
      options.manifest?.alertInterpretation?.openEndedEndTimestamp,
    noServiceDateTimezone:
      options.interpretation?.noServiceDateTimezone ??
      options.manifest?.alertInterpretation?.noServiceDateTimezone,
    datedSentencesTimezone:
      options.interpretation?.datedSentencesTimezone ??
      options.manifest?.alertInterpretation?.datedSentencesTimezone,
    statedClosures:
      options.interpretation?.statedClosures ??
      options.manifest?.alertInterpretation?.statedClosures,
    preserveFeedPeriods:
      options.interpretation?.preserveFeedPeriods ??
      options.manifest?.alertInterpretation?.preserveFeedPeriods,
    reconcileUntimedNotices:
      options.interpretation?.reconcileUntimedNotices ??
      options.manifest?.alertInterpretation?.reconcileUntimedNotices,
    reconcilePublishedRestorations:
      options.interpretation?.reconcilePublishedRestorations ??
      options.manifest?.alertInterpretation?.reconcilePublishedRestorations,
    titleDateTimezone:
      options.interpretation?.titleDateTimezone ??
      options.manifest?.alertInterpretation?.titleDateTimezone,
    lineIds:
      options.lineIds ??
      options.interpretation?.lineIds ??
      options.manifest?.alertInterpretation?.lineIds,
    routeNames:
      options.interpretation?.routeNames ?? options.manifest?.alertInterpretation?.routeNames,
    openingRouteNames:
      options.interpretation?.openingRouteNames ??
      options.manifest?.alertInterpretation?.openingRouteNames,
    routeLineMap:
      options.routeLineMap ??
      options.interpretation?.routeLineMap ??
      options.manifest?.alertInterpretation?.routeLineMap,
    rules:
      options.rules ??
      options.interpretation?.rules ??
      options.manifest?.alertInterpretation?.rules,
    minimumSeverity:
      options.interpretation?.minimumSeverity ??
      options.manifest?.alertInterpretation?.minimumSeverity,
    standingNotices:
      options.interpretation?.standingNotices ??
      options.manifest?.alertInterpretation?.standingNotices,
    routeIdNormalization:
      options.routeIdNormalization ??
      options.interpretation?.routeIdNormalization ??
      options.manifest?.alertInterpretation?.routeIdNormalization,
    stripLinePrefixFromTitle:
      options.interpretation?.stripLinePrefixFromTitle ??
      options.manifest?.alertInterpretation?.stripLinePrefixFromTitle,
    equipmentKeywords:
      options.equipmentKeywords ??
      options.interpretation?.equipmentKeywords ??
      options.manifest?.alertInterpretation?.equipmentKeywords,
  };
}

/**
 * Mines structured equipment outages from alert text. The keyword map is
 * manifest-driven; equipment name/location parsing is shared Core policy.
 */
function equipmentOutagesForAlert(
  rawText: string,
  alertId: string,
  keywords: Readonly<Record<string, readonly string[]>> | undefined,
): readonly EquipmentOutage[] | undefined {
  const text = rawText || "";
  const lower = text.toLowerCase();
  const entries = Object.entries(keywords ?? {});
  const hit = entries
    .filter(([, words]) => words.some((word) => lower.includes(word.toLowerCase())))
    .sort(
      (first, second) =>
        Math.min(
          ...first[1]
            .map((word) => lower.indexOf(word.toLowerCase()))
            .filter((index) => index >= 0),
        ) -
        Math.min(
          ...second[1]
            .map((word) => lower.indexOf(word.toLowerCase()))
            .filter((index) => index >= 0),
        ),
    )[0];
  if (!hit) return undefined;
  const [type, words] = hit;
  const matchedWord = words.find((word) => lower.includes(word.toLowerCase())) ?? type;
  const escapedKeyword = [...matchedWord]
    .map((character) => (".*+?^${}()|[]\\".includes(character) ? `\\${character}` : character))
    .join("");
  // Equipment names can contain accented letters. Language catalogs identify
  // common status words so they do not get absorbed as part of the name.
  const match = text.match(
    new RegExp(
      `(^|[^\\p{L}\\p{N}])(${escapedKeyword})(?:\\s+([\\p{L}\\p{N}]+))?(?![\\p{L}\\p{N}])`,
      "iu",
    ),
  );
  const identifier = match?.[3];
  const equipment =
    match && identifier && !EQUIPMENT_NON_IDENTIFIER_WORDS.has(normalizeText(identifier))
      ? `${match[2]} ${identifier}`
      : (match?.[2] ?? matchedWord);
  const cleaned = text.replace(/^[^:]+:\s*/, "");
  const location = cleaned
    .replace(equipment, "")
    .replace(/out of service\s*/i, "")
    .replace(/while we perform maintenance.*/i, "")
    .trim()
    .replace(/^from\s+/i, "");

  // Downstream station grouping only branches on elevator/escalator;
  // manifest-specific equipment lands on "other" with its name preserved.
  const outageType = type === "elevator" || type === "escalator" ? type : "other";
  return [{ id: alertId, type: outageType, equipment, location, rawText: text }];
}

/** Applied after raw decoding so direct feeds and daemon relays receive identical attribution. */
function namedRouteIds(
  alert: GenericAlert,
  config: AlertInterpretationConfig,
): readonly string[] | undefined {
  if (
    config.openingRouteNames === "only" ||
    alert.tripScoped ||
    alert.routeIds?.length ||
    alert.lineId ||
    alert.targets?.some((target) => target.routeId)
  )
    return alert.routeIds;
  const matches = routesNamedIn(alert, config.routeNames);
  return matches.length ? matches : alert.routeIds;
}

const nameTokens = (text: string) =>
  normalizeText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function routesNamedIn(
  alert: AlertWording,
  routeNames: AlertInterpretationConfig["routeNames"] = {},
): string[] {
  // The day in "January 1" is not Route 1, nor is the "26" of "December 24 to 26".
  const dates = new RegExp(
    String.raw` ${MONTH} (?:\d{1,2}|x+)(?: (?:and|to|through) \d{1,2})*(?= )`,
    "gu",
  );
  const read = (words: string) => ` ${nameTokens(words)} `.replace(dates, " ");
  const published = `${alert.title}\n${alert.description ?? ""}`;
  const text = read(published);
  // Only a name that is a bare number can be mistaken for a time. An "x" stands where each digit
  // was, or "Dec 28 - 8" would leave "Dec 8".
  const numbers = read(withoutOtherNumbers(published).replaceAll("\u0000", "x"));
  return Object.entries(routeNames)
    .filter(([, names]) =>
      names.some((name) =>
        (/^\d+$/u.test(name) ? numbers : text).includes(` ${nameTokens(name)} `),
      ),
    )
    .map(([id]) => id);
}

/** Words apart by one space, with every "and", comma or slash as "+", so a list shows as one. */
const listTokens = (text: string) =>
  normalizeText(text)
    .replace(/\band\b|[&/,]/gu, " + ")
    .replace(/[^\p{L}\p{N}+]+/gu, " ")
    .trim();

/** What may stand between two names of a list, as in "A Line and the B Line". */
const LIST_CONTINUES = /^(?: (?:rail|lines?|branch|trains?|service))*(?: \+)+(?: the)?(?= )/u;

/**
 * Reads the routes a title opens with: one name, or each name of a list. None when another route's
 * name follows directly, as in "Harbor Line Quay Branch", which leaves open whose notice it is.
 */
function openingRoutesReader(
  routeNames: AlertInterpretationConfig["routeNames"] = {},
): (title: string) => string[] {
  const names = Object.entries(routeNames).flatMap(([routeId, spellings]) =>
    spellings.map((name) => {
      const words = listTokens(name)
        .split(" ")
        .filter((word) => word !== "+");
      return { routeId, pattern: new RegExp(`^ ${words.join("(?: \\+)? ")}(?= |$)`, "u") };
    }),
  );
  return (title) => {
    const routeIds = new Set<string>();
    let rest = ` ${listTokens(title)}`.replace(/^(?: (?:the|all|no))+ /, " ");
    const nameAhead = () => {
      const found = names.map(({ routeId, pattern }) => ({
        routeId,
        length: pattern.exec(rest)?.[0].length ?? 0,
      }));
      const longest = Math.max(0, ...found.map(({ length }) => length));
      rest = rest.slice(longest);
      return longest === 0
        ? []
        : found.flatMap(({ routeId, length }) => (length === longest ? [routeId] : []));
    };
    for (;;) {
      const named = nameAhead();
      if (named.length === 0) return [...routeIds];
      for (const routeId of named) routeIds.add(routeId);
      // Anything but a list goes on about the routes already named.
      const next = LIST_CONTINUES.exec(rest);
      if (next) {
        rest = rest.slice(next[0].length);
        continue;
      }
      rest = rest.replace(/^(?: (?:rail|lines?))+/u, "");
      const follower = nameAhead();
      const isOpen = follower.length > 0 && !follower.some((routeId) => routeIds.has(routeId));
      return isOpen ? [] : [...routeIds];
    }
  };
}

/**
 * Gives each notice that opens with a route's name that route, and one wording to copies that
 * differ only by a plural or an added sentence, so they merge. Its words still bound it to a
 * stretch. Stops stay when they aren't the whole route, since they then say more than its name.
 */
function withOpeningRoutes(
  alerts: readonly GenericAlert[],
  config: AlertInterpretationConfig,
  options: InterpretSnapshotOptions,
  stationCandidates: readonly StationTextCandidate[],
): readonly GenericAlert[] {
  if (!config.openingRouteNames) return alerts;
  const openingRoutes = openingRoutesReader(config.routeNames);
  const stations = stationResolutionOptions(options);
  const placed = alerts.map((alert) => {
    if (alert.tripScoped || alert.tripIds?.length || alert.agencyWide) return alert;
    const opening = openingRoutes(alert.title);
    // A filed route that the title names too is kept, and stands alone against another's opening.
    const filed = routesNamedIn({ title: alert.title }, config.routeNames).filter((routeId) =>
      alert.routeIds?.includes(routeId),
    );
    if (filed.length > 0 && !filed.some((routeId) => opening.includes(routeId))) return alert;
    const routeIds = [...new Set([...opening, ...filed])];
    // "All Harbor Line trains" are only that line's.
    const withoutAll = (text: string) => text.replace(/^\W*all\b/iu, "");
    const rest = {
      ...alert,
      title: withoutAll(alert.title),
      description: alert.description && withoutAll(alert.description),
    };
    if (opening.length === 0 || statesNetworkLoss(rest)) return alert;
    const listed = new Set(
      spatialReferences(alert, stations).flatMap(({ stationId }) => stationId ?? []),
    );
    const coversRoutes = (options.stationIndex ?? []).every(
      ({ id, schematicId, departureRouteIds = [] }) =>
        listed.has(schematicId ?? id) ||
        !departureRouteIds.some((route) => routeIds.includes(route)),
    );
    if (listed.size > 0 && !coversRoutes) return alert;
    return {
      ...alert,
      lineId: undefined,
      routeIds,
      targets: undefined,
      affectedStations: undefined,
    };
  });
  const own = placed.filter((alert, index) => alert !== alerts[index]);
  return placed.map((alert, index) => {
    if (alert === alerts[index]) return alert;
    const title = own
      .filter((other) => isFullerCopy(other, alert, config, options, stationCandidates))
      .reduce(
        (fullest, { title }) => (title.length > fullest.length ? title : fullest),
        alert.title,
      );
    return title === alert.title
      ? alert
      : { ...alert, title, ...(alert.description ? { description: title } : {}) };
  });
}

/**
 * Whether `other` is `alert` again, word for word but for plurals and added sentences. A publisher
 * gives its copies windows of their own, so it is enough that both apply now. Two notices for
 * different times or stretches, or that rate differently, are never copies.
 */
function isFullerCopy(
  other: GenericAlert,
  alert: GenericAlert,
  config: AlertInterpretationConfig,
  options: InterpretSnapshotOptions,
  stationCandidates: readonly StationTextCandidate[],
): boolean {
  if (other === alert || other.routeIds?.join() !== alert.routeIds?.join()) return false;
  const saysOnlyItsTitle = (notice: GenericAlert) =>
    !notice.description || normalizedDescription(notice) === normalizedAlertText(notice.title);
  if (!saysOnlyItsTitle(other) || !saysOnlyItsTitle(alert)) return false;
  const now = currentTime(options);
  const applies = (notice: GenericAlert) => lifecycleFor(notice, now) === "active";
  const window = (notice: GenericAlert) => JSON.stringify(periodsForAlert(notice));
  if (window(other) !== window(alert) && !(applies(other) && applies(alert))) return false;
  const sentences = ({ title }: GenericAlert) =>
    sentencesOf(title)
      .map((sentence) => nameTokens(sentence).replace(/s\b/g, ""))
      .filter(Boolean);
  const words = sentences(other);
  if (!sentences(alert).every((sentence, index) => sentence === words[index])) return false;
  // An added sentence may bound the notice, and riders beyond that stretch would lose it.
  const reading = (notice: GenericAlert) => {
    const { kind, severity, scope, fromStation, toStation, affectedStations } = toAgencyAlert(
      prepareAlertEvidence(notice, config, stationCandidates, options),
      now,
      options,
      stationCandidates,
    );
    return JSON.stringify([kind, severity, scope, fromStation, toStation, affectedStations]);
  };
  return reading(other) === reading(alert);
}

function affectedLines(
  alert: PreparedAlert,
  config: AlertInterpretationConfig,
): readonly string[] | undefined {
  // A raw route id is not a line id. Bus-only agencies commonly use the same
  // numeric route labels as another agency's rail lines, so line attribution
  // must be opt-in through an agency manifest declaration or explicit map.
  if (config.lineIds === undefined && config.routeLineMap === undefined) {
    return undefined;
  }

  const declared = config.lineIds ? new Set(config.lineIds) : undefined;
  const mappings = config.routeLineMap ?? {};
  const routeIds = alert.routeIds ?? [];
  const result: string[] = [];
  const normalizeRouteToken = (routeId: string): string =>
    routeId
      .trim()
      .replace(/^line\s*/i, "")
      .trim();

  const add = (lineId: string | undefined) => {
    if (!lineId || (declared && !declared.has(lineId)) || result.includes(lineId)) return;
    result.push(lineId);
  };

  add(alert.lineId);
  for (const routeId of routeIds) {
    add(
      mappings[routeId] ??
        mappings[routeId.toLowerCase()] ??
        (declared ? (declared.has(routeId) ? routeId : undefined) : undefined),
    );
    if (declared) {
      const normalizedRouteId = normalizeRouteToken(routeId);
      if (declared.has(normalizedRouteId)) add(normalizedRouteId);
    }
  }
  // A merge keeps one copy's line field, so each copy's own is read too.
  for (const copy of alert.sourceCopies ?? []) add(copy.lineId);

  return result.length > 0 ? result : undefined;
}

const indexedStationNames = new WeakMap<
  readonly SchematicStationIndexEntry[],
  ReadonlySet<string>
>();
function isKnownStationName(
  name: string,
  candidates: readonly StationTextCandidate[],
  stationIndex: readonly SchematicStationIndexEntry[] = [],
): boolean {
  // A bare number reads as a time as easily as a station, and a trailing joiner starts a range.
  if (!/\D/u.test(name) || !/[\p{L}\p{N}.)]$/u.test(name)) return false;
  // Station keys drop non-Latin letters, which could hide a wider loss; the \u escapes are ʻokinas.
  if (/(?![\p{Script=Latin}\u02bb\u02bc])\p{L}/u.test(name)) return false;
  const key = alertStationKey(name);
  let indexed = indexedStationNames.get(stationIndex);
  if (!indexed) {
    indexed = new Set(stationIndex.map((station) => alertStationKey(station.name)));
    indexedStationNames.set(stationIndex, indexed);
  }
  return indexed.has(key) || candidates.some((candidate) => candidate.key === key);
}

type StationNameTest = (name: string) => boolean;

function stationNameTest(
  candidates: readonly StationTextCandidate[],
  options: InterpretSnapshotOptions,
): StationNameTest {
  return (name) => isKnownStationName(name, candidates, options.stationIndex);
}

function withoutHarmlessEndings(
  text: string | undefined,
  pattern: AlertStopClosurePattern,
): string {
  let rest = (text ?? "").trim();
  for (;;) {
    const shorter = rest.replace(pattern.harmlessEnding, "").trim();
    if (shorter === rest) return rest;
    rest = shorter;
  }
}

function namesOnlyStop(
  text: string | undefined,
  pattern: AlertStopClosurePattern,
  isStation: StationNameTest,
): boolean {
  const closed = pattern.closure.exec(withoutHarmlessEndings(text, pattern))?.[1];
  if (!closed) return false;
  if (pattern.stop.test(closed)) return true;
  const name = closed.replace(/^the\s+/iu, "");
  const bare = name.replace(pattern.stopNoun, "");
  if (bare !== name && isStation(bare)) return true;
  return isStation(name) && !pattern.genericName.test(alertStationKey(name));
}

/** One source record's text, kept when merging copies drops it. */
interface AlertWording {
  readonly title: string;
  readonly description?: string;
}

/** Core evidence about a decoded alert that no source publishes. */
type PreparedAlert = GenericAlert & {
  /** The whole notice, shown to riders where only one of its dated sentences is rated. */
  readonly noticeText?: string;
  /** A day its notice says has no service at all, which no agency rule may rate lower. */
  readonly statedClosure?: true;
  /** What it still loses today beside closed days that have parts of their own. */
  readonly lossLeft?: string;
  readonly changeLeft?: boolean;
  /** Every other day it is about has passed, and nothing in it holds on any day. */
  readonly isOver?: boolean;
  readonly mergedWording?: readonly AlertWording[];
  /** A merged copy forbade stop scope; kept apart so deduplication still reads each source mark. */
  readonly stopScopeDenied?: boolean;
  /** A manifest pattern is the only evidence for the attached stops. */
  readonly patternStopsOnly?: boolean;
  /** Routes read from a stop closure's own text, which can't bound a wider notice. */
  readonly textRouteIds?: readonly string[];
  /** Selectors that inferred stop targets stand in for until output. */
  readonly sourceTargets?: GenericAlert["targets"];
  /** Merged copies that bound no station, so each one's own station scope survives the merge. */
  readonly untargetedCopies?: readonly GenericAlert[];
  /** Every record behind a merge, since the merged text drops what some of them state. */
  readonly sourceCopies?: readonly GenericAlert[];
  /** Its French words lose service only on some lines or at some stops, whichever they are. */
  readonly partialLoss?: "route" | "station";
  /** Those lines or stops are the ones the notice is about, so its riders have no service. */
  readonly isPartLost?: boolean;
  /** Some of those lines aren't known, so any rider may be affected. */
  readonly hasUnknownLines?: true;
};

type TextTest = (text: string | undefined, pattern: AlertStopClosurePattern) => boolean;

/** Every copy's wording must pass, so text dropped by a merge can't hide a wider loss. */
function everyWordingPasses(
  wording: readonly AlertWording[],
  pattern: AlertStopClosurePattern,
  passes: TextTest,
): boolean {
  return wording.every(
    ({ title, description }) =>
      (isPlaceholderTitle(title, false) || passes(title, pattern)) && passes(description, pattern),
  );
}

/** Narrows only when the stop closure is the whole impact, so unclear wording stays wide. */
function closesOnlyIdentifiedStop(alert: PreparedAlert, isStation: StationNameTest): boolean {
  const addsNothing: TextTest = (text, pattern) =>
    !withoutHarmlessEndings(text, pattern) || namesOnlyStop(text, pattern, isStation);
  return ALERT_LANGUAGE_DATA.stopClosurePatterns.some(
    (pattern) =>
      namesOnlyStop(alert.title, pattern, isStation) &&
      addsNothing(alert.description, pattern) &&
      everyWordingPasses(alert.mergedWording ?? [], pattern, addsNothing),
  );
}

/** The same whole-impact rule for notices whose stop ID a manifest pattern identifies. */
function closesOnlyPatternStops(alert: PreparedAlert, isStation: StationNameTest): boolean {
  const addsNothing: TextTest = (text, pattern) => {
    const rest = withoutHarmlessEndings(text, pattern);
    return !rest || pattern.identifiedClosure.test(rest) || namesOnlyStop(rest, pattern, isStation);
  };
  return (
    ALERT_LANGUAGE_DATA.stopClosurePatterns.some((pattern) =>
      everyWordingPasses(wordingOf(alert), pattern, addsNothing),
    ) || labelledClosureOf(alert, alert.affectedStations ?? []) !== undefined
  );
}

/** A labelled closure of these stops and no others, in every copy and translation. */
function labelledClosureOf(alert: PreparedAlert, stopIds: readonly string[]) {
  const texts = [
    ...wordingOf(alert).flatMap(({ title, description }) => [title, description ?? ""]),
    ...(alert.sourceTranslations ?? []).map((translation) => translation.text),
  ].filter((text) => !isPlaceholderTitle(text, false));
  const closure = labelledStopClosure(alert.title, texts);
  return closure?.stopIds.every((stopId) => stopIds.includes(stopId)) ? closure : undefined;
}

function wordingOf({ title, description, mergedWording }: PreparedAlert): AlertWording[] {
  return [{ title, description }, ...(mergedWording ?? [])];
}

/** Every published text of a notice, merged copies and translations included. */
function statedTexts(alert: PreparedAlert): string[] {
  const texts = [
    ...wordingOf(alert).flatMap(({ title, description }) => [title, description ?? ""]),
    ...(alert.sourceTranslations ?? []).map((translation) => translation.text),
  ].filter((text) => text && !isPlaceholderTitle(text, false));
  return texts.map(addedServiceDenialRemover(texts));
}

const sentencesOf = (text: string): string[] =>
  text.split(/[.!?;](?=\s|$)|[\r\n\u2028\u2029]/u).map(normalizeText);

/** Whether a sentence says a route or service, rather than some of its trips, is lost. */
function statesRouteLoss(alert: PreparedAlert): boolean {
  const patterns = ALERT_LANGUAGE_DATA.networkLossPatterns;
  return statedTexts(alert)
    .flatMap(sentencesOf)
    .filter((sentence) => !patterns.some(({ tripSubject }) => tripSubject.test(sentence)))
    .some((sentence) =>
      patterns.some(
        ({ routeSubject, loss, exempt }) =>
          routeSubject.test(sentence) && loss.test(sentence.replace(exempt, " ")),
      ),
    );
}

/** Whether any copy's sentence says every route or the whole system loses service. */
function statesNetworkLoss(alert: PreparedAlert): boolean {
  const texts = statedTexts(alert);
  // Other words anywhere in the notice may qualify a denial, so every text must be one.
  const onlyDenials = texts
    .map(normalizeText)
    .every((text) =>
      ALERT_LANGUAGE_DATA.networkLossPatterns.some(({ denial }) => denial.test(text)),
    );
  if (onlyDenials) return false;
  return texts
    .flatMap(sentencesOf)
    .some((sentence) =>
      ALERT_LANGUAGE_DATA.networkLossPatterns.some(
        ({ subject, loss, exempt }) =>
          subject.test(sentence) && loss.test(sentence.replace(exempt, " ")),
      ),
    );
}

/** More closed stops than this may be most of a route, whose own stops aren't all indexed. */
const CLOSED_STOP_LIMIT = 15;

/**
 * Whether closed stops are all a severe notice may state, so the routes at them still run. Every
 * mention of a service, vehicle or line must be one we know is routine, so new wording holds.
 */
function closesOnlySomeStops(alert: PreparedAlert, stops: ReadonlySet<string>): boolean {
  const { networkLossPatterns, stopChangeWording } = ALERT_LANGUAGE_DATA;
  if (stops.size > CLOSED_STOP_LIMIT) return false;
  const words = [...statedTexts(alert), alert.noticeText ?? ""]
    .filter((text) => text !== UNEXPLAINED_LOSS.title && text !== UNEXPLAINED_LOSS.description)
    .flatMap(sentencesOf)
    .filter(Boolean);
  // With no words, only the stops it selects say what is closed: here one place, both ways.
  if (words.length === 0) return stops.size === 1 || stops.size === 2;
  return (
    words.some((sentence) => stopChangeWording.some(({ change }) => change.test(sentence))) &&
    words.every((sentence) => {
      const unknown = stopChangeWording.reduce(
        (rest, { routine }) => rest.replace(routine, " "),
        sentence,
      );
      return (
        !networkLossPatterns.some(({ loss, exempt }) => loss.test(sentence.replace(exempt, " "))) &&
        !stopChangeWording.some(
          ({ widerLoss, service }) => widerLoss.test(sentence) || service.test(unknown),
        )
      );
    })
  );
}

/** Whether a line has at most one station left open, so it can't run whatever the words say. */
function closesWholeLine(
  closed: ReadonlySet<string>,
  stationIndex: readonly SchematicStationIndexEntry[] | undefined,
): boolean {
  const open = new Map<string, number>();
  const hit = new Set<string>();
  for (const { id, schematicId, name, lines } of stationIndex ?? []) {
    const isClosed = [id, schematicId, name].some((key) => key !== undefined && closed.has(key));
    for (const line of lines) {
      if (isClosed) hit.add(line);
      else open.set(line, (open.get(line) ?? 0) + 1);
    }
  }
  return [...hit].some((line) => (open.get(line) ?? 0) < 2);
}

/** A route or line named by its number. */
const ROUTE_LABEL =
  /\b(?:routes?|lines?|lignes?|circuits?) (?:(?:\d+[a-z]?|and|et|&)(?:[\s,/&-]+|$))+/gu;

/**
 * Whether every copy only closes, moves or skips a stop. Once those words are taken out,
 * any other mention of service may be a wider loss.
 */
function statesOnlyStopChange(alert: PreparedAlert): boolean {
  if (statesNetworkLoss(alert) || statesRouteLoss(alert)) return false;
  const { badgeWording, networkLossPatterns } = ALERT_LANGUAGE_DATA;
  const sentences = statedTexts(alert).flatMap(sentencesOf);
  return (
    sentences.some((sentence) => badgeWording.some((words) => words.otherChange.test(sentence))) &&
    sentences.every((sentence) => {
      const rest = badgeWording
        .reduce((left, words) => left.replace(words.otherChange, " "), sentence)
        .replace(ROUTE_LABEL, " ");
      return !networkLossPatterns.some(({ routeSubject }) => routeSubject.test(rest));
    })
  );
}

function alertScope(
  alert: PreparedAlert,
  affectedLineIds: readonly string[] | undefined,
  isStation: StationNameTest,
): AlertScope {
  if (alert.agencyWide && !alert.partialLoss) return "network";
  // Stops qualify a trip restriction; they never broaden it to station service.
  if (alert.tripScoped) return "trip";
  if (alert.stopScoped) return "station";
  if (alert.fromStationId && alert.toStationId) return "segment";
  // A source that denies stop scope outranks stop selectors and wording.
  if (alert.stopScoped !== false) {
    // A stop closure stays local even when the feed carries no stop selector.
    if (closesOnlyIdentifiedStop(alert, isStation)) return "station";
    if ((alert.affectedStations?.length ?? 0) > 0) return "station";
    if (alert.targets?.some((target) => target.stopId !== undefined)) return "station";
  }
  return routeWideScope(alert, affectedLineIds);
}

function routeWideScope(
  alert: PreparedAlert,
  affectedLineIds: readonly string[] | undefined,
): AlertScope {
  if ((affectedLineIds?.length ?? 0) > 0) return "line";
  if ((alert.routeIds?.length ?? 0) > 0) return "route";
  return alert.partialLoss ?? "network";
}

/** Station names read from one "between A and B" clause. */
interface StationClause {
  readonly from?: string;
  readonly to?: string;
  readonly toAdjacent: boolean;
}

/** Why an equipment notice reaches past its own station, and where to. */
interface CompanionImpact {
  readonly span?: { readonly from: string; readonly to: string };
  readonly stations: readonly string[];
}

function companionImpact(
  alert: PreparedAlert,
  candidates: readonly StationTextCandidate[],
  options: StationReferenceResolutionOptions,
): CompanionImpact | undefined {
  if (alert.stopScoped !== undefined) return undefined;
  const key = (station: string) => stationReferenceKey(station, options);
  const own = new Set(
    [
      ...(alert.affectedStations ?? []),
      ...(alert.targets ?? []).flatMap((target) => target.stopId ?? []),
    ]
      .filter((station) => station.trim())
      .map(key),
  );
  if (own.size === 0) return undefined;
  const isOwn = (station: string | undefined) => station !== undefined && own.has(key(station));
  const copies = [alert, ...(alert.mergedWording ?? [])];
  const clauses = copies.flatMap((copy) =>
    stationClausesFromAlertText(copy, candidates, ALERT_LANGUAGE_DATA.stationSpanConnectors),
  );
  // A second name found further on is not the clause's own endpoint.
  const anchored = ({ from, to, toAdjacent }: StationClause) =>
    isOwn(from) || (toAdjacent && isOwn(to));
  const elsewhere = clauses
    .filter((clause) => !anchored(clause))
    .map(({ from, to }) => ({
      from,
      to,
      ends: [from, to].flatMap((end) => (end && !isOwn(end) ? end : [])),
    }))
    .filter(({ ends }) => ends.length > 0);
  if (elsewhere.length > 0) {
    const span =
      !alert.fromStationId && !alert.toStationId
        ? elsewhere.find(({ from, to, ends }) => ends.length === 2 && key(from!) !== key(to!))
        : undefined;
    return {
      span: span && { from: span.from!, to: span.to! },
      stations: [...new Set(elsewhere.flatMap(({ ends }) => ends))],
    };
  }
  if (clauses.some(anchored)) return undefined;
  const text = normalizeText(
    [
      ...copies.flatMap(({ title, description }) => [title, description ?? ""]),
      ...(alert.sourceTranslations ?? []).map((translation) => translation.text),
    ].join(" "),
  );
  return ALERT_LANGUAGE_DATA.shuttleWords.some((word) =>
    rulePhrasePattern(normalizeText(word)).test(text),
  )
    ? { stations: [] }
    : undefined;
}

/**
 * One or two cancelled departures are not a suspended route, so a trip-scoped
 * verdict stays below suspension and severe until enough trips could share a
 * route. Trips on no known route prove no lost route, however many they are,
 * unless the notice's own text states a wider loss. This is the one place the cap lives; line status only needs its station
 * and segment cap.
 */
function capTripScope(
  classification: AlertClassification,
  alert: PreparedAlert,
): AlertClassification {
  const { tripIds, routeIds, lineId } = alert;
  // Trips aren't paired with routes here, so give one route every trip the others can spare.
  const otherRoutes = Math.max((routeIds?.length ?? 0) - 1, 0);
  const mayLoseRoute = new Set(tripIds).size - otherRoutes >= ROUTE_LOSS_TRIP_COUNT;
  const isPlaced = Boolean(routeIds?.length || lineId);
  if (mayLoseRoute && (isPlaced || statesNetworkLoss(alert) || statesRouteLoss(alert)))
    return classification;
  return {
    ...classification,
    kind: classification.kind === "suspension" ? "information" : classification.kind,
    severity: classification.severity === "severe" ? "degraded" : classification.severity,
    ...(mayLoseRoute && classification.severity === "severe"
      ? { unplacedLoss: classification.kind }
      : {}),
  };
}

/** One copy's own closure text must not bound a merged notice that states a wider loss. */
function withoutTextRoutes(alert: PreparedAlert): PreparedAlert {
  const { textRouteIds, routeIds, targets } = alert;
  if (!textRouteIds?.length) return alert;
  return {
    ...alert,
    routeIds: routeIds?.filter((routeId) => !textRouteIds.includes(routeId)),
    targets: targets?.map((target) =>
      target.routeId && textRouteIds.includes(target.routeId)
        ? { ...target, routeId: undefined }
        : target,
    ),
  };
}

/** Whether a notice already has a reach of its own, the whole agency's included. */
function selectsPlace(alert: PreparedAlert): boolean {
  return Boolean(
    alert.agencyWide ||
    alert.tripScoped ||
    alert.lineId ||
    alert.routeIds?.length ||
    alert.targets?.length ||
    alert.affectedStations?.length ||
    alert.fromStationId ||
    alert.toStationId,
  );
}

/**
 * Gives a notice the stations and lines its own words limit it to. An advisory board's notice
 * arrives without any, and only a reading of every sentence shows that nothing reaches further.
 */
function withStatedPlaces(alert: PreparedAlert, options: InterpretSnapshotOptions): PreparedAlert {
  if (selectsPlace(alert) || alert.sourceCopies?.length) return alert;
  const rules = applicableRules(alert, interpretationRules(options));
  if (winningRule(alert, rules, options)?.match.plainImpact !== "partial") return alert;
  const places = partialImpactOf(alert, options.manifest, options.schematic);
  if (!places) return alert;
  const { stationIds, stretch, lineIds } = places;
  if (stretch)
    return {
      ...alert,
      stopScoped: undefined,
      fromStationId: stretch[0],
      toStationId: stretch[1],
    };
  if (stationIds.length === 0) return lineIds.length > 0 ? { ...alert, routeIds: lineIds } : alert;
  // A rider who follows only the line still travels through its stations.
  const serving = (options.schematic?.stations ?? []).flatMap(({ id, lines }) =>
    stationIds.includes(id) ? lines : [],
  );
  return {
    ...alert,
    stopScoped: undefined,
    statedImpact: true,
    affectedStations: stationIds,
    targets: stationIds.map((stopId) => ({ stopId })),
    routeIds: [...new Set([...lineIds, ...serving])],
  };
}

/** Limits a notice to the lines or stops its words lose, which its feed may not name. */
function withPartialLoss(
  alert: PreparedAlert,
  config: AlertInterpretationConfig,
  options: InterpretSnapshotOptions,
): PreparedAlert {
  if (alert.tripScoped || alert.statedClosure) return alert;
  const copies = alert.sourceTranslations ?? [];
  const wording = wordingOf(alert);
  const french = frenchPartialLoss(
    [
      ...wording.map(({ title }) => title),
      ...copies.flatMap(({ field, text }) => (field === "title" ? [text] : [])),
    ].filter((title) => !isPlaceholderTitle(title, false)),
    [
      ...wording.flatMap(({ description }) => description ?? []),
      ...copies.flatMap(({ field, text }) => (field === "description" ? [text] : [])),
    ],
  );
  const selected = [
    ...(alert.routeIds ?? []),
    ...(alert.lineId ? [alert.lineId] : []),
    ...(alert.targets ?? []).flatMap(({ routeId }) => routeId ?? []),
  ];
  const isPlaced =
    selected.length > 0 ||
    alert.affectedStations?.length ||
    alert.fromStationId ||
    alert.toStationId ||
    alert.targets?.length;
  // A feed's own selection already bounds an English notice, and a merged copy may say more.
  const english =
    french || alert.sourceCopies?.length || isPlaced
      ? undefined
      : namedRouteLoss(
          [
            ...wording.flatMap(({ title, description = "" }) => [
              isPlaceholderTitle(title, false) ? "" : title,
              description,
            ]),
            ...copies.map(({ text }) => text),
          ],
          currentTime(options),
          options.timeZone ?? options.manifest?.timezone,
        );
  const loss = french ?? english;
  if (!loss || statesNetworkLoss(alert)) return alert;
  // An agency may be named after its road, as in "Route 130".
  const own = [options.manifest?.name, options.manifest?.shortName].map((name) =>
    name?.toLowerCase(),
  );
  if (english?.lines.some((line) => own.includes(`route ${line}`))) return alert;
  const { ids: named, hasUnknown } = namedLines(loss.lines, {
    lines: options.schematic?.lines,
    routeNames: config.routeNames,
    seeded: options.seededRouteNames,
    routeIds: (options.stationIndex ?? []).flatMap(({ lines, departureRouteIds = [] }) => [
      ...lines,
      ...departureRouteIds,
    ]),
    canonical: (id) => canonicalAlertRouteId(id, { alertInterpretation: config }),
  });
  if (english) {
    if (english.isOver) alert = { ...alert, lossLeft: "", changeLeft: false };
    // Every route it has is the whole network, and one it can't match may reach anyone.
    if (hasUnknown || options.schematic?.lines?.every(({ id }) => named.includes(id))) return alert;
  }
  return {
    ...alert,
    partialLoss: loss.scope,
    // A notice for one line may only mention that another has no service.
    isPartLost:
      french !== undefined &&
      (selected.length === 0 || named.length === 0 || named.some((id) => selected.includes(id))),
    ...(!isPlaced && named.length > 0 ? { routeIds: named } : {}),
    ...(!isPlaced && (hasUnknown || loss.hasArea) ? { hasUnknownLines: true as const } : {}),
  };
}

/** The days a French notice says its lines are lost, where the feed gives neither days nor effect. */
function frenchLossDays(alert: PreparedAlert, options: InterpretSnapshotOptions) {
  const timeZone = options.timeZone ?? options.manifest?.timezone;
  const effect = effectName(alert.effect);
  if (alert.partialLoss !== "route" || !timeZone || alert.statedClosure) return undefined;
  if (alert.impactPeriods?.length || alert.raisingEffects?.length || alert.sourceCopies?.length)
    return undefined;
  if (effect && effect !== "UNKNOWN_EFFECT") return undefined;
  const { title, description, sourceTranslations = [] } = alert;
  // A copy in another language may say more.
  if (sourceTranslations.some(({ text }) => text !== title && text !== description))
    return undefined;
  const days = frenchRouteLossDays(alert, alert.startsAt || alert.updatedAt);
  const periods = [...(days ?? [])]
    .sort((a, b) => a - b)
    .map((day) => dayPeriod(alert, day, timeZone));
  // A day outside the feed's own times leaves those in charge.
  return periods.length > 0 && periods.every((period) => period !== undefined)
    ? periods
    : undefined;
}

function toAgencyAlert(
  alert: PreparedAlert,
  now: number,
  options: InterpretSnapshotOptions,
  stationCandidates: readonly StationTextCandidate[],
  /** Collects notices whose merged copies state more than the shown text does. */
  keptOpen?: Set<string>,
): AgencyAlert {
  const config = interpretationConfig(options);
  alert = withPartialLoss(withStatedPlaces(alert, options), config, options);
  // Agency interpretation at the Core seam: raw decoder route ids are
  // normalized through the manifest rule. Explicit feed values are retained
  // only when the agency has opted into line attribution below.
  const isStation = stationNameTest(stationCandidates, options);
  const widerThanStops = alert.patternStopsOnly && !closesOnlyPatternStops(alert, isStation);
  if (widerThanStops) alert = withoutTextRoutes(alert);
  const routeIds = normalizeRouteIdList(namedRouteIds(alert, config), config.routeIdNormalization);
  // Pattern stops in a wider notice reach riders there without bounding its scope.
  const scopeEvidence = (source: PreparedAlert): PreparedAlert =>
    widerThanStops ? { ...source, affectedStations: undefined, targets: undefined } : source;
  const evidence = scopeEvidence(alert);
  const inferredStationSpan =
    config.inferSpans !== false &&
    evidence.stopScoped !== false &&
    !evidence.fromStationId &&
    !evidence.toStationId &&
    (!evidence.affectedStations || evidence.affectedStations.length === 0)
      ? stationSpanFromAlertText(
          evidence,
          stationCandidates,
          ALERT_LANGUAGE_DATA.stationSpanConnectors,
        )
      : undefined;
  const endpointStations =
    !evidence.targets?.length && evidence.affectedStations && evidence.affectedStations.length === 2
      ? evidence.affectedStations
      : undefined;
  // A stated closure already has its exact day, though its wording may name others.
  const titlePeriod =
    config.titleDateTimezone && !alert.statedClosure
      ? publishedImpactPeriod(alert, config.titleDateTimezone)
      : undefined;
  const impactPeriod =
    titlePeriod ??
    (config.noServiceDateTimezone && !alert.statedClosure
      ? statedNoServiceDay(alert, config.noServiceDateTimezone)
      : undefined);
  const lostDays = impactPeriod ? undefined : frenchLossDays(alert, options);
  const impactDays = impactPeriod ? (titlePeriod?.days ?? [impactPeriod]) : lostDays;
  const normalizedAlert: PreparedAlert = {
    ...alert,
    ...(impactDays
      ? {
          startsAt: (impactPeriod ?? impactDays[0]!).startsAt,
          endsAt: (impactPeriod ?? impactDays.at(-1)!).endsAt,
          activePeriods: impactDays,
          impactPeriods: impactDays,
        }
      : {}),
    lineId: alert.lineId,
    stopScoped: alert.stopScopeDenied ? false : alert.stopScoped,
    fromStationId: alert.fromStationId ?? endpointStations?.[0] ?? inferredStationSpan?.from,
    toStationId: alert.toStationId ?? endpointStations?.[1] ?? inferredStationSpan?.to,
    routeIds,
  };
  const affectedLineIds = affectedLines(normalizedAlert, config);
  const denied = normalizedAlert.stopScoped === false;
  // Under a denial, promoted endpoints still draw on the map but only a published span bounds.
  const boundingAlert = denied
    ? { ...normalizedAlert, fromStationId: alert.fromStationId, toStationId: alert.toStationId }
    : normalizedAlert;
  const ownScope = alertScope(scopeEvidence(boundingAlert), affectedLineIds, isStation);
  const stationResolution = stationResolutionOptions(options);
  const equipmentOutages = equipmentOutagesForAlert(
    `${normalizedAlert.title} ${normalizedAlert.description ?? ""}`,
    normalizedAlert.id,
    config.equipmentKeywords ?? ALERT_LANGUAGE_DATA.equipmentKeywords,
  );
  const companion =
    ownScope === "station" && equipmentOutages
      ? companionImpact(normalizedAlert, stationCandidates, stationResolution)
      : undefined;
  const boundedScope = !companion
    ? ownScope
    : companion.span
      ? "segment"
      : routeWideScope(normalizedAlert, affectedLineIds);
  // Two listed stops make a segment too, which still leaves most riders unreached.
  const boundedByStops =
    boundedScope === "station" ||
    (boundedScope === "segment" &&
      endpointStations !== undefined &&
      !alert.fromStationId &&
      !alert.toStationId);
  const readCopyDate = copyDateReader(config.titleDateTimezone);
  // Per-trip records repeat exactly, and reading a copy is not free.
  const records = new Map((alert.sourceCopies ?? []).map((copy) => [JSON.stringify(copy), copy]));
  const prepared = [...records.values()].map((source) => {
    const copy = prepareAlertEvidence(source, config, stationCandidates, options);
    const ownDate = readCopyDate(copy);
    const ownPeriods = ownDate ? { ...ownDate, activePeriods: ownDate.days ?? [ownDate] } : copy;
    return { copy, ownDate, isCurrent: lifecycleFor(ownPeriods, now) === "active" };
  });
  // A planned or ended shown title states nothing live once a current copy dates the notice.
  const isShownStale =
    titlePeriod !== undefined &&
    lifecycleFor(normalizedAlert, now) !== "active" &&
    prepared.some(({ isCurrent }) => isCurrent);
  const networkLoss = boundedByStops && !isShownStale && statesNetworkLoss(normalizedAlert);
  const scope = networkLoss ? "network" : boundedScope;
  // Selected bays can't cap a loss that reaches past them.
  // Cards and dots only: listing it as affected would cost the line overlay and prose push reach.
  const equipmentStations =
    denied && copyStations(alert).length === 0
      ? equipmentSubjectStations(
          readableAlertTitle(normalizedAlert),
          normalizedAlert.id,
          config,
          stationCandidates,
          options,
        )
      : [];
  // Its own effect or wording still rates it severe on each day it names.
  const besideLosses = new Map<GenericAlert, string | undefined>();
  const isLaterLoss = (
    source: PreparedAlert,
    rules: readonly AlertInterpretationRule[],
  ): boolean => {
    const timeZone = options.timeZone ?? options.manifest?.timezone;
    // A stop or stretch may close for longer than the days its notice names.
    if (scope === "station" || scope === "segment") return false;
    if (source.statedClosure || !timeZone) return false;
    // A feed's own impact window outranks the days its text names.
    if (source.impactPeriods?.length || config.minimumSeverity === "severe") return false;
    if (!besideLosses.has(source))
      besideLosses.set(
        source,
        besideLaterLosses(source, timeZone, now, options.manifest?.jurisdiction?.country),
      );
    const beside = besideLosses.get(source);
    return beside !== undefined && !ratesTextSevere(source, beside, rules, options);
  };
  // Named trips leave their route running, unless the feed's own effect says it has stopped.
  const isTripLoss = (source: PreparedAlert): boolean =>
    !source.statedClosure &&
    config.minimumSeverity !== "severe" &&
    ![source.effect, ...(source.raisingEffects ?? [])].some(
      (effect) => structuredEffect(effect)?.kind === "suspension",
    ) &&
    // A copy in another language may say more.
    !source.sourceTranslations?.some(
      ({ text }) => text !== source.title && text !== source.description,
    ) &&
    losesOnlyNamedTrips(source.title, source.description);
  let isLowered = false;
  const rateToday = (
    source: PreparedAlert,
    reading: AlertClassification,
    rules: readonly AlertInterpretationRule[],
  ): AlertClassification => {
    if (reading.severity !== "severe") return reading;
    if (!isTripLoss(source) && !isLaterLoss(source, rules)) return reading;
    isLowered = true;
    return { kind: "delay", severity: "degraded" };
  };
  // Selected bays can't cap a loss that reaches past them.
  const rateWith = (rules: readonly AlertInterpretationRule[]) => {
    const classified = classifyReadings(
      networkLoss ? { ...normalizedAlert, stopScoped: false } : normalizedAlert,
      options,
      ALERT_LANGUAGE_DATA.baselineRules,
      rules,
    );
    const shownReading: AlertClassification = isShownStale
      ? { kind: "information", severity: "normal" }
      : rateToday(
          normalizedAlert,
          scope === "trip" ? capTripScope(classified, normalizedAlert) : classified,
          rules,
        );
    // Each copy is also read alone, and a worse one rates the whole notice.
    const copies = prepared.map(({ copy, ownDate, isCurrent }) => {
      // Targets alone show no open platforms, so one heading's copies share the merged list.
      const splitsSelection =
        !copy.affectedStations?.length &&
        namesStops(copy) &&
        (!statesOwnText(copy) ||
          normalizedAlertTitle(copy.title) === normalizedAlertTitle(normalizedAlert.title));
      const selected = splitsSelection
        ? {
            ...copy,
            // Raw IDs, so platforms of one station stay distinct.
            affectedStations: normalizedAlert.affectedStations && [
              ...new Set([
                ...normalizedAlert.affectedStations,
                ...(copy.targets ?? []).flatMap((target) => target.stopId ?? []),
              ]),
            ],
            lineId: normalizedAlert.lineId,
            routeIds,
          }
        : copy;
      const read = classifyReadings(
        denied || networkLoss ? { ...selected, stopScoped: false } : selected,
        options,
        ALERT_LANGUAGE_DATA.baselineRules,
        rules,
      );
      const reading = rateToday(
        copy,
        scope === "trip" || copy.tripScoped ? capTripScope(read, copy) : read,
        rules,
      );
      return { copy, reading, splitsSelection, ownDate, isCurrent };
    });
    // A planned or ended copy rates nothing, or it would silence all-clears for no live closure.
    const interpretation = copies.reduce(
      (worst, { reading, isCurrent }) =>
        isCurrent && isWorse(reading, worst) ? withReading(worst, reading) : worst,
      shownReading,
    );
    return { shownReading, copies, interpretation };
  };
  // A `raisesOnly` rule leaves a notice the other rules rate severe as they rate it, so it
  // keeps its incident identity. Otherwise it may raise the whole reading, copies included.
  const allRules = interpretationRules(options);
  const standingRules = allRules.filter((rule) => !rule.raisesOnly);
  const stated = rateWith(standingRules);
  const raisedRating =
    standingRules.length === allRules.length || stated.interpretation.severity === "severe"
      ? undefined
      : rateWith(allRules);
  // A notice that names only trips has its own additive kind of push, so no raise reaches it.
  const isRaised = raisedRating?.interpretation.severity === "severe" && scope !== "trip";
  const rated = isRaised ? raisedRating : stated;
  const ruleReadings = [rated.shownReading, ...rated.copies.map(({ reading }) => reading)];
  // A copy its rule doesn't match, or wording about everything, reaches further than the routes.
  const ruleRouteIds =
    (scope === "network" || scope === "segment") &&
    ruleReadings.every((reading) => reading.routeIds) &&
    !selectsPlace({ ...alert, routeIds }) &&
    !alert.tripIds?.length &&
    !statesNetworkLoss(normalizedAlert)
      ? ruleReadings.flatMap((reading) => reading.routeIds ?? [])
      : undefined;
  // A plain statement that everything, or a whole mode, has stopped today is severe in any
  // agency's words, on whatever the notice selects.
  const isSevere = isRaised || stated.interpretation.severity === "severe";
  // One already severe is read only where the stop of some modes could narrow it.
  const modeCount = runModes(options.manifest?.modes).length;
  const stopped =
    !isSevere || (scope === "network" && (ruleRouteIds || modeCount > 1))
      ? statedStop(normalizedAlert, scope, options, now)
      : [];
  const stopsEverything =
    !isSevere && stopped.length > 0 && !isLaterLoss(normalizedAlert, allRules);
  // One it would raise only for a later day still reads worse than normal service.
  const isRaisedLater =
    !stopsEverything &&
    raisedRating !== undefined &&
    isLowered &&
    isWorse(raisedRating.interpretation, stated.interpretation);
  const { shownReading, copies } = isRaised || isRaisedLater ? raisedRating : stated;
  const raisedFrom = isRaised || stopsEverything ? stated.interpretation.severity : undefined;
  const interpretation: AlertClassification =
    isRaised || isRaisedLater
      ? raisedRating.interpretation
      : stopsEverything
        ? { ...stated.interpretation, kind: "suspension", severity: "severe" }
        : stated.interpretation;
  // Other modes still run, so the notice reaches only the lines of the stopped ones.
  const stoppedRoutes =
    scope === "network" &&
    interpretation.severity === "severe" &&
    stopped.length > 0 &&
    stopped.length < modeCount &&
    (ruleRouteIds || !losesMoreThanModes(normalizedAlert, options, now, allRules))
      ? routesOfModes(stopped, {
          manifest: options.manifest,
          drawnLineIds: options.schematic?.lines?.map((line) => line.id) ?? [],
          stationIndex: options.stationIndex,
          knownRouteIds: options.knownRouteIds,
        })
      : undefined;
  if (ruleRouteIds && (stopped.length === 0 || stoppedRoutes)) {
    const placed = [...new Set([...ruleRouteIds, ...(stoppedRoutes?.routeIds ?? [])])];
    return toAgencyAlert({ ...alert, routeIds: placed }, now, options, stationCandidates, keptOpen);
  }
  const readings = new Map<GenericAlert, AgencyAlert>();
  const readAlone = (copy: GenericAlert) => {
    let reading = readings.get(copy);
    if (!reading) {
      const bounded = denied ? { ...copy, stopScoped: false } : copy;
      reading = toAgencyAlert(bounded, now, options, stationCandidates);
      readings.set(copy, reading);
    }
    return reading;
  };
  // Each live severe copy read whole, since the merged notice may not reach all it does.
  const severeReadings = copies
    // A split selection can rate a copy below how it reads alone.
    .filter(
      ({ reading, splitsSelection, isCurrent }) =>
        isCurrent && (reading.severity === "severe" || reading.unplacedLoss || splitsSelection),
    )
    .map(({ copy }) => readAlone(copy));
  const severeCopies = severeCopyEvidence(severeReadings);
  // A severe system-wide copy keeps its reach, whatever the other copies select.
  const isSystemwide = severeCopies?.some((copy) => copy.scope === "network") === true;
  // A milder text-free copy dates the notice only when it rates it.
  const datingCopies = copies.filter(
    ({ copy, reading }) =>
      reading.severity === "severe" ||
      isWorse(reading, shownReading) ||
      (reading.severity !== "normal" && statesOwnText(copy)),
  );
  const timedAlert = config.titleDateTimezone
    ? withCopyPeriods(normalizedAlert, datingCopies, titlePeriod !== undefined)
    : normalizedAlert;
  const lifecycle = lifecycleFor(timedAlert, now);
  const kind = lifecycle === "upcoming" ? "upcoming" : interpretation.kind;
  const severity = kind === "upcoming" ? "normal" : interpretation.severity;
  // Stop codes and label flags mark adapters that put a published label in the stop ID slot.
  const feedStopIds = new Set(
    normalizedAlert.targets?.flatMap((target) =>
      target.stopId && !target.stopCode && !target.publishedStopLabel ? [target.stopId.trim()] : [],
    ),
  );
  const resolveStation = (station: string): AgencyStationReference | undefined => {
    const reference = resolveAgencyStationReference(station, stationResolution);
    const raw = station.trim();
    if (!reference || reference.stationId || reference.stationName !== raw) return reference;
    // A bare number is never a published name, even from sources that send no stop target.
    const isPublishedName = () => {
      const key = alertStationKey(raw);
      return stationCandidates.some((candidate) => candidate.key === key);
    };
    const isStopId = /^\d+$/u.test(raw) || (feedStopIds.has(raw) && !isPublishedName());
    return isStopId ? { ...reference, unresolvedStopId: true } : reference;
  };
  const affectedStations = normalizedAlert.affectedStations?.flatMap((station) => {
    const resolved = resolveStation(station);
    return resolved ? [resolved] : [];
  });
  const sourceTargets = alert.sourceTargets
    ? mergeAlertTargets(alert.sourceTargets, normalizedAlert.targets)
    : normalizedAlert.targets;
  const targets = sourceTargets?.flatMap((target) => {
    const routeId = target.routeId
      ? normalizeRouteIdList([target.routeId], config.routeIdNormalization)?.[0]
      : undefined;
    const station = target.stopId ? resolveStation(target.stopId) : undefined;
    return routeId || station
      ? [
          {
            routeId,
            station,
            directionId: target.directionId,
            directionText: target.directionText,
            ...(target.routeFromTrip ? { routeFromTrip: target.routeFromTrip } : {}),
          },
        ]
      : [];
  });
  const resolvedTargets = targets && targets.length > 0 ? targets : undefined;
  const companionStations =
    companion?.stations.flatMap((station) => resolveStation(station) ?? []) ?? [];
  // Station targets bound dots and cards, so a station added beside them needs its own.
  const hasStationTargets = resolvedTargets?.some((target) => target.station?.stationId);
  const fromStationId = companion?.span?.from ?? normalizedAlert.fromStationId;
  const toStationId = companion?.span?.to ?? normalizedAlert.toStationId;
  // A detour's temporary stops match no station, so the route it names carries the notice instead.
  const namedStops = [
    ...(affectedStations ?? []),
    ...(resolvedTargets ?? []).flatMap((target) => target.station ?? []),
  ];
  const onlyTemporaryStops =
    (scope === "station" || scope === "segment") &&
    interpretation.serviceChange === "detour" &&
    !alert.fromStationId &&
    !alert.toStationId &&
    !companion &&
    namedStops.length > 0 &&
    options.knownStopIds !== undefined &&
    namedStops.every(
      (station) => station.unresolvedStopId && !options.knownStopIds!.has(station.stationName),
    ) &&
    ((routeIds?.length ?? 0) > 0 || (affectedLineIds?.length ?? 0) > 0);

  const interpreted: AgencyAlert = {
    id: normalizedAlert.id,
    incidentIdentity: normalizedAlert.incidentIdentity,
    kind,
    severity,
    lifecycle,
    // An unidentified stop cannot anchor a disruption on a drawn corridor.
    affectedLineIds:
      normalizedAlert.stopScoped &&
      !normalizedAlert.affectedStations?.length &&
      !normalizedAlert.targets?.some((target) => target.stopId)
        ? undefined
        : stoppedRoutes
          ? stoppedRoutes.lineIds
          : affectedLineIds,
    affectedRouteIds: stoppedRoutes?.routeIds ?? routeIds,
    ...(stoppedRoutes && { wholeModes: true as const }),
    targets:
      hasStationTargets && companionStations.length
        ? [...resolvedTargets!, ...companionStations.map((station) => ({ station }))]
        : resolvedTargets,
    affectedStations:
      !hasStationTargets && companionStations.length
        ? [...(affectedStations ?? []), ...companionStations]
        : affectedStations,
    fromStation: fromStationId ? resolveStation(fromStationId) : undefined,
    toStation: toStationId ? resolveStation(toStationId) : undefined,
    scope: isSystemwide
      ? "network"
      : onlyTemporaryStops
        ? routeWideScope(normalizedAlert, affectedLineIds)
        : stoppedRoutes
          ? stoppedRoutes.lineIds.length > 0
            ? "line"
            : "route"
          : scope,
    // Absent rather than empty, so an unmerged alert keeps the client contract.
    ...(severeCopies && { severeCopies }),
    ...(isStandingNotice(normalizedAlert, config.standingNotices)
      ? { standing: true as const }
      : {}),
    serviceChange:
      interpretation.serviceChange ?? (isRaised ? stated.interpretation.serviceChange : undefined),
    raisedFrom: severity === "severe" ? raisedFrom : undefined,
    equipmentOutages: equipmentOutages?.map((outage) => {
      const location =
        affectedStations?.length === 1
          ? riderStationName(affectedStations[0])
          : equipmentStations.length === 1
            ? equipmentStations[0]
            : undefined;
      return location ? { ...outage, location } : outage;
    }),
    title: readableAlertTitle(normalizedAlert),
    description: normalizedAlert.noticeText ?? normalizedAlert.description,
    startsAt: timedAlert.startsAt,
    endsAt: timedAlert.endsAt,
    activePeriods: timedAlert.activePeriods,
    impactPeriods: timedAlert.impactPeriods,
    updatedAt: normalizedAlert.updatedAt,
    partialSourceOnly: normalizedAlert.partialSourceOnly,
    routesFixed: normalizedAlert.routesFixed,
    mergedAlertIds: normalizedAlert.mergedAlertIds,
    ...(normalizedAlert.copyIds && { copyIds: normalizedAlert.copyIds }),
    unresolvedTrips: scope === "trip" ? normalizedAlert.unresolvedTrips : undefined,
    // A merged copy's own lines may be unknown beside another copy's known ones.
    ...((normalizedAlert.hasUnknownLines || severeCopies?.some((copy) => copy.hasUnknownLines)) && {
      hasUnknownLines: true as const,
    }),
  };
  const wording = (copy: GenericAlert) =>
    normalizedAlertText(`${copy.title}\n${copy.description ?? ""}`);
  // A restoration answers the shown text, so it must not end what only a copy states.
  if (
    interpretation !== shownReading ||
    alertPeriodsSignature(periodsForAlert(timedAlert)) !==
      alertPeriodsSignature(periodsForAlert(normalizedAlert)) ||
    copies.some(
      ({ copy, reading }) =>
        reading.severity !== "normal" &&
        statesOwnText(copy) &&
        wording(copy) !== wording(normalizedAlert),
    )
  )
    keptOpen?.add(interpreted.id);
  // Merged copies can state routes and spans that the combined stops would bound.
  const liveCopies =
    alert.sourceCopies && !reachesRoutesWhole(interpreted)
      ? copies.flatMap(({ copy, reading, isCurrent }) =>
          isCurrent && reading.severity !== "normal" ? [{ alone: readAlone(copy) }] : [],
        )
      : [];
  const naming: RouteNaming = { alertInterpretation: config };
  const ownSpan = spanOf(interpreted, options, {
    naming,
    isStated: Boolean(
      (alert.fromStationId && alert.toStationId) || inferredStationSpan || companion?.span,
    ),
  });
  // Its own station targets would otherwise leave an end unread.
  const unreadEnds =
    interpreted.scope === "segment" && interpreted.kind !== "accessibility"
      ? segmentEndScopes(interpreted, naming).filter(
          ({ station }) =>
            !alertStationRouteImpact(
              interpreted,
              station.stationId ?? ("" as SchematicStationId),
              station.stationName,
            ).matched,
        )
      : [];
  // The merged ends are one copy's at most, so each copy's own span is read whole.
  const copySpans = liveCopies.flatMap(({ alone }) =>
    alone.scope === "segment" && alone.kind !== "accessibility" ? [alone] : [],
  );
  const wholeRouteIds = [
    ...new Set([
      ...ownSpan.wholeRouteIds,
      ...unboundedCopyRoutes(liveCopies),
      ...copySpans.flatMap((alone) => alone.wholeRouteIds ?? []),
    ]),
  ];
  const statedScopes = [
    ...(unreadCopyScopes(
      interpreted,
      equipmentStations.length
        ? [
            ...(alert.untargetedCopies ?? []),
            { ...alert, affectedStations: equipmentStations, equipmentTitle: true },
          ]
        : alert.untargetedCopies,
      config,
      resolveStation,
    ) ?? []),
    ...ownSpan.scopes,
    ...unreadEnds,
  ];
  const withStated = { ...interpreted, copyStationScopes: statedScopes };
  const copyStationScopes = distinctScopes([
    ...statedScopes,
    ...copySpans.flatMap((alone) => [
      ...(alone.copyStationScopes?.filter((scope) => scope.span) ?? []),
      // An end only this copy states, such as in its title, is read nowhere else.
      ...segmentEndScopes(alone, naming).filter(
        ({ station, routeIds }) => !isReadAt(withStated, station, routeIds ?? []),
      ),
    ]),
  ]);
  // Its trips may be on the route a pushed notice named, so an all-clear still waits for it.
  const unplacedLoss =
    shownReading.unplacedLoss && scope === "trip" && !severeCopies
      ? severeCopyEvidence([
          { ...interpreted, kind: shownReading.unplacedLoss, severity: "severe" },
        ])
      : undefined;
  const pairedStations = new Set(
    interpreted.targets?.map(({ routeId, station }) => routeId && station?.stationId),
  );
  // Several stops of one line may be a suspended stretch.
  const onlyClosesStop =
    interpreted.scope === "station" &&
    interpreted.kind === "suspension" &&
    pairedStations.size === 1 &&
    !pairedStations.has(undefined) &&
    wholeRouteIds.length === 0 &&
    !copyStationScopes &&
    !severeCopies?.some((copy) => copy.scope !== "station") &&
    statesOnlyStopChange(normalizedAlert);
  const stops = alertNamedStationReferences(interpreted);
  const leavesRoutesRunning =
    interpreted.scope === "station" &&
    interpreted.severity === "severe" &&
    !interpreted.hasUnknownLines &&
    wholeRoutes({ ...interpreted, wholeRouteIds }).length === 0 &&
    !severeCopies?.some((copy) => copy.scope !== "station") &&
    closesOnlySomeStops(normalizedAlert, new Set(stops.map(({ stationName }) => stationName))) &&
    !closesWholeLine(
      new Set(
        stops.flatMap(({ stationId, stationName }) => [stationId ?? stationName, stationName]),
      ),
      options.stationIndex,
    );
  return {
    ...interpreted,
    ...(onlyClosesStop ? { onlyClosesStop } : {}),
    ...(leavesRoutesRunning ? { leavesRoutesRunning } : {}),
    ...(unplacedLoss ? { severeCopies: unplacedLoss } : {}),
    ...(copyStationScopes ? { copyStationScopes } : {}),
    ...(wholeRouteIds.length > 0 ? { wholeRouteIds } : {}),
  };
}

/** The modes a notice's words stop today on what it selects, where the agency's zone tells the day. */
function statedStop(
  alert: PreparedAlert,
  scope: AlertScope,
  options: InterpretSnapshotOptions,
  now: number,
): readonly RunMode[] {
  const { manifest } = options;
  if (scope === "trip" || !manifest?.timezone) return [];
  const isStation = scope === "station" || scope === "segment";
  const within = scope === "network" ? undefined : isStation ? "station" : "route";
  const stopped = stoppedModes(alert, manifest.timezone, manifest, now, within);
  // Some platforms of a station are less than the service there.
  const isLess =
    stopped.length > 0 &&
    (leftToday(alert, options).lossLeft === "" ||
      (isStation && partiallyClosedStations(alert.affectedStations, options.stationIndex)));
  return isLess ? [] : stopped;
}

/** Whether a notice states any loss beside the modes it stops, which narrowing to them would hide. */
function losesMoreThanModes(
  alert: PreparedAlert,
  options: InterpretSnapshotOptions,
  now: number,
  rules: readonly AlertInterpretationRule[],
): boolean {
  const alone = (text: string): PreparedAlert => ({
    ...alert,
    title: text,
    description: undefined,
    sourceTranslations: undefined,
    effect: undefined,
  });
  const rest = [alert.title, ...splitSentences(alert.description ?? "")].filter(
    (text) => text && statedStop(alone(text), "network", options, now).length === 0,
  );
  if (rest.length === 0) return false;
  return (
    rest
      .map(normalizeText)
      .some((text) =>
        ALERT_LANGUAGE_DATA.networkLossPatterns.some(({ loss, exempt }) =>
          loss.test(text.replace(exempt, " ")),
        ),
      ) ||
    classifyWhole(alone(rest.join("\n")), options, ALERT_LANGUAGE_DATA.baselineRules, rules)
      .severity === "severe"
  );
}

function spanOf(
  alert: AgencyAlert,
  { schematic, stationIndex }: InterpretSnapshotOptions,
  { naming, isStated }: { readonly naming: RouteNaming; readonly isStated: boolean },
): SegmentSpan {
  if (alert.scope !== "segment" || alert.kind === "accessibility" || !schematic)
    return { scopes: [], wholeRouteIds: [] };
  return segmentSpan(alert, {
    schematic: { ...schematic, sequences: schematic.sequences ?? {} },
    stationIndex,
    naming,
    isStated,
  });
}

/** A station scope added to a trip notice naming none would bound it to that station. */
function reachesRoutesWhole(alert: AgencyAlert): boolean {
  if (alert.scope === "trip") return alertDisplayStationReferences(alert).length === 0;
  return alert.scope === "line" || alert.scope === "route" || alert.scope === "network";
}

/** The routes of merged copies that read route-wide alone, which another's stops would bound. */
function unboundedCopyRoutes(
  copies: readonly { readonly alone: AgencyAlert }[],
): readonly string[] {
  return copies.flatMap(({ alone }) =>
    alone.scope === "line" || alone.scope === "route" ? alertTargetRoutes(alone) : [],
  );
}

function severeCopyEvidence(readings: readonly AgencyAlert[]): AgencyAlert["severeCopies"] {
  const evidence = readings
    .filter((reading) => reading.lifecycle === "active")
    .flatMap((reading) =>
      reading.severity === "severe" ? [reading] : (reading.severeCopies ?? []),
    )
    .map((reading) => ({
      kind: reading.kind,
      scope: reading.scope,
      title: reading.title,
      description: reading.description,
      affectedLineIds: reading.affectedLineIds,
      affectedRouteIds: reading.affectedRouteIds,
      targets: reading.targets,
      affectedStations: reading.affectedStations,
      fromStation: reading.fromStation,
      toStation: reading.toStation,
      copyStationScopes: reading.copyStationScopes,
      wholeRouteIds: reading.wholeRouteIds,
      unresolvedTrips: reading.unresolvedTrips,
      hasUnknownLines: reading.hasUnknownLines,
      raisedFrom: reading.raisedFrom,
      leavesRoutesRunning: reading.leavesRoutesRunning,
    }));
  const unique = new Map(evidence.map((copy) => [JSON.stringify(copy), copy]));
  return unique.size > 0 ? [...unique.values()] : undefined;
}

/** Reads a copy's title date; per-stop copies repeat one text, so each is read once. */
function copyDateReader(timeZone: string | undefined) {
  const dates = new Map<string, ReturnType<typeof publishedImpactPeriod>>();
  return (copy: GenericAlert): ReturnType<typeof publishedImpactPeriod> => {
    if (!timeZone) return undefined;
    const { title, description, sourceTranslations, startsAt, updatedAt, impactPeriods } = copy;
    const key = JSON.stringify([
      title,
      description,
      sourceTranslations,
      startsAt,
      updatedAt,
      impactPeriods,
    ]);
    if (!dates.has(key)) {
      // An unknown start can't date a publication, so the update stands in.
      const published = startsAt ? copy : { ...copy, startsAt: updatedAt };
      dates.set(key, publishedImpactPeriod(published, timeZone));
    }
    return dates.get(key);
  };
}

/** A title date times only the copy stating it, so other disruptive copies keep their dates. */
function withCopyPeriods(
  alert: PreparedAlert,
  copies: readonly {
    readonly copy: GenericAlert;
    readonly ownDate: ReturnType<typeof publishedImpactPeriod>;
  }[],
  isTitleDated: boolean,
): PreparedAlert {
  // A merged title date replaced the feed times, which an undated copy still needs.
  const added = copies.flatMap(
    ({ copy, ownDate }) => ownDate?.days ?? ownDate ?? (isTitleDated ? periodsForAlert(copy) : []),
  );
  if (added.length === 0) return alert;
  const periods = foldAlertPeriods([...periodsForAlert(alert), ...added]);
  const { startsAt, endsAt } = summarizeAlertPeriods(periods, alert.startsAt);
  return {
    ...alert,
    startsAt,
    endsAt,
    activePeriods: periods,
    impactPeriods: foldAlertPeriods([...(alert.impactPeriods ?? []), ...added]),
  };
}

/** What each merged copy said about its stations that the combined alert would not read there. */
function unreadCopyScopes(
  alert: AgencyAlert,
  copies: readonly (GenericAlert & { readonly equipmentTitle?: true })[] | undefined,
  config: AlertInterpretationConfig,
  resolveStation: (station: string) => AgencyStationReference | undefined,
): AgencyAlert["copyStationScopes"] {
  const scopes = (copies ?? []).flatMap((copy) => {
    const named = normalizeRouteIdList(namedRouteIds(copy, config), config.routeIdNormalization);
    const routeIds = [
      ...new Set([
        ...(affectedLines({ ...copy, routeIds: named }, config) ?? []),
        ...(named ?? []),
      ]),
    ];
    return copyStations(copy).flatMap((value) => {
      const station = resolveStation(value);
      if (!station) return [];
      if (isReadAt(alert, station, routeIds)) return [];
      return [
        {
          station,
          routeIds: routeIds.length > 0 ? routeIds : undefined,
          equipmentTitle: copy.equipmentTitle,
        },
      ];
    });
  });
  return distinctScopes(scopes);
}

/** Whether the alert names a station on all these routes already; none means every route. */
function isReadAt(
  alert: AgencyAlert,
  { stationId, stationName }: AgencyStationReference,
  routeIds: readonly string[],
): boolean {
  const combined = alertStationRouteImpact(
    alert,
    stationId ?? ("" as SchematicStationId),
    stationId ? undefined : stationName,
  );
  return (
    alertStationReferences(alert).some((reference) =>
      stationId ? reference.stationId === stationId : reference.stationName === stationName,
    ) &&
    combined.matched &&
    (combined.routeIds.length === 0 ||
      (routeIds.length > 0 && routeIds.every((id) => combined.routeIds.includes(id))))
  );
}

function distinctScopes(
  scopes: NonNullable<AgencyAlert["copyStationScopes"]>,
): AgencyAlert["copyStationScopes"] {
  const unique = new Map(scopes.map((scope) => [JSON.stringify(scope), scope]));
  return unique.size > 0 ? [...unique.values()] : undefined;
}

const stationOptionsCache = new WeakMap<object, StationReferenceResolutionOptions>();
function stationResolutionOptions(
  options: Pick<InterpretSnapshotOptions, "stationIndex" | "schematic">,
): StationReferenceResolutionOptions {
  let resolved = stationOptionsCache.get(options);
  if (!resolved) {
    resolved = {
      stationIndex: options.stationIndex,
      stationAliases: options.schematic?.stationAliases,
      schematicStations: options.schematic?.stations,
    };
    stationOptionsCache.set(options, resolved);
  }
  return resolved;
}

interface StationTextCandidate {
  readonly value: string;
  readonly key: string;
}

function stationTextCandidates(
  schematic: InterpretSnapshotOptions["schematic"],
): readonly StationTextCandidate[] {
  if (!schematic) return [];
  return [
    ...schematic.stations.map((station) => ({
      value: station.name,
      key: alertStationKey(station.name),
    })),
    ...Object.keys(schematic.stationAliases ?? {}).map((value) => ({
      value,
      key: alertStationKey(value),
    })),
  ].filter((candidate) => candidate.key.length > 0);
}

/**
 * Finds a bounded span in operator prose without owning any agency vocabulary.
 * Only names declared by the provider's schematic (or its aliases) are
 * eligible, so an incidental pair of words in an alert can never create a
 * station identity by itself.
 */
function stationClausesFromAlertText(
  alert: Pick<GenericAlert, "title" | "description" | "sourceTranslations">,
  candidates: readonly StationTextCandidate[],
  connectors: readonly { readonly between: string; readonly separator: string }[],
): readonly StationClause[] {
  if (candidates.length === 0) return [];

  const text = alertStationKey(
    [
      alert.title,
      alert.description ?? "",
      ...(alert.sourceTranslations ?? []).map((translation) => translation.text),
    ].join(" "),
  );

  const findCandidate = (segment: string, direction: "last" | "first"): string | undefined => {
    const paddedSegment = ` ${segment} `;
    let selected: { value: string; index: number; end: number } | undefined;
    for (const candidate of candidates) {
      const index =
        direction === "last"
          ? paddedSegment.lastIndexOf(` ${candidate.key} `)
          : paddedSegment.indexOf(` ${candidate.key} `);
      if (index === -1) continue;
      const end = index + candidate.key.length;
      // A contained name is part of the complete station name, not a second
      // endpoint. Resolve overlaps before choosing the first or last mention.
      if (selected && index >= selected.index && end <= selected.end) continue;
      if (
        !selected ||
        (index <= selected.index && end >= selected.end) ||
        (direction === "last" && index > selected.index) ||
        (direction === "first" && index < selected.index)
      ) {
        selected = { value: candidate.value, index, end };
      }
    }
    return selected?.value;
  };

  const clauses: StationClause[] = [];
  for (const { between, separator } of connectors) {
    for (const betweenMatch of text.matchAll(new RegExp(`\\b${between}\\b`, "g"))) {
      const betweenEnd = betweenMatch.index + betweenMatch[0].length;
      const separatorText = ` ${separator} `;
      const separatorIndex = text.indexOf(separatorText, betweenEnd);
      if (separatorIndex === -1) continue;
      const from = findCandidate(text.slice(betweenEnd, separatorIndex), "last");
      const rest = text.slice(separatorIndex + separatorText.length);
      const to = findCandidate(rest, "first");
      const toAdjacent =
        to !== undefined &&
        ` ${rest.replace(/^(?:the|la|le) /, "")} `.startsWith(` ${alertStationKey(to)} `);
      if (from || to) clauses.push({ from, to, toAdjacent });
    }
  }
  return clauses;
}

function stationSpanFromAlertText(
  ...args: Parameters<typeof stationClausesFromAlertText>
): { readonly from: string; readonly to: string } | undefined {
  for (const { from, to } of stationClausesFromAlertText(...args)) {
    if (from && to) return { from, to };
  }
  return undefined;
}

/**
 * Interprets one decoded feed at the Core seam. Classification, lifecycle,
 * attribution, freshness, and the shared severity ladder live together so an
 * agency module only supplies declarative line and interpretation rules.
 */
export function interpretSnapshot(
  feed: DecodedFeed,
  options: InterpretSnapshotOptions,
): AgencySnapshot {
  const isDeclared = interpretationConfig(options).datedSentencesTimezone !== undefined;
  const restated = new Set<GenericAlert>();
  const alerts = feed.alerts.map((alert) => {
    const { read, isRestated } = readableNotice(alert, options.manifest, isDeclared);
    if (isRestated) restated.add(read);
    return read;
  });
  // Copies that read alike fold into the first, which keeps the operator's English.
  const read =
    restated.size > 0
      ? { ...feed, alerts: [...alerts.filter((alert) => !restated.has(alert)), ...restated] }
      : { ...feed, alerts };
  const snapshot = interpretReading(read, options);
  const restored = riderWordingRestorer(alerts, restated, readableAlertTitle);
  if (!restored) return snapshot;
  const shown = withoutRepeatedDays(snapshot.alerts, new Set([...restated].map(({ id }) => id)));
  return { ...snapshot, alerts: shown.map(restored) };
}

/** Drops a Spanish notice's dated part when the operator's English notice has that day too. */
function withoutRepeatedDays(
  alerts: readonly AgencyAlert[],
  restatedIds: ReadonlySet<string>,
): readonly AgencyAlert[] {
  const partOf = ({ id, severity, scope, lifecycle }: AgencyAlert) => {
    if (scope !== "network" || !isPartId(id)) return undefined;
    const mark = id.lastIndexOf("#");
    return { notice: id.slice(0, mark), day: [id.slice(mark), severity, lifecycle].join() };
  };
  if (restatedIds.size === 0) return alerts;
  const isRestated = (notice: string) => restatedIds.has(notice);
  const parts = alerts.flatMap((alert) => partOf(alert) ?? []);
  const days = new Set(parts.flatMap(({ notice, day }) => (isRestated(notice) ? [] : [day])));
  return alerts.filter((alert) => {
    const part = partOf(alert);
    return !part || !isRestated(part.notice) || !days.has(part.day);
  });
}

function interpretReading(feed: DecodedFeed, options: InterpretSnapshotOptions): AgencySnapshot {
  const now = currentTime(options);
  const outages = feed.alerts
    .filter(isListedOutage)
    .map((alert) => listedOutageAlert(alert, now, stationResolutionOptions(options)));
  const config = interpretationConfig(options);
  const stationCandidates =
    outages.length === feed.alerts.length ? [] : stationTextCandidates(options.schematic);
  const notices = withOpeningRoutes(
    outages.length ? feed.alerts.filter((alert) => !isListedOutage(alert)) : feed.alerts,
    config,
    options,
    stationCandidates,
  );
  const datedAlerts = notices.flatMap((alert) =>
    config.datedSentencesTimezone
      ? datedNotices(alert, config.datedSentencesTimezone, options.manifest, now)
      : withClosedDays(alert, now, config, options, stationCandidates),
  );
  const sourceAlerts = deduplicateDecodedAlerts(
    config.titleDateTimezone
      ? datedAlerts.flatMap((alert) =>
          splitPublishedCancellations(alert, config.titleDateTimezone!),
        )
      : datedAlerts,
    options.stationIndex,
    options.schematic,
    config.stripLinePrefixFromTitle ?? false,
  );
  const prepared = sourceAlerts.map((alert) =>
    prepareAlertEvidence(alert, config, stationCandidates, options),
  );
  const unchanged =
    !config.reconcileUntimedNotices &&
    prepared.every((alert, index) => alert === sourceAlerts[index]);
  const finalAlerts = unchanged
    ? prepared
    : deduplicateDecodedAlerts(
        config.reconcileUntimedNotices
          ? reconcileUntimedNotices(prepared, stationResolutionOptions(options))
          : prepared,
        options.stationIndex,
        options.schematic,
        config.stripLinePrefixFromTitle ?? false,
      );
  const keptOpen = new Set<string>();
  const closureTimeZone = options.timeZone ?? options.manifest?.timezone;
  const closures = closureTimeZone
    ? manifestClosures(config.statedClosures, closureTimeZone, now)
    : [];
  const withClosures = closures.reduce(
    (alerts, closure) =>
      withManifestClosure(alerts, closure, closureTimeZone!, options, stationCandidates),
    finalAlerts,
  );
  for (const { alert } of closures) keptOpen.add(alert.id);
  const interpretedAlerts = withSharedClosedDays(
    withUniqueIds(withClosures).map((source) => {
      const alert = withClosedDay(
        source,
        toAgencyAlert(source, now, options, stationCandidates, keptOpen),
        closureTimeZone,
        options,
      );
      const closedDay =
        closureTimeZone && !isRecordedClosure(alert)
          ? noticeClosedDay(source, alert, closureTimeZone, now)
          : undefined;
      return closedDay ? { ...alert, closedDay } : alert;
    }),
    closureTimeZone,
    options,
  );
  const alerts = withListedOutages(
    interpretationConfig(options).reconcilePublishedRestorations
      ? reconcilePublishedRestorations(interpretedAlerts, now, keptOpen)
      : interpretedAlerts,
    outages,
    now,
    stationResolutionOptions(options),
  );
  const locale = resolveContentLocale(options.locale, options.manifest?.locale);
  const closureTitles = new Map(closures.map(({ alert, titleIn }) => [alert.id, titleIn(locale)]));
  return {
    agencyId: options.agencyId,
    sourceUpdatedAt: feed.header.timestamp,
    generatedAt: now,
    freshness: freshnessFromReceipt(feed.header.timestamp, options.feedIsStale),
    // Only once every rule has read the English title, so no language changes a reading.
    alerts: alerts.map((alert) => {
      const title = closureTitles.get(alert.id);
      return title ? { ...alert, title } : alert;
    }),
  };
}

/**
 * Reads a notice's closed days in the agency's own zone when its manifest doesn't say how. A
 * notice that already reads as a closure on its days alone keeps its own times and identity.
 */
function withClosedDays(
  alert: GenericAlert,
  now: number,
  config: AlertInterpretationConfig,
  options: InterpretSnapshotOptions,
  stationCandidates: readonly StationTextCandidate[],
): readonly PreparedAlert[] {
  const timeZone = options.manifest?.timezone;
  if (!timeZone) return [alert];
  const [notice, ...parts] = defaultDatedNotices(alert, timeZone, options.manifest, now);
  const isRead = notice!.lossLeft !== undefined;
  if (parts.length === 0 && !isRead) return [alert];
  const isWithinDays = periodsForAlert(alert).every(
    ({ startsAt, endsAt }) =>
      startsAt !== undefined &&
      endsAt !== undefined &&
      parts.some((part) => startsAt >= part.startsAt && endsAt <= part.endsAt!),
  );
  if (isRead && !isWithinDays) return [notice!, ...parts];
  // The notice stays as it is, so a part adds only a day it doesn't already close.
  const prepared = prepareAlertEvidence(alert, config, stationCandidates, options);
  const midday = ({ startsAt, endsAt }: GenericAlert) => (startsAt + endsAt!) / 2;
  const unread = parts.filter((part) => {
    const onDay = toAgencyAlert(prepared, midday(part), options, stationCandidates);
    return !(
      onDay.lifecycle === "active" &&
      onDay.severity === "severe" &&
      (onDay.scope === "network" || !part.agencyWide)
    );
  });
  return [alert, ...unread];
}

/**
 * Adds a closure the manifest records, unless an alert already reports it. That one keeps its own
 * words and takes the closure's identity, so a page that loads only sometimes pushes once.
 */
function withManifestClosure(
  alerts: readonly GenericAlert[],
  closure: ManifestClosure,
  timeZone: string,
  options: InterpretSnapshotOptions,
  stationCandidates: readonly StationTextCandidate[],
): readonly GenericAlert[] {
  // No report of the whole agency stands in for a closure of some routes.
  if (closure.alert.routeIds) return [...alerts, closure.alert];
  // Only an alert riders see as a severe closure of the whole network may stand in for it.
  const reports = (alert: GenericAlert) => {
    if (!statesClosure(alert, closure, timeZone, options.manifest)) return false;
    const onDay = toAgencyAlert(alert, closure.alert.endsAt - 1, options, stationCandidates);
    return onDay.lifecycle === "active" && onDay.severity === "severe" && onDay.scope === "network";
  };
  let isReported = false;
  const { incidentIdentity } = closure.alert;
  const marked = alerts.map((alert) => {
    if (!reports(alert)) return alert;
    isReported = true;
    // One spanning several closed days is known by the first still to end.
    return isRecordedClosure(alert) ? alert : { ...alert, incidentIdentity, statedClosure: true };
  });
  return isReported ? marked : [...alerts, closure.alert];
}

/** Names a closure read from the operator's words by its day, as a recorded one is. */
function withClosedDay(
  source: PreparedAlert,
  alert: AgencyAlert,
  timeZone: string | undefined,
  options: InterpretSnapshotOptions,
): AgencyAlert {
  if (!options.closedDays || !timeZone || isRecordedClosure(alert)) return alert;
  if (alert.scope !== "network") return alert;
  if (alert.lifecycle !== "upcoming" && alert.severity !== "severe") return alert;
  const { outdatedIds } = options.closedDays;
  if (
    alert.partialSourceOnly &&
    [alert.id, ...(alert.copyIds ?? [])].some((id) => outdatedIds.has(id))
  )
    return alert;
  const isUndeclared = !interpretationConfig(options).datedSentencesTimezone;
  // A manifest setting may have dated the notice since it was decoded.
  const { startsAt, endsAt, activePeriods } = alert;
  const dated = { ...source, startsAt, endsAt, activePeriods };
  const date = statedClosedDate(dated, timeZone, options.manifest, isUndeclared);
  return date
    ? { ...alert, incidentIdentity: recordedClosureIdentity(date), raisedFrom: undefined }
    : alert;
}

/** A complete source's suspension for a day another source closes is the same incident. */
function withSharedClosedDays(
  alerts: readonly AgencyAlert[],
  timeZone: string | undefined,
  options: InterpretSnapshotOptions,
): readonly AgencyAlert[] {
  if (!options.closedDays || !timeZone) return alerts;
  const dates = new Set(
    alerts.filter(isRecordedClosure).map((alert) => alert.incidentIdentity!.value),
  );
  if (dates.size === 0) return alerts;
  return alerts.map((alert) => {
    if (isRecordedClosure(alert) || alert.partialSourceOnly) return alert;
    if (alert.kind !== "suspension" || !isSevereNetworkDisruption(alert)) return alert;
    const date = onlyDate(alert, timeZone);
    return date && dates.has(date)
      ? { ...alert, incidentIdentity: recordedClosureIdentity(date), raisedFrom: undefined }
      : alert;
  });
}

/**
 * Gives each later copy that still shares an id its own id, so the snapshot stays valid
 * and every copy is listed. The first keeps its id, as it would if it stood alone. Each
 * new id comes from the copy's own content, so it holds across reads while the copies do.
 */
function withUniqueIds(alerts: readonly GenericAlert[]): readonly GenericAlert[] {
  const seen = new Set<string>();
  let renamed: GenericAlert[] | undefined;
  alerts.forEach((alert, index) => {
    if (!seen.has(alert.id)) {
      seen.add(alert.id);
      return;
    }
    renamed ??= [...alerts];
    const id = unusedCopyId(alert, seen);
    seen.add(id);
    renamed[index] = { ...alert, id };
  });
  return renamed ?? alerts;
}

/** Widens what the id is built from until it no longer matches an id in use. */
function unusedCopyId(alert: GenericAlert, used: ReadonlySet<string>): string {
  const base = {
    activePeriods: periodsForAlert(alert),
    title: normalizedAlertTitle(alert.title),
    routeIds: [...(alert.routeIds ?? [])].sort(),
    incident: alert.incidentIdentity?.value,
  };
  const scope = {
    ...base,
    targets: (alert.targets ?? []).map((target) => JSON.stringify(target)).sort(),
    affectedStations: [...(alert.affectedStations ?? [])].sort(),
    fromStationId: alert.fromStationId,
    toStationId: alert.toStationId,
    tripIds: [...(alert.tripIds ?? [])].sort(),
    effect: alert.effect,
    stopScoped: alert.stopScoped,
  };
  const idFor = (content: unknown) => stableAlertFallbackId("alert-window", alert.id, content);
  for (const content of [scope, { ...scope, description: alert.description?.trim() }]) {
    const id = idFor(content);
    if (!used.has(id)) return id;
  }
  for (let place = 2; ; place++) {
    const id = idFor({ ...scope, description: alert.description?.trim(), place });
    if (!used.has(id)) return id;
  }
}

const SENTENCE_END = /(?<=[.!?])\s/u;
/**
 * The end of a sentence, not of "no. 5", an initial or a street's "Ave. between". Only for a notice
 * whose publisher repeats it per route with no title of its own; others keep the plain split.
 */
const UNTITLED_SENTENCE_END =
  /(?<=[.!?])(?<!\b[Nn]os?\.(?=\s\d))(?<!\b\p{Lu}\.)(?<!\b(?:Ave|Blvd|Dr|Hwy|Rd|St|Twp)\.(?=\s(?:\p{Ll}|\p{Lu}\b)))\s/u;

function readableAlertTitle(
  alert: Pick<GenericAlert, "title" | "description" | "repeatsPerRoute">,
): string {
  const end = alert.repeatsPerRoute ? UNTITLED_SENTENCE_END : SENTENCE_END;
  const headline = isPlaceholderTitle(alert.title, false)
    ? alert.description?.split("\n")[0]?.split(end)[0]?.trim()
    : undefined;
  return headline
    ? headline.length > 200
      ? `${headline.slice(0, 197)}...`
      : headline
    : alert.title;
}

/** Stations an equipment title names as its subject. */
function equipmentSubjectStations(
  title: string,
  alertId: string,
  config: AlertInterpretationConfig,
  candidates: readonly StationTextCandidate[],
  options: InterpretSnapshotOptions,
): string[] {
  const keywords = config.equipmentKeywords ?? ALERT_LANGUAGE_DATA.equipmentKeywords;
  if (!equipmentOutagesForAlert(title, alertId, keywords)) return [];
  const key = ` ${alertStationKey(title)} `;
  const matched = candidates.filter((candidate) => key.includes(` ${candidate.key} `));
  return [
    ...new Set(
      matched
        .filter(
          (candidate) =>
            !matched.some(
              (other) =>
                other.key !== candidate.key && ` ${other.key} `.includes(` ${candidate.key} `),
            ),
        )
        .map((candidate) => {
          const resolved = resolveAgencyStationReference(
            candidate.value,
            stationResolutionOptions(options),
          );
          return resolved?.stationName ?? candidate.value;
        }),
    ),
  ];
}

/** Recover only provider-declared identities or named equipment subjects before deduplication. */
function prepareAlertEvidence(
  alert: GenericAlert,
  config: AlertInterpretationConfig,
  candidates: readonly StationTextCandidate[],
  options: InterpretSnapshotOptions,
): PreparedAlert {
  const sentinel = config.openEndedEndTimestamp;
  if (
    sentinel !== undefined &&
    (alert.endsAt === sentinel ||
      alert.activePeriods?.some((period) => period.endsAt === sentinel) ||
      alert.impactPeriods?.some((period) => period.endsAt === sentinel))
  ) {
    const normalize = (period: { readonly startsAt?: number; readonly endsAt?: number }) => ({
      ...period,
      endsAt: period.endsAt === sentinel ? undefined : period.endsAt,
    });
    alert = {
      ...alert,
      endsAt: alert.endsAt === sentinel ? undefined : alert.endsAt,
      activePeriods: alert.activePeriods?.map(normalize),
      impactPeriods: alert.impactPeriods?.map(normalize),
    };
  }
  const title = readableAlertTitle(alert);
  let routeIds = normalizeRouteIdList(namedRouteIds(alert, config), config.routeIdNormalization);
  const explicitStops =
    alert.stopScoped !== undefined ||
    alert.affectedStations?.length ||
    alert.targets?.some((target) => target.stopId) ||
    alert.fromStationId ||
    alert.toStationId;
  let inferredStops: string[] = [];
  let patternStopsOnly = false;
  let namedByEquipmentTitle = false;
  if (!explicitStops && config.stopIdPattern) {
    inferredStops = [
      ...[title, alert.description ?? ""].join("\n").matchAll(stopIdPattern(config.stopIdPattern)),
    ]
      .map((match) => match[1])
      .filter((value): value is string => Boolean(value));
    inferredStops = [...new Set(inferredStops)];
    patternStopsOnly =
      inferredStops.length > 0 &&
      equipmentSubjectStations(title, alert.id, config, candidates, options).length === 0;
  }
  if (!explicitStops && inferredStops.length === 0) {
    inferredStops = equipmentSubjectStations(title, alert.id, config, candidates, options);
    namedByEquipmentTitle = inferredStops.length > 0;
  }
  // A closed stop may be missing from the static feed, so its routes carry the notice.
  const textRouteIds =
    patternStopsOnly && !routeIds?.length && !alert.lineId && !alert.tripScoped
      ? normalizeRouteIdList(
          labelledClosureOf(alert, inferredStops)?.routes,
          config.routeIdNormalization,
        )
      : undefined;
  if (textRouteIds?.length) routeIds = textRouteIds;
  const targets = inferredStops.length
    ? inferredStops.flatMap((stopId) =>
        routeIds?.length ? routeIds.map((routeId) => ({ routeId, stopId })) : [{ stopId }],
      )
    : alert.targets;
  const addsImpact =
    config.preserveFeedPeriods &&
    alert.startsAt > 0 &&
    alert.endsAt !== undefined &&
    !alert.impactPeriods?.length;
  if (
    !inferredStops.length &&
    !addsImpact &&
    (routeIds === alert.routeIds ||
      (routeIds?.length === alert.routeIds?.length &&
        routeIds?.every((id, index) => id === alert.routeIds?.[index])))
  )
    return alert;
  return {
    ...alert,
    routeIds,
    targets,
    ...(namedByEquipmentTitle && alert.targets?.length ? { sourceTargets: alert.targets } : {}),
    affectedStations: inferredStops.length ? inferredStops : alert.affectedStations,
    ...(patternStopsOnly ? { patternStopsOnly } : {}),
    ...(textRouteIds?.length ? { textRouteIds } : {}),
    ...(config.preserveFeedPeriods &&
    alert.startsAt > 0 &&
    alert.endsAt !== undefined &&
    !alert.impactPeriods?.length
      ? { impactPeriods: periodsForAlert(alert) }
      : {}),
  };
}

/** A shared headline, complete station scope and opening paragraph establish a unique web copy. */
function reconcileUntimedNotices(
  alerts: readonly GenericAlert[],
  options: StationReferenceResolutionOptions,
): GenericAlert[] {
  const replacements = new Map<string, PreparedAlert>();
  const consumed = new Set<GenericAlert>();
  const body = (alert: GenericAlert) =>
    normalizedAlertText(
      (alert.description ?? "").replace(readableAlertTitle(alert), "").trim().split("\n")[0],
    );
  const stations = (alert: GenericAlert) =>
    [...new Set((alert.affectedStations ?? []).map((name) => stationReferenceKey(name, options)))]
      .sort()
      .join("|");
  const targetScope = (alert: GenericAlert) => {
    const targets =
      alert.targets ??
      (alert.affectedStations ?? []).map((stopId) => ({
        stopId,
        routeId: undefined,
        directionId: undefined,
        directionText: undefined,
      }));
    if (targets.some((target) => !target.stopId)) return undefined;
    return targets
      .flatMap((target) =>
        (target.routeId ? [target.routeId] : alert.routeIds?.length ? alert.routeIds : [""]).map(
          (routeId) =>
            `${routeId}:${stationReferenceKey(target.stopId!, options)}:${target.directionId ?? target.directionText ?? ""}`,
        ),
      )
      .sort()
      .join("|");
  };
  for (const notice of alerts) {
    if (
      notice.tripScoped ||
      notice.tripIds?.length ||
      notice.startsAt !== 0 ||
      notice.endsAt !== undefined ||
      !stations(notice) ||
      !targetScope(notice) ||
      !body(notice)
    )
      continue;
    const matches = alerts.filter(
      (candidate) =>
        !candidate.tripScoped &&
        !candidate.tripIds?.length &&
        candidate.startsAt > 0 &&
        candidate.endsAt !== undefined &&
        normalizedAlertTitle(readableAlertTitle(candidate)) ===
          normalizedAlertTitle(readableAlertTitle(notice)) &&
        stations(candidate) === stations(notice) &&
        targetScope(candidate) === targetScope(notice) &&
        [...(candidate.routeIds ?? [])].sort().join("|") ===
          [...(notice.routeIds ?? [])].sort().join("|") &&
        body(candidate) === body(notice),
    );
    if (matches.length !== 1) continue;
    const precise = matches[0]!;
    replacements.set(precise.id, {
      ...precise,
      stopScoped: precise.stopScoped ?? notice.stopScoped,
      stopScopeDenied: mergedStopScopeDenial(precise, notice),
      patternStopsOnly: mergedPatternStopsOnly(precise, notice),
      mergedWording: mergedWording(precise, notice),
      sourceTargets: mergedSourceTargets(precise, notice),
      untargetedCopies: mergedUntargetedCopies(precise, notice, options),
      sourceCopies: mergedSourceCopies(precise, notice),
      partialSourceOnly: mergedPartialSourceOnly(precise, notice),
      routesFixed: precise.routesFixed && notice.routesFixed,
      mergedAlertIds: mergedAlertIds(precise, notice),
      copyIds: mergedCopyIds(precise, notice),
      title: notice.title,
      description: notice.description,
      sourceTranslations: [
        ...(precise.sourceTranslations ?? []),
        ...(notice.sourceTranslations ?? []),
      ],
    });
    consumed.add(notice);
  }
  return alerts
    .filter((alert) => !consumed.has(alert))
    .map((alert) => replacements.get(alert.id) ?? alert);
}

/**
 * Removes duplicate records emitted by parallel operator feeds. IDs are the
 * primary identity; semantic content and compatible spatial references also
 * catch the same advisory when feed adapters assign different IDs.
 */
function stationReferenceQuality(
  station: string | undefined,
  options: StationReferenceResolutionOptions,
): number {
  const trimmed = station?.trim();
  if (!trimmed) return 0;
  const resolved = resolveAgencyStationReference(trimmed, options);
  if (!resolved) return 0;
  if (resolved.stationId) {
    if (alertStationKey(resolved.stationName) === alertStationKey(trimmed)) return 4;
    return 3;
  }
  if (resolved.stationName !== trimmed) return 3;
  if (/\s/.test(trimmed)) return 2;
  return /[a-z]/i.test(trimmed) ? 1 : 0;
}

function preferredStationReference(
  first: string | undefined,
  second: string | undefined,
  options: StationReferenceResolutionOptions,
): string | undefined {
  return stationReferenceQuality(second, options) > stationReferenceQuality(first, options)
    ? second
    : first;
}

function stationReferenceKey(station: string, options: StationReferenceResolutionOptions): string {
  const resolved = resolveAgencyStationReference(station, options);
  return resolved?.stationId
    ? `id:${resolved.stationId}`
    : `name:${alertStationKey(resolved?.stationName ?? station)}`;
}

function mergedStationList(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined,
  options: StationReferenceResolutionOptions,
): readonly string[] | undefined {
  const candidates = [...(first ?? []), ...(second ?? [])];
  if (candidates.length === 0) return undefined;
  const unique = new Map<string, { value: string; quality: number }>();
  for (const candidate of candidates) {
    const key = stationReferenceKey(candidate, options);
    const quality = stationReferenceQuality(candidate, options);
    const previous = unique.get(key);
    if (!previous || quality > previous.quality) unique.set(key, { value: candidate, quality });
  }
  return [...unique.values()].map(({ value }) => value);
}

/** A denial of stop scope from any copy wins. */
function mergedStopScopeDenial(first: PreparedAlert, second: PreparedAlert): true | undefined {
  const copies = [first, second];
  // An agency-wide copy naming no stop is wider than any stop another copy selects.
  const widerThanStops =
    copies.some((copy) => copy.agencyWide && !namesStops(copy)) && copies.some(namesStops);
  return widerThanStops || copies.some((copy) => copy.stopScopeDenied || copy.stopScoped === false)
    ? true
    : undefined;
}

const namesStops = (alert: GenericAlert): boolean =>
  Boolean(alert.affectedStations?.length) ||
  (alert.targets ?? []).some((target) => target.stopId !== undefined);

/** Pattern stops stay unproven only while no copy names stops on its own. */
function mergedPatternStopsOnly(first: PreparedAlert, second: PreparedAlert): true | undefined {
  const copies = [first, second];
  return copies.some((copy) => copy.patternStopsOnly) &&
    copies.every((copy) => copy.patternStopsOnly || !namesStops(copy))
    ? true
    : undefined;
}

function mergedTextRouteIds(
  first: PreparedAlert,
  second: PreparedAlert,
): readonly string[] | undefined {
  const routeIds = [...(first.textRouteIds ?? []), ...(second.textRouteIds ?? [])];
  return routeIds.length > 0 ? routeIds : undefined;
}

/** One complete-source copy is enough for the merged notice to push. */
function mergedPartialSourceOnly(first: PreparedAlert, second: PreparedAlert): true | undefined {
  return first.partialSourceOnly && second.partialSourceOnly ? true : undefined;
}

function mergedSourceTargets(first: PreparedAlert, second: PreparedAlert): GenericAlert["targets"] {
  return mergeAlertTargets(first.sourceTargets, second.sourceTargets);
}

/** A merge keeps one ID, and recovery must still see the others as published. */
function mergedAlertIds(kept: GenericAlert, merged: GenericAlert): readonly string[] | undefined {
  const ids = new Set([
    ...(kept.mergedAlertIds ?? []),
    merged.id,
    ...(merged.mergedAlertIds ?? []),
  ]);
  ids.delete(kept.id);
  return ids.size > 0 ? [...ids] : undefined;
}

function mergedCopyIds(first: GenericAlert, second: GenericAlert): readonly string[] | undefined {
  if (!first.copyIds && !second.copyIds) return undefined;
  return [...new Set([...(first.copyIds ?? []), ...(second.copyIds ?? [])])];
}

/** Every station one source record names: listed, targeted or ending its span. */
function copyStations(alert: GenericAlert): readonly string[] {
  return [
    ...(alert.affectedStations ?? []),
    ...(alert.targets ?? []).map((target) => target.stopId),
    alert.fromStationId,
    alert.toStationId,
  ].filter((station): station is string => Boolean(station?.trim()));
}

/** Without a station target a copy covers each station it names, on its own routes or all. */
function untargetedCopiesOf(
  alert: PreparedAlert,
  options: StationReferenceResolutionOptions,
): readonly GenericAlert[] {
  if (alert.untargetedCopies) return alert.untargetedCopies;
  const bindsStation = alert.targets?.some(
    (target) => resolveAgencyStationReference(target.stopId, options)?.stationId,
  );
  return !bindsStation && copyStations(alert).length > 0 ? [alert] : [];
}

function mergedUntargetedCopies(
  first: PreparedAlert,
  second: PreparedAlert,
  options: StationReferenceResolutionOptions,
): readonly GenericAlert[] | undefined {
  const copies = [...untargetedCopiesOf(first, options), ...untargetedCopiesOf(second, options)];
  return copies.length > 0 ? copies : undefined;
}

/** A text-free machine copy states no impact of its own. */
function statesOwnText({ title, description }: AlertWording): boolean {
  return Boolean(description) || !isPlaceholderTitle(title, false);
}

function mergedWording(first: PreparedAlert, second: PreparedAlert): readonly AlertWording[] {
  const wording = new Map(
    [...wordingOf(first), ...wordingOf(second)]
      .filter(statesOwnText)
      .map((entry) => [JSON.stringify([entry.title, entry.description ?? ""]), entry]),
  );
  return [...wording.values()];
}

function mergedSourceCopies(first: PreparedAlert, second: PreparedAlert): readonly GenericAlert[] {
  return [...(first.sourceCopies ?? [first]), ...(second.sourceCopies ?? [second])];
}

function mergeDecodedAlerts(
  first: PreparedAlert,
  second: PreparedAlert,
  options: StationReferenceResolutionOptions,
  stripLinePrefixFromTitle: boolean,
): PreparedAlert {
  const mergedPeriods = mergeAlertPeriods(first, second);
  const periodSummary = summarizeAlertPeriods(
    mergedPeriods,
    // A copy with no start leaves it unknown (0); NaN would fail the whole read.
    Math.min(first.startsAt ?? 0, second.startsAt ?? 0),
  );
  const activePeriods =
    first.activePeriods !== undefined ||
    second.activePeriods !== undefined ||
    mergedPeriods.length > 1
      ? mergedPeriods
      : undefined;
  const impactPeriods = foldAlertPeriods([
    ...(first.impactPeriods ?? []),
    ...(second.impactPeriods ?? []),
  ]);
  const routeIds = [...new Set([...(first.routeIds ?? []), ...(second.routeIds ?? [])])];
  const sourceFields = { ...first.sourceFields, ...second.sourceFields };
  const sourceTranslations = [
    ...(first.sourceTranslations ?? []),
    ...(second.sourceTranslations ?? []),
  ].filter(
    (translation, index, all) =>
      all.findIndex(
        (candidate) =>
          candidate.field === translation.field &&
          candidate.text === translation.text &&
          candidate.language === translation.language,
      ) === index,
  );
  return {
    ...first,
    incidentIdentity: first.incidentIdentity ?? second.incidentIdentity,
    title: isPlaceholderTitle(first.title, stripLinePrefixFromTitle) ? second.title : first.title,
    description: first.description ?? second.description,
    lineId: first.lineId ?? second.lineId,
    targets: mergeAlertTargets(first.targets, second.targets),
    sourceTargets: mergedSourceTargets(first, second),
    untargetedCopies: mergedUntargetedCopies(first, second, options),
    sourceCopies: mergedSourceCopies(first, second),
    tripIds: mergedTripIds(first.tripIds, second.tripIds),
    tripScoped: first.tripScoped === true && second.tripScoped === true ? true : undefined,
    // A trip one copy cannot place stays unplaced, whatever another copy resolved.
    unresolvedTrips: first.unresolvedTrips || second.unresolvedTrips,
    agencyWide: first.agencyWide || second.agencyWide,
    stopScoped: first.stopScoped ?? second.stopScoped,
    stopScopeDenied: mergedStopScopeDenial(first, second),
    mergedWording: mergedWording(first, second),
    patternStopsOnly: mergedPatternStopsOnly(first, second),
    textRouteIds: mergedTextRouteIds(first, second),
    fromStationId: preferredStationReference(first.fromStationId, second.fromStationId, options),
    toStationId: preferredStationReference(first.toStationId, second.toStationId, options),
    routeIds: routeIds.length > 0 ? routeIds : undefined,
    affectedStations: mergedStationList(first.affectedStations, second.affectedStations, options),
    equipmentOutages: first.equipmentOutages ?? second.equipmentOutages,
    category: first.category ?? second.category,
    sourceFields: Object.keys(sourceFields).length > 0 ? sourceFields : undefined,
    sourceTranslations: sourceTranslations.length > 0 ? sourceTranslations : undefined,
    effect: preferredEffect(first.effect, second.effect),
    raisingEffects: mergedRaisingEffects(first, second),
    cause: first.cause ?? second.cause,
    startsAt: periodSummary.startsAt,
    endsAt: periodSummary.endsAt,
    activePeriods,
    impactPeriods: impactPeriods.length > 0 ? impactPeriods : undefined,
    updatedAt: Math.max(first.updatedAt, second.updatedAt),
    partialSourceOnly: mergedPartialSourceOnly(first, second),
    routesFixed: first.routesFixed && second.routesFixed,
    mergedAlertIds: mergedAlertIds(first, second),
    copyIds: mergedCopyIds(first, second),
    repeatsPerRoute: first.repeatsPerRoute ?? second.repeatsPerRoute,
    lossLeft: first.lossLeft === second.lossLeft ? first.lossLeft : undefined,
    changeLeft: first.changeLeft || second.changeLeft,
    isOver: first.isOver && second.isOver,
  };
}

function mergedTripIds(
  first: GenericAlert["tripIds"],
  second: GenericAlert["tripIds"],
): GenericAlert["tripIds"] {
  const tripIds = [...new Set([...(first ?? []), ...(second ?? [])])];
  return tripIds.length > 0 ? tripIds : undefined;
}

function mergedRaisingEffects(
  first: GenericAlert,
  second: GenericAlert,
): GenericAlert["raisingEffects"] {
  const effects = new Set([...(first.raisingEffects ?? []), ...(second.raisingEffects ?? [])]);
  // Sorted, so equally severe readings resolve alike in any feed order.
  return effects.size > 0 ? [...effects].sort() : undefined;
}

/** `OTHER_EFFECT` and `UNKNOWN_EFFECT` state nothing the operator committed to. */
function isGenericEffect(effect: GenericAlert["effect"]): boolean {
  const name = effectName(effect);
  return name === undefined || name === "OTHER_EFFECT" || name === "UNKNOWN_EFFECT";
}

/** Keeps a specific effect over a generic one when two copies of an alert merge. */
function preferredEffect(
  first: GenericAlert["effect"],
  second: GenericAlert["effect"],
): GenericAlert["effect"] {
  return isGenericEffect(first) && !isGenericEffect(second) ? second : (first ?? second);
}

function mergeAlertTargets(
  first: GenericAlert["targets"],
  second: GenericAlert["targets"],
): GenericAlert["targets"] {
  const targets = [...(first ?? []), ...(second ?? [])];
  if (targets.length === 0) return undefined;
  const unique = new Map<string, (typeof targets)[number]>();
  for (const target of targets) {
    const key = `${target.routeId ?? ""}|${target.stopId ?? ""}|${target.directionId ?? target.directionText ?? ""}`;
    if (!unique.has(key) || target.routeFromTrip) unique.set(key, target);
  }
  return [...unique.values()];
}

function normalizedAlertText(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizedAlertTitle(title: string, stripLinePrefixFromTitle = false): string {
  const normalized = normalizedAlertText(title);
  return stripLinePrefixFromTitle ? normalized.replace(/^line\s+[^:]+:\s*/i, "") : normalized;
}

function alertContentSignature(alert: GenericAlert, stripLinePrefixFromTitle: boolean): string {
  return [
    normalizedAlertTitle(alert.title, stripLinePrefixFromTitle),
    alert.lineId ?? "",
    [...(alert.routeIds ?? [])].sort().join(","),
    alert.effect ?? "",
    alert.stopScoped ?? false,
  ].join("|");
}

function isPlaceholderTitle(title: string, stripLinePrefixFromTitle: boolean): boolean {
  return (
    normalizedAlertTitle(title, stripLinePrefixFromTitle) ===
    normalizedAlertTitle(PLACEHOLDER_ALERT_TITLE, stripLinePrefixFromTitle)
  );
}

const normalizedDescriptions = new WeakMap<GenericAlert, string>();

/** Merging compares alerts pairwise, so a feed of thousands reads each text thousands of times. */
function normalizedDescription(alert: GenericAlert): string {
  let text = normalizedDescriptions.get(alert);
  if (text === undefined) {
    text = normalizedAlertText(alert.description);
    normalizedDescriptions.set(alert, text);
  }
  return text;
}

/**
 * A shared title can be a publisher's category label ("Information"), so two
 * alerts that share it and publish different text are distinct advisories
 * rather than parallel copies of one.
 */
function haveDistinctText(first: GenericAlert, second: GenericAlert): boolean {
  if (first.description === second.description) return false;
  const firstText = normalizedDescription(first);
  const secondText = normalizedDescription(second);
  return firstText !== "" && secondText !== "" && firstText !== secondText;
}

function spatialReferences(
  alert: GenericAlert,
  options: StationReferenceResolutionOptions,
): readonly AgencyStationReference[] {
  return [
    alert.fromStationId,
    alert.toStationId,
    ...(alert.affectedStations ?? []),
    ...(alert.targets ?? []).map((target) => target.stopId),
  ].flatMap((station) => {
    const resolved = resolveAgencyStationReference(station, options);
    return resolved ? [resolved] : [];
  });
}

const directionScopes = new WeakMap<GenericAlert, { key: string; hasDirection: boolean }>();

function directionScope(alert: GenericAlert) {
  let scope = directionScopes.get(alert);
  if (!scope) {
    const targets = alert.targets ?? [];
    scope = {
      key: [
        ...new Set(
          targets.map((t) => `${t.routeId ?? ""}|${t.directionId ?? t.directionText ?? ""}`),
        ),
      ]
        .sort()
        .join(";"),
      hasDirection: targets.some(
        (t) => t.directionId !== undefined || t.directionText !== undefined,
      ),
    };
    directionScopes.set(alert, scope);
  }
  return scope;
}

function directionScopesCanMerge(first: GenericAlert, second: GenericAlert): boolean {
  if (Boolean(first.stopScoped) !== Boolean(second.stopScoped)) return false;
  const left = directionScope(first);
  const right = directionScope(second);
  return left.key === right.key || !(left.hasDirection || right.hasDirection);
}

/**
 * Allows parallel feeds to merge a station-name copy with an opaque-ID copy,
 * while keeping two independently bounded advisories separate.
 */
function spatialVariantsCanMerge(
  first: GenericAlert,
  second: GenericAlert,
  referencesOf: (alert: GenericAlert) => readonly AgencyStationReference[],
): boolean {
  // Alerts that name trips are about those departures only, so two of them
  // are the same advisory only when they name the same trips.
  if (
    (first.tripIds?.length ?? 0) > 0 || (second.tripIds?.length ?? 0) > 0
      ? !sameSet(first.tripIds, second.tripIds)
      : false
  ) {
    return false;
  }
  if (!directionScopesCanMerge(first, second)) return false;
  const firstReferences = referencesOf(first);
  const secondReferences = referencesOf(second);
  if (firstReferences.length === 0 || secondReferences.length === 0) return true;

  const firstIds = firstReferences.flatMap((station) =>
    station?.stationId ? [station.stationId] : [],
  );
  const secondIds = secondReferences.flatMap((station) =>
    station?.stationId ? [station.stationId] : [],
  );
  if (firstIds.length > 0 || secondIds.length > 0) {
    const secondIdSet = new Set(secondIds);
    return firstIds.some((stationId) => secondIdSet.has(stationId));
  }

  const firstNames = firstReferences.map((station) => alertStationKey(station.stationName));
  const secondNames = new Set(
    secondReferences.map((station) => alertStationKey(station.stationName)),
  );
  return firstNames.some((stationName) => secondNames.has(stationName));
}

/** Identity namespace of notices from a source that declares `advisoryBoard`. */
export const ADVISORY_BOARD_NAMESPACE = "advisory-board";

/**
 * Merging two differing board notices would hide one's push, whatever else they share.
 * An added closure must leave its own notice's times and wording alone.
 */
function mustStayApart(first: PreparedAlert, second: PreparedAlert): boolean {
  if (first.statedClosure !== second.statedClosure) return true;
  const [one, other] = [first.incidentIdentity, second.incidentIdentity];
  return (
    (one?.namespace === ADVISORY_BOARD_NAMESPACE ||
      other?.namespace === ADVISORY_BOARD_NAMESPACE) &&
    one?.value !== other?.value
  );
}

export function deduplicateDecodedAlerts(
  alerts: readonly GenericAlert[],
  stationIndex?: readonly SchematicStationIndexEntry[],
  schematic?: InterpretationSchematic,
  stripLinePrefixFromTitle = false,
): readonly GenericAlert[] {
  const options = stationResolutionOptions({ stationIndex, schematic });
  const references = new Map<GenericAlert, readonly AgencyStationReference[]>();
  const referencesOf = (alert: GenericAlert) => {
    let found = references.get(alert);
    if (!found) {
      found = spatialReferences(alert, options);
      references.set(alert, found);
    }
    return found;
  };
  const seenIds = new Map<string, number>();
  const seenSignatures = new Map<string, number>();
  const semanticCandidates = new Map<string, number[]>();
  const unique: GenericAlert[] = [];
  const usedIds = new Set<string>();
  for (const alert of alerts) {
    const windowsSignature = alertPeriodsSignature(periodsForAlert(alert));
    const impactSignature = alertPeriodsSignature(alert.impactPeriods ?? []);
    const signature = [
      normalizedAlertTitle(alert.title, stripLinePrefixFromTitle),
      (alert.description ?? "").trim().toLowerCase(),
      [...(alert.routeIds ?? [])].sort().join(","),
      [...(alert.targets ?? [])]
        .map(
          (target) =>
            `${target.routeId ?? ""}:${target.stopId ?? ""}:${target.directionId ?? target.directionText ?? ""}`,
        )
        .sort()
        .join(","),
      [...(alert.affectedStations ?? [])].sort().join(","),
      alert.fromStationId ?? "",
      alert.toStationId ?? "",
      [...(alert.tripIds ?? [])].sort().join(","),
      alert.effect ?? "",
      alert.startsAt,
      alert.endsAt ?? "",
      windowsSignature,
      impactSignature,
      alert.stopScoped ?? false,
    ].join("|");
    const existingIndex = seenIds.get(alert.id);
    if (
      existingIndex !== undefined &&
      !mustStayApart(unique[existingIndex]!, alert) &&
      directionScopesCanMerge(unique[existingIndex]!, alert) &&
      alertWindowsCanMerge(unique[existingIndex]!, alert)
    ) {
      unique[existingIndex] = mergeDecodedAlerts(
        unique[existingIndex]!,
        alert,
        options,
        stripLinePrefixFromTitle,
      );
      continue;
    }
    const identicalIndex = seenSignatures.get(signature);
    if (
      identicalIndex !== undefined &&
      !mustStayApart(unique[identicalIndex]!, alert) &&
      alertWindowsCanMerge(unique[identicalIndex]!, alert)
    ) {
      unique[identicalIndex] = mergeDecodedAlerts(
        unique[identicalIndex]!,
        alert,
        options,
        stripLinePrefixFromTitle,
      );
      seenIds.set(alert.id, identicalIndex);
      continue;
    }
    const semanticSignature = alertContentSignature(alert, stripLinePrefixFromTitle);
    const candidateIndexes = semanticCandidates.get(semanticSignature) ?? [];
    const mergeIndex = candidateIndexes.find(
      (index) =>
        !mustStayApart(unique[index]!, alert) &&
        !haveDistinctText(unique[index]!, alert) &&
        alertWindowsCanMerge(unique[index]!, alert) &&
        spatialVariantsCanMerge(unique[index]!, alert, referencesOf),
    );
    if (mergeIndex !== undefined) {
      unique[mergeIndex] = mergeDecodedAlerts(
        unique[mergeIndex]!,
        alert,
        options,
        stripLinePrefixFromTitle,
      );
      seenIds.set(alert.id, mergeIndex);
      seenSignatures.set(signature, mergeIndex);
      continue;
    }
    const duplicateId = usedIds.has(alert.id);
    const uniqueAlert = duplicateId
      ? {
          ...alert,
          id: stableAlertFallbackId("alert-window", alert.id, {
            activePeriods: periodsForAlert(alert),
            title: normalizedAlertTitle(alert.title),
            routeIds: [...(alert.routeIds ?? [])].sort(),
            // Board notices sharing an id and header differ only in identity.
            ...(alert.incidentIdentity?.namespace === ADVISORY_BOARD_NAMESPACE
              ? { incident: alert.incidentIdentity.value }
              : {}),
          }),
        }
      : alert;
    seenIds.set(uniqueAlert.id, unique.length);
    seenSignatures.set(signature, unique.length);
    candidateIndexes.push(unique.length);
    semanticCandidates.set(semanticSignature, candidateIndexes);
    unique.push(uniqueAlert);
    usedIds.add(uniqueAlert.id);
  }
  return foldPlaceholderTwins(unique, options, stripLinePrefixFromTitle);
}

function sameSet(first: readonly string[] | undefined, second: readonly string[] | undefined) {
  const left = new Set(first ?? []);
  const right = new Set(second ?? []);
  return left.size === right.size && [...left].every((value) => right.has(value));
}

/** Every route, stop, span, and trip an alert is scoped to, as one comparable key. */
function spatialScopeKey(alert: GenericAlert): string {
  return [
    alert.lineId ?? "",
    [...(alert.routeIds ?? [])].sort().join(","),
    [...(alert.targets ?? [])]
      .map(
        (target) =>
          `${target.routeId ?? ""}:${target.stopId ?? ""}:${target.directionId ?? target.directionText ?? ""}`,
      )
      .sort()
      .join(","),
    [...(alert.affectedStations ?? [])].sort().join(","),
    alert.fromStationId ?? "",
    alert.toStationId ?? "",
    [...(alert.tripIds ?? [])].sort().join(","),
    alert.stopScoped ?? false,
  ].join("|");
}

/**
 * A description-less machine alert can lend its effect to one text notice only
 * when the period and complete scope match. Split twins may match collectively;
 * overlapping or ambiguous notices remain separate.
 */
function foldPlaceholderTwins(
  alerts: readonly GenericAlert[],
  options: StationReferenceResolutionOptions,
  stripLinePrefixFromTitle: boolean,
): GenericAlert[] {
  let result = [...alerts];
  const isTwin = (alert: GenericAlert) =>
    isPlaceholderTitle(alert.title, stripLinePrefixFromTitle) &&
    normalizedAlertText(alert.description) === "";
  for (let twinIndex = 0; twinIndex < result.length; twinIndex += 1) {
    const twin = result[twinIndex]!;
    if (!isTwin(twin)) continue;
    const period = alertPeriodsSignature(periodsForAlert(twin));
    const findText = (scope: GenericAlert): number[] =>
      result.flatMap((candidate, index) =>
        !mustStayApart(candidate, scope) &&
        normalizedAlertText(candidate.description) !== "" &&
        (isGenericEffect(candidate.effect) ||
          isGenericEffect(scope.effect) ||
          effectName(candidate.effect) === effectName(scope.effect)) &&
        alertPeriodsSignature(periodsForAlert(candidate)) === period &&
        spatialScopeKey(candidate) === spatialScopeKey(scope)
          ? [index]
          : [],
      );
    let indexes = [twinIndex];
    let combined = twin;
    let matches = findText(combined);
    if (matches.length === 0) {
      indexes = result.flatMap((candidate, index) =>
        isTwin(candidate) &&
        candidate.effect === twin.effect &&
        candidate.lineId === twin.lineId &&
        candidate.fromStationId === twin.fromStationId &&
        candidate.toStationId === twin.toStationId &&
        candidate.tripScoped === twin.tripScoped &&
        alertPeriodsSignature(periodsForAlert(candidate)) === period
          ? [index]
          : [],
      );
      if (indexes.length < 2) continue;
      combined = indexes.slice(1).reduce((merged, index) => {
        const next = result[index]!;
        return {
          ...mergeDecodedAlerts(merged, next, options, stripLinePrefixFromTitle),
          // Compare feed identities before canonical station grouping collapses platforms.
          affectedStations: [
            ...new Set([...(merged.affectedStations ?? []), ...(next.affectedStations ?? [])]),
          ],
        };
      }, result[indexes[0]!]!);
      matches = findText(combined);
    }
    if (matches.length !== 1) continue;
    const textIndex = matches[0]!;
    const text = result[textIndex]!;
    result[textIndex] = {
      ...mergeDecodedAlerts(text, combined, options, stripLinePrefixFromTitle),
      // Keep the full feed platform set for partial-platform closure classification.
      affectedStations: text.affectedStations,
    };
    const removed = new Set(indexes);
    result = result.filter((_, index) => !removed.has(index));
    twinIndex = -1;
  }
  return result;
}

/**
 * Derives schematic line status from the same interpreted alerts. A disruption
 * of network scope covers every line, and a span naming no route covers the lines
 * it runs along; other unattributed notices attach to none. Test projection
 * only: surfaces and notifications read alerts directly.
 */
export function deriveLineStatuses(
  alerts: readonly AgencyAlert[],
  lineIds: readonly string[],
): Record<string, LineStatus> {
  const alertsByLine = new Map<string, AgencyAlert[]>(lineIds.map((lineId) => [lineId, []]));
  for (const alert of alerts) {
    if (alert.lifecycle !== "active" || alert.kind === "upcoming") continue;
    const coveredLineIds = isNetworkDisruption(alert) ? lineIds : alertRunLines(alert);
    for (const lineId of coveredLineIds) {
      const lineAlerts = alertsByLine.get(lineId);
      if (lineAlerts) lineAlerts.push(alert);
    }
  }

  const statuses: Record<string, LineStatus> = {};
  for (const lineId of lineIds) {
    const lineAlerts = alertsByLine.get(lineId) ?? [];
    let severity: Severity = "normal";
    for (const alert of lineAlerts) {
      // Station accessibility outages are rendered at the station and never
      // alter the line's track-service status.
      if (alert.kind === "accessibility") continue;
      // A line can have a severe alert at a station or bounded segment while
      // still operating elsewhere. Scope is structured evidence, not a legacy
      // boolean inferred from alert prose.
      if (alert.scope === "station" || alert.scope === "segment") {
        const cappedSeverity: Severity = alert.severity === "severe" ? "degraded" : alert.severity;
        if (SEVERITY_RANK[cappedSeverity] > SEVERITY_RANK[severity]) severity = cappedSeverity;
        continue;
      }
      if (SEVERITY_RANK[alert.severity] > SEVERITY_RANK[severity]) severity = alert.severity;
    }
    statuses[lineId] = { lineId, severity, alerts: lineAlerts };
  }
  return statuses;
}
