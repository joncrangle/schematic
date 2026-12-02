import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  AgencyAlert,
  AgencySnapshot,
  RouteIdNormalization,
  Schematic,
} from "~/agencies/types";
import type { CommuteSchedule } from "~/domain/preferences/UserPreferences";
import {
  DEFAULT_UI_LOCALE,
  normalizeLocale,
  requiredSubscriptionLocales,
  type UiLocale,
} from "~/domain/locale";
import { formatLocaleMessage, getLocaleMessages } from "~/domain/localeMessages";
import { STATION_SPAN_CONNECTORS } from "~/domain/alerts/rules";
import {
  alertDisplayStationReferences,
  alertStationKey,
  alertStationReferences,
  equipmentTitleClosures,
} from "~/domain/stationAlerts";
import { normalizeRouteId } from "~/domain/routeId";
import { translateRawRouteId } from "~/domain/surface/routeIds";
import { periodsForAlert } from "~/domain/alerts/periods";
import {
  isCurrentDisruption,
  isNetworkDisruption,
  isSevereNetworkDisruption,
} from "~/domain/networkAlerts";
import {
  canonicalAlertRouteId,
  riderLineName,
  riderRouteName,
  type RouteNaming,
} from "~/domain/riderNames";
import {
  MERGED_ALERT_ID_LIMIT,
  MERGED_ID_ABSENCE_MS,
  UNSENDABLE_DELIVERY_RETENTION_MS,
  type AlertDeliveryRecord,
  type PushPayload,
  type PushSubscriptionRecord,
} from "~/domain/notifications/types";
import {
  PUSH_HARD_FAILURE_LIMIT,
  shouldCountHardPushFailure,
  shouldRetryPushStatus,
} from "~/domain/notifications/pushRetryPolicy";
import { isTargetDebtKey, TARGET_DEBT_PREFIX } from "~/domain/notifications/targetDebt";
import {
  SubscriptionRepository,
  SubscriptionStorageError,
  type AlertDeliveryClaim,
  type AlertDeliveryClaimOutcome,
  type DeliveryAbsenceUpdate,
  type DeliveryWriteReservation,
  type SubscriptionRepositoryService,
  type SubscriptionMutationReservation,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  VapidClient,
  VapidError,
  type SendPushResult,
  type VapidSendOptions,
} from "~/infrastructure/notifications/VapidClient";
import { InvocationBudgetExceeded } from "~/infrastructure/http/InvocationIo";
import {
  isTitleIncidentKey,
  TITLE_ROW_PREFIX,
  TITLE_SEND_HOLD_MS,
  titleIncidentKey,
} from "~/domain/notifications/titleIncident";
import {
  isTripIncidentKey,
  TRIP_INCIDENT_SUFFIX,
  TRIP_UNANSWERED_HOLD_MS,
} from "~/domain/notifications/tripIncident";
import { createPatternCache, matchAlertsForSubscribedRoute } from "~/domain/surface/surfaceAlerts";
import { logger } from "~/infrastructure/logging/logger";

const DELIVERY_CLAIM_LEASE_MS = 30_000;
// Short enough that a notice returning each day pushes each time; a duplicate costs less.
const ABSENT_DELIVERY_RETIREMENT_MS = 60 * 60 * 1000;
// An unsent push waits longer: closing it loses the push rather than repeating one.
const OWED_PARTIAL_RETIREMENT_MS = 24 * 60 * 60 * 1000;

function causedByInvocationBudgetExceeded(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null) {
    if (current instanceof InvocationBudgetExceeded) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function subscriptionStillFavouritesDeliveryTarget(
  delivery: AlertDeliveryRecord,
  subscription: PushSubscriptionRecord,
  agencyId: string,
): boolean {
  // Station matches historically recorded the first affected line, without
  // the station that matched. A remaining station favourite makes a line-only
  // row ambiguous, so retain the prior recovery behavior for those rows.
  if (
    delivery.routeId === undefined &&
    subscription.favouriteStations.some((favourite) => favourite.agencyId === agencyId)
  )
    return true;
  const hasTarget = delivery.lineId !== undefined || delivery.routeId !== undefined;
  if (hasTarget) {
    return (
      (delivery.lineId !== undefined &&
        subscription.favouriteLines.some(
          (favourite) => favourite.agencyId === agencyId && favourite.lineId === delivery.lineId,
        )) ||
      (delivery.routeId !== undefined &&
        subscription.favouriteSurfaceRoutes.some(
          (favourite) => favourite.agencyId === agencyId && favourite.routeId === delivery.routeId,
        ))
    );
  }

  // Legacy station or generic deliveries do not retain their original station
  // target. Keep them eligible while the rider still has any favourite here.
  return (
    subscription.favouriteLines.some((favourite) => favourite.agencyId === agencyId) ||
    subscription.favouriteStations.some((favourite) => favourite.agencyId === agencyId) ||
    subscription.favouriteSurfaceRoutes.some((favourite) => favourite.agencyId === agencyId)
  );
}

export interface EvaluationSummary {
  readonly activeAlertsEvaluated: number;
  readonly subscriptionsChecked: number;
  readonly activePushesSent: number;
  readonly clearedPushesSent: number;
  readonly expiredSubscriptionsPruned: number;
  readonly rejectedSubscriptionsPruned: number;
}

/** Public feed facts and aggregate outcomes only; never subscription keys or payload text. */
export interface EvaluationDiagnostic {
  readonly stage: "snapshot" | "skip" | "push" | "complete" | "failed";
  readonly agencyId: string;
  readonly evaluatedAt: number;
  readonly observedAt: number;
  readonly alertId?: string;
  readonly incidentKey?: string;
  readonly reason?:
    | "not-severe"
    | "not-active"
    | "commute-inactive"
    | "favourites-unmatched"
    | "incident-already-sent"
    | "push-backoff"
    | "snapshot-not-live"
    | "partial-read-no-recovery"
    | "partial-source"
    | "run-deadline";
  readonly phase?: "active" | "recovery";
  readonly outcome?: "accepted" | "rejected" | "expired" | "failed";
  readonly statusCode?: number;
  readonly elapsedMs?: number;
  readonly generatedAt?: number;
  readonly sourceUpdatedAt?: number;
  readonly freshness?: AgencySnapshot["freshness"];
  readonly alertCount?: number;
  readonly summary?: EvaluationSummary;
}

export interface EvaluationOptions {
  readonly sendOptions?: VapidSendOptions;
  /** Select the subscription locale whose matching snapshot is being evaluated. */
  readonly locale?: UiLocale;
  /** Rotate the first recipient for bounded Workers invocations. */
  readonly recipientOffset?: number;
  /** One invocation's validated subscription snapshot; never retained in the evaluator stack. */
  readonly subscriptions?: readonly PushSubscriptionRecord[];
  /** Outstanding targets already loaded by the Workers selector. */
  readonly outstandingSubscriptionIds?: readonly string[];
  /** Called after a selected recipient finishes evaluation for this agency. */
  readonly onRecipientProcessed?: (agencyId: string, subscriptionId: string) => void;
  /** Current invocation's repository and query budget; cached stacks retain neither. */
  readonly repository?: SubscriptionRepositoryService;
  /** Take over the absence bookkeeping, to run once every agency has dispatched. */
  readonly deferAbsenceObservation?: (observation: Effect.Effect<void>) => void;
  /** Take over the station-title work, to run after everything else every agency does. */
  readonly deferTitleDispatch?: (dispatch: Effect.Effect<void>) => void;
  /** Wall-clock time from which this run starts no station-title send or row work. */
  readonly titleWorkCutoff?: number;
  /** Take over debt writes and all-clears, to run after every agency's other deferred work. */
  readonly deferDebtWork?: (work: Effect.Effect<void>, kind: "write" | "send") => void;
  /** Wall-clock time after which no earlier-target all-clear starts. */
  readonly debtStartDeadline?: number;
  /** Every recipient is here for earlier-target debts alone, so only those rows may change. */
  readonly onlyTargetDebts?: boolean;
  /** Take over the trip-only sends, to run after everything else every agency does. */
  readonly deferTripDispatch?: (dispatch: TripDispatch) => void;
  /** Route matching uses the same declared policy as alert interpretation. */
  readonly routeIdNormalization?: RouteIdNormalization;
  /** Rider-facing route labels, resolved as the service sheet resolves them. */
  readonly routeNaming?: RouteNaming;
  /** The map's line names by ID; a drawn name is the whole push target. */
  readonly drawnLineNames?: ReadonlyMap<string, string>;
  /** Places stations on lines and routes. Without it, every followed station counts. */
  readonly stationNetwork?: StationNetwork;
  /** Wall-clock time after which this run no longer owns evaluation and starts nothing. */
  readonly deadline?: number;
  /**
   * When the run's tick fired, before any wait to evaluate. A commute window open then
   * or at evaluation is open, and stored pushes age only up to then.
   */
  readonly tickedAt?: number;
}

export type StationNetwork = Pick<Schematic, "stations" | "stationIndex">;

/** What one run's trip-only dispatches share. */
export interface TripRun {
  /** Recipients whose trip-only send failed, who are tried no further in this run. */
  readonly failedRecipients: Set<string>;
  /** Whether the run may start no more trip-only sends. */
  readonly isOver?: () => boolean;
}

/**
 * One agency's trip-only sends and ledger writes, left until nothing else can need
 * the run's query budget.
 */
export type TripDispatch = (run: TripRun) => Effect.Effect<void>;

export interface AlertEvaluatorServiceApi {
  /** Distinct subscription locales that need a snapshot in the next evaluation cycle. */
  readonly getRequiredLocales: (
    agencyId: string,
  ) => Effect.Effect<readonly UiLocale[], SubscriptionStorageError>;
  readonly evaluateAndDispatch: (
    snapshot: AgencySnapshot,
    now?: number,
    options?: EvaluationOptions,
  ) => Effect.Effect<EvaluationSummary, SubscriptionStorageError | VapidError>;
}

export class AlertEvaluatorService extends Context.Service<
  AlertEvaluatorService,
  AlertEvaluatorServiceApi
>()("AlertEvaluatorService") {}

/**
 * Evaluates whether a commute schedule window is currently active for the given timezone and time.
 * Timezone is always caller-supplied, callers resolve it from the
 * subscription record or the active agency manifest.
 */
export function isScheduleActive(
  schedule: CommuteSchedule,
  timezone: string,
  now = Date.now(),
): boolean {
  if (!schedule.enabled) return false;

  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });

    const parts = formatter.formatToParts(new Date(now));
    const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "";
    const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
    const minute = parts.find((p) => p.type === "minute")?.value ?? "00";

    const dayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };

    const currentDay = dayMap[weekdayStr] ?? 0;
    const currentTime = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;

    if (schedule.start <= schedule.end) {
      // Standard daytime window within a single calendar day
      if (!schedule.days.includes(currentDay)) {
        return false;
      }
      return currentTime >= schedule.start && currentTime <= schedule.end;
    }

    // Overnight window crossing midnight (e.g. 22:00 to 02:00)
    if (currentTime >= schedule.start) {
      // Pre-midnight portion belongs to current day
      return schedule.days.includes(currentDay);
    }
    if (currentTime <= schedule.end) {
      // Post-midnight portion belongs to previous calendar day
      const previousDay = currentDay === 0 ? 6 : currentDay - 1;
      return schedule.days.includes(previousDay);
    }
    return false;
  } catch (err) {
    logger.warn("isScheduleActive: time format error, falling back to false", { err });
    return false;
  }
}

export interface AlertMatchResult {
  readonly matches: boolean;
  readonly lineId?: string;
  readonly routeId?: string;
}

/** Folded text comparison: case, spacing, and accents never identify an incident. */
function normalizeIncidentText(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normalizeIncidentId(value: string): string {
  return value.trim().toLowerCase();
}

/** cyrb53: dependency-free 53-bit hash, deterministic across Bun/node/workerd. */
function cyrb53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const tripSuffix = (alert: AgencyAlert) => (alert.scope === "trip" ? TRIP_INCIDENT_SUFFIX : "");

/**
 * Stable incident identity for dedupe: agency + kind + severity + sorted
 * attribution + normalized title. `kind`/`severity` already encode the raw
 * protocol effect via Core interpretation. Deliberately excludes the upstream
 * id (churns across fetches per the GTFS-RT spec), timing (corrected
 * timestamps must not re-push), and description (volatile detail; headline
 * rewrites are the new-incident edge). The `v1-` prefix versions the
 * normalization so future changes miss old keys loudly (one re-push) rather
 * than colliding silently.
 *
 * A declared source identity (`v2-`) is the operator's statement that
 * translated variants are one incident. It excludes `kind`/`severity` because
 * those are classified from translated prose and may differ by language.
 */
export function incidentKeyForAlert(agencyId: string, alert: AgencyAlert): string {
  if (alert.incidentIdentity) {
    const canonical = JSON.stringify([
      agencyId.trim(),
      alert.incidentIdentity.namespace.trim(),
      alert.incidentIdentity.value.trim(),
    ]);
    return `v2-${cyrb53(canonical).toString(16)}${tripSuffix(alert)}`;
  }

  const lines = [...(alert.affectedLineIds ?? [])].map(normalizeIncidentId).sort();
  const routes = [...(alert.affectedRouteIds ?? [])].map(normalizeIncidentId).sort();
  const stations = [
    ...(alert.affectedStations ?? []).map((s) =>
      s.stationId ? normalizeIncidentId(s.stationId) : normalizeIncidentText(s.stationName),
    ),
    ...(alert.fromStation
      ? [
          alert.fromStation.stationId
            ? normalizeIncidentId(alert.fromStation.stationId)
            : normalizeIncidentText(alert.fromStation.stationName),
        ]
      : []),
    ...(alert.toStation
      ? [
          alert.toStation.stationId
            ? normalizeIncidentId(alert.toStation.stationId)
            : normalizeIncidentText(alert.toStation.stationName),
        ]
      : []),
    ...(alert.targets ?? []).map((t) =>
      t.station
        ? `${normalizeIncidentId(t.routeId ?? "")}@${t.station.stationId ? normalizeIncidentId(t.station.stationId) : normalizeIncidentText(t.station.stationName)}`
        : normalizeIncidentId(t.routeId ?? ""),
    ),
  ].sort();
  const canonical = JSON.stringify([
    agencyId.trim(),
    alert.kind,
    alert.severity,
    lines,
    routes,
    stations,
    normalizeIncidentText(alert.title),
  ]);
  return `v1-${cyrb53(canonical).toString(16)}${tripSuffix(alert)}`;
}

function makeDeliveryClaim(input: {
  agencyId: string;
  alertId: string;
  incidentKey: string;
  subscriptionId: string;
  locale: UiLocale;
  phase: AlertDeliveryClaim["phase"];
}): AlertDeliveryClaim {
  const claimedAt = Date.now();
  return {
    ...input,
    localeScope: input.incidentKey.startsWith("v2-") ? "*" : input.locale,
    ownerToken: crypto.randomUUID(),
    claimedAt,
    expiresAt: claimedAt + DELIVERY_CLAIM_LEASE_MS,
  };
}

// Prose without structured station evidence must explicitly name a station.
// A bare name can identify a road, neighbourhood, or surface stop instead.
// The shared cache escapes names and bounds memory across subscriptions.
const stationPattern = createPatternCache((key) => {
  const namedStation = /(?:^|\s)stations?$/i.test(key)
    ? key
    : `(?:${key}\\s+stations?|station\\s+${key})`;
  // "Between A and B stations" explicitly qualifies both endpoints.
  const spans = STATION_SPAN_CONNECTORS.map(
    ({ between, separator }) =>
      `${between}\\s+${key}\\s+${separator}\\s+[\\p{L}\\p{N}][\\p{L}\\p{N} '’().-]*?\\s+stations?`,
  );
  return new RegExp(
    `(^|[^\\p{L}\\p{N}])(?:${[namedStation, ...spans].join("|")})(?![\\p{L}\\p{N}])`,
    "iu",
  );
});

/**
 * Checks if an alert matches a user's subscription preferences.
 */
export function doesAlertMatchSubscription(
  alert: AgencyAlert,
  sub: PushSubscriptionRecord,
  agencyId: string,
  routeIdNormalization?: RouteIdNormalization,
): AlertMatchResult {
  const lineId = alert.affectedLineIds?.find((id) =>
    sub.favouriteLines.some(
      (favourite) => favourite.agencyId === agencyId && favourite.lineId === id,
    ),
  );
  const firstAffectedLineId = alert.affectedLineIds?.[0];

  // Every favourite here is affected, so no single line or route names the push.
  if (isSevereNetworkDisruption(alert)) {
    return {
      matches: [sub.favouriteLines, sub.favouriteStations, sub.favouriteSurfaceRoutes].some(
        (favourites) => favourites.some((favourite) => favourite.agencyId === agencyId),
      ),
    };
  }

  // 1. Line match
  if (lineId) {
    return { matches: true, lineId };
  }

  // 2. Match station references or explicit station mentions in prose.
  if (sub.favouriteStations.length > 0) {
    const stationReferences = alertStationReferences(alert);
    // Fully resolved station identities are authoritative. Only unresolved or
    // absent references need prose recovery, such as a JSON header prefix.
    const hasCanonicalStationTargets =
      stationReferences.length > 0 && stationReferences.every((station) => station.stationId);
    for (const favourite of sub.favouriteStations) {
      if (favourite.agencyId !== agencyId) continue;
      if (stationReferences.some((station) => station.stationName === favourite.stationName)) {
        return { matches: true, lineId: lineId ?? firstAffectedLineId };
      }
      if (hasCanonicalStationTargets) continue;
      const regex = stationPattern(favourite.stationName);
      if (regex.test(alert.title) || (alert.description && regex.test(alert.description))) {
        return { matches: true, lineId: lineId ?? firstAffectedLineId };
      }
    }
  }

  // 3. Surface route match
  if (sub.favouriteSurfaceRoutes.length > 0) {
    for (const favourite of sub.favouriteSurfaceRoutes) {
      if (favourite.agencyId !== agencyId) continue;
      const matched = matchAlertsForSubscribedRoute(
        favourite.routeId,
        [alert],
        routeIdNormalization,
      );
      if (matched.length > 0) {
        return { matches: true, routeId: favourite.routeId };
      }
    }
  }

  return { matches: false };
}

interface SevereSnapshotEvidence {
  readonly severeAlerts: readonly AgencyAlert[];
  readonly severeIncidentKeys: ReadonlySet<string>;
  readonly severeAlertIds: ReadonlySet<string>;
}

const isTitleRow = ({ incidentKey }: Pick<AlertDeliveryRecord, "incidentKey">) =>
  isTitleIncidentKey(incidentKey);
const isTargetDebt = ({ incidentKey }: Pick<AlertDeliveryRecord, "incidentKey">) =>
  isTargetDebtKey(incidentKey);

/** The incident whose notification a debt's all-clear replaces; empty if already replaced. */
function debtOriginKey({ alertId, incidentKey }: AlertDeliveryRecord): string {
  return incidentKey.slice(alertId.length + 1);
}

/** The upstream ID a row was sent under, which a station or debt row's own ID wraps. */
function rowNoticeId(row: Pick<AlertDeliveryRecord, "alertId" | "incidentKey">): string {
  if (isTitleRow(row)) return row.alertId.slice(TITLE_ROW_PREFIX.length);
  return isTargetDebt(row)
    ? row.alertId.slice(row.alertId.indexOf("\u001f", TARGET_DEBT_PREFIX.length) + 1)
    : row.alertId;
}

/**
 * The ID a row stands under in the severe set. A debt's own ID is never severe: its notice
 * is judged by what it still reaches, not by being severe under another target.
 */
const severeNoticeId = (row: Pick<AlertDeliveryRecord, "alertId" | "incidentKey">) =>
  isTargetDebt(row) ? row.alertId : rowNoticeId(row);

/** Every upstream ID a row's notice has been published under, merged copies included. */
function rowAlertIds(
  row: Pick<AlertDeliveryRecord, "alertId" | "incidentKey" | "mergedAlertIds">,
): readonly string[] {
  return [rowNoticeId(row), ...(row.mergedAlertIds ?? [])];
}

function deliveryTargetStillPresent(
  delivery: AlertDeliveryRecord,
  evidence: SevereSnapshotEvidence,
  subscription: PushSubscriptionRecord,
  agencyId: string,
  routeIdNormalization?: RouteIdNormalization,
): boolean {
  const { severeAlerts, severeIncidentKeys, severeAlertIds } = evidence;
  // A declared source identity is stronger than the old delivery target: the
  // key itself tells us whether that article is still a severe active incident.
  if (delivery.incidentKey.startsWith("v2-")) {
    return severeIncidentKeys.has(delivery.incidentKey);
  }
  // Legacy content keys cannot identify a translated rewrite. The same
  // upstream id is still authoritative evidence that the incident remains.
  if (rowAlertIds(delivery).some((id) => severeAlertIds.has(id))) return true;
  if (!delivery.lineId && !delivery.routeId) {
    // Older generic/station-only rows do not record their station target.
    // Preserve them until the complete snapshot has no severe incidents;
    // another alert cannot prove that this particular station incident ended.
    return severeAlerts.length > 0;
  }

  for (const alert of severeAlerts) {
    const match = doesAlertMatchSubscription(alert, subscription, agencyId, routeIdNormalization);
    if (!match.matches) continue;
    if (delivery.lineId) {
      const lineId = normalizeIncidentId(delivery.lineId);
      if (
        alert.affectedLineIds?.some((candidate) => normalizeIncidentId(candidate) === lineId) ||
        (match.lineId !== undefined && normalizeIncidentId(match.lineId) === lineId)
      ) {
        return true;
      }
      continue;
    }
    if (delivery.routeId) {
      const routeId = normalizeIncidentId(delivery.routeId);
      if (
        alert.affectedRouteIds?.some((candidate) => normalizeIncidentId(candidate) === routeId) ||
        (match.routeId !== undefined && normalizeIncidentId(match.routeId) === routeId)
      ) {
        return true;
      }
      continue;
    }
  }
  return false;
}

/** The line or route a row's all-clear names; rows with neither share the generic one. */
function deliveryTargetKey(target: Pick<AlertDeliveryRecord, "lineId" | "routeId">): string {
  if (target.lineId) return `line:${normalizeIncidentId(target.lineId)}`;
  if (target.routeId) return `route:${normalizeIncidentId(target.routeId)}`;
  return "generic";
}

/** Whether a notice reaches a row's line or route, however this rider would have matched it. */
function alertReachesTarget(
  alert: AgencyAlert,
  { lineId, routeId }: AlertDeliveryRecord,
  routeIdNormalization?: RouteIdNormalization,
): boolean {
  // A severe network suspension silences rows earlier, so this covers a held notice.
  if (alert.scope === "network" && alert.kind !== "accessibility") return true;
  const names = (ids: readonly string[] | undefined, id: string) =>
    ids?.some((candidate) => normalizeIncidentId(candidate) === normalizeIncidentId(id)) === true;
  if (lineId) return names(alert.affectedLineIds, lineId);
  if (!routeId) return false;
  if (names(alert.affectedRouteIds, routeId)) return true;
  // A held notice may be upcoming, which the route matcher would otherwise skip.
  const current: AgencyAlert = {
    ...alert,
    lifecycle: "active",
    kind: alert.kind === "upcoming" ? "information" : alert.kind,
  };
  return matchAlertsForSubscribedRoute(routeId, [current], routeIdNormalization).length > 0;
}

/** A trips-only notice with a trip on no known route cannot be ruled out for any target. */
function isUnplacedTripNotice(alert: AgencyAlert): boolean {
  return (
    alert.scope === "trip" &&
    (alert.unresolvedTrips === true ||
      (!alert.affectedRouteIds?.length && !alert.affectedLineIds?.length))
  );
}

/**
 * Whether a current disruption, of any severity, may still affect what a row's all-clear
 * names. Holds have already kept back the all-clear for the severe and held notices
 * they cover, so this chooses its wording. A debt row also waits on it, with
 * `anyLineAtStation` false. That flag lets a line row count a favourite station's notice
 * on any line, which only the wording does, so a debt's send time stays as it was.
 */
function mayStillDisrupt(
  alert: AgencyAlert,
  delivery: AlertDeliveryRecord,
  subscription: PushSubscriptionRecord,
  agencyId: string,
  routeIdNormalization: RouteIdNormalization | undefined,
  anyLineAtStation: boolean,
): boolean {
  // A permanent reminder says nothing about whether the incident being cleared continues.
  if (alert.standing || !isCurrentDisruption(alert)) return false;
  const matches = (rider: PushSubscriptionRecord) =>
    doesAlertMatchSubscription(alert, rider, agencyId, routeIdNormalization).matches;
  // A row with no target may stand for any of the rider's favourites.
  if (!delivery.lineId && !delivery.routeId) return matches(subscription);
  return (
    isUnplacedTripNotice(alert) ||
    alertReachesTarget(alert, delivery, routeIdNormalization) ||
    // A line row may come from a favourite station that a notice still names.
    (delivery.lineId !== undefined &&
      (anyLineAtStation || !alert.affectedLineIds?.length) &&
      matches({ ...subscription, favouriteLines: [], favouriteSurfaceRoutes: [] }))
  );
}

/**
 * The row that takes over an outstanding target when a push replaces its notice's row.
 * It suppresses no push: its key matches no incident and it starts out lapsed.
 */
function targetDebtRow(
  replaced: AlertDeliveryRecord,
  sentKey: string,
  locale: UiLocale,
  now: number,
): AlertDeliveryRecord {
  const key = `${TARGET_DEBT_PREFIX}${deliveryTargetKey(replaced)}\u001f${replaced.alertId}`;
  return {
    ...replaced,
    id: `debt_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
    alertId: key,
    // A push under the same key has already taken the earlier notification's place.
    incidentKey: `${key}\u001f${replaced.incidentKey === sentKey ? "" : replaced.incidentKey}`,
    locale,
    deliveredAt: now,
    lapsedSince: replaced.lapsedSince ?? now,
    absentSince: undefined,
    revision: undefined,
  };
}

/** Where the agency's station data puts each station, by line and boarding route. */
function placeStations(
  network: StationNetwork | undefined,
  normalization?: RouteIdNormalization,
  routeLineMap?: Readonly<Record<string, string>>,
) {
  const routeKey = (id: string) => normalizeIncidentId(normalizeRouteId(id, normalization));
  // A boarding route also reaches the line the manifest maps it to.
  const mappedKey = (id: string) =>
    routeKey(translateRawRouteId(normalizeRouteId(id, normalization), routeLineMap));
  const stations = [...(network?.stationIndex ?? []), ...(network?.stations ?? [])].map(
    (station) => {
      const boarding = "departureRouteIds" in station ? station.departureRouteIds : undefined;
      return {
        id: ("schematicId" in station && station.schematicId) || station.id,
        nameKey: alertStationKey(station.name),
        routes: new Set([
          ...station.lines.map(routeKey),
          ...(boarding ?? []).flatMap((id) => [routeKey(id), mappedKey(id)]),
        ]),
        hasBoardingRoutes: boarding !== undefined,
      };
    },
  );
  const on = (target: string) => {
    const key = routeKey(target);
    return stations.filter((station) => station.routes.has(key));
  };
  return {
    on,
    /** False only when the data lists both the station and the target, apart. */
    mayServe: (stationName: string, target: string, isRoute: boolean) => {
      const nameKey = alertStationKey(stationName);
      const named = stations.filter((station) => station.nameKey === nameKey);
      const members = on(target);
      return (
        named.length === 0 ||
        members.length === 0 ||
        (isRoute && !named.some((station) => station.hasBoardingRoutes)) ||
        named.some((station) => members.includes(station))
      );
    },
  };
}

/**
 * Matches notices reaching a station that a row's all-clear speaks for: any station on a
 * favourited line or route, and each followed station that may be on it. A row with no
 * target speaks for every favourite.
 */
function stationReachFor(
  { lineId, routeId }: AlertDeliveryRecord,
  subscription: PushSubscriptionRecord,
  agencyId: string,
  placement: ReturnType<typeof placeStations>,
): (alert: AgencyAlert) => boolean {
  const lines = subscription.favouriteLines.flatMap((favourite) =>
    favourite.agencyId === agencyId ? [favourite.lineId] : [],
  );
  const routes = subscription.favouriteSurfaceRoutes.flatMap((favourite) =>
    favourite.agencyId === agencyId ? [favourite.routeId] : [],
  );
  const target = lineId || routeId;
  // A line row from a station favourite records only the first line its notice named.
  const favouriteTarget =
    target &&
    (lineId ? lines : routes).some((id) => normalizeIncidentId(id) === normalizeIncidentId(target))
      ? target
      : undefined;
  const covered = (
    target ? (favouriteTarget ? [favouriteTarget] : []) : [...lines, ...routes]
  ).flatMap(placement.on);
  const followed = subscription.favouriteStations.filter(
    (favourite) =>
      favourite.agencyId === agencyId &&
      (!favouriteTarget || placement.mayServe(favourite.stationName, favouriteTarget, !lineId)),
  );
  const ids = new Set<string>(covered.map((station) => station.id));
  const names = new Set(covered.map((station) => station.nameKey));
  const followedNames = new Set(followed.map((station) => alertStationKey(station.stationName)));
  // Reads a followed station named only in prose, as its pushes do.
  const stationRider: PushSubscriptionRecord = {
    ...subscription,
    favouriteLines: [],
    favouriteStations: followed,
    favouriteSurfaceRoutes: [],
  };
  return (alert) =>
    alertDisplayStationReferences(alert).some(({ stationId, stationName }) => {
      const name = alertStationKey(stationName);
      return followedNames.has(name) || (stationId ? ids.has(stationId) : names.has(name));
    }) || doesAlertMatchSubscription(alert, stationRider, agencyId).matches;
}

/** Every listed notice, under its own ID and under each ID merged into it. */
function listedAlertsById(
  alerts: readonly AgencyAlert[],
): ReadonlyMap<string, readonly AgencyAlert[]> {
  const listed = new Map<string, AgencyAlert[]>();
  for (const alert of alerts) {
    for (const id of [alert.id, ...(alert.mergedAlertIds ?? [])]) {
      listed.set(id, [...(listed.get(id) ?? []), alert]);
    }
  }
  return listed;
}

/**
 * A listed notice has not ended, whatever it rates now. An upcoming one counts only
 * while no window has ended since the push, so a postponed start holds and the gap
 * after a published window does not. A merged notice's windows cannot be told apart,
 * so an upcoming one always counts.
 */
function isStillPublished(
  delivery: AlertDeliveryRecord,
  listed: readonly AgencyAlert[],
  now: number,
): boolean {
  return listed.some(
    (alert) =>
      alert.lifecycle === "active" ||
      (alert.lifecycle === "upcoming" &&
        ((alert.mergedAlertIds?.length ?? 0) > 0 ||
          !periodsForAlert(alert).some(
            ({ endsAt }) => endsAt !== undefined && endsAt <= now && endsAt > delivery.deliveredAt,
          ))),
  );
}

/**
 * A late push, a repeat or a held all-clear that first fails transiently may retry on
 * the next read, so it delays no other incident. Further failures back off, and the
 * repository never waits less than a provider's Retry-After.
 */
function mayRetryAtOnce(isExtraPush: boolean, result: SendPushResult): boolean {
  return isExtraPush && shouldRetryPushStatus(result.statusCode) && result.statusCode !== 429;
}

/**
 * Adds the IDs a row's notice is now also published under: merged copies, the notice
 * that absorbed it, and severe notices carrying the same incident.
 */
function withListedAlertIds<
  Row extends Pick<AlertDeliveryRecord, "alertId" | "incidentKey" | "mergedAlertIds">,
>(
  delivery: Row,
  listed: ReadonlyMap<string, readonly AgencyAlert[]>,
  severeByKey: ReadonlyMap<string, readonly AgencyAlert[]>,
): Row {
  const ids = new Set(rowAlertIds(delivery));
  const known = ids.size;
  const add = (alert: AgencyAlert) => {
    ids.add(alert.id);
    for (const id of alert.mergedAlertIds ?? []) ids.add(id);
  };
  severeByKey.get(delivery.incidentKey)?.forEach(add);
  // A set visits IDs added while it is being read.
  for (const id of ids) {
    if (ids.size > MERGED_ALERT_ID_LIMIT * 2) break;
    listed.get(id)?.forEach(add);
  }
  if (ids.size === known) return delivery;
  ids.delete(rowNoticeId(delivery));
  let merged = [...ids];
  // Listed copies matter most. A list left full holds on any ongoing notice.
  if (merged.length > MERGED_ALERT_ID_LIMIT) {
    merged = [
      ...merged.filter((id) => listed.has(id)),
      ...merged.filter((id) => !listed.has(id)),
    ].slice(0, MERGED_ALERT_ID_LIMIT);
    const current = new Set(delivery.mergedAlertIds);
    if (merged.length === current.size && merged.every((id) => current.has(id))) return delivery;
  }
  return { ...delivery, mergedAlertIds: merged };
}

const hasFullIdList = ({ mergedAlertIds }: AlertDeliveryRecord) =>
  (mergedAlertIds?.length ?? 0) >= MERGED_ALERT_ID_LIMIT;

/**
 * Grows a row's merged IDs and drops those gone from the feed. A complete read marks
 * a missing ID and a later one drops it, so a stale evaluation can only mark one, and
 * any read that lists a marked ID clears the mark. A full list is never trimmed.
 */
function trackMergedIds(
  delivery: AlertDeliveryRecord,
  listed: ReadonlyMap<string, readonly AgencyAlert[]>,
  severeByKey: ReadonlyMap<string, readonly AgencyAlert[]>,
  now: number,
  isComplete: boolean,
): AlertDeliveryRecord {
  const grown = withListedAlertIds(delivery, listed, severeByKey);
  const ids = grown.mergedAlertIds ?? [];
  if (ids.length === 0 || hasFullIdList(grown)) return grown;
  const marks = grown.mergedAbsentSince ?? {};
  const nextMarks: Record<string, number> = {};
  let isChanged = false;
  const kept = ids.filter((id) => {
    const marked = marks[id];
    if (listed.has(id)) {
      isChanged ||= marked !== undefined;
      return true;
    }
    if (isComplete && marked !== undefined && now - marked >= MERGED_ID_ABSENCE_MS) {
      isChanged = true;
      return false;
    }
    const since = marked ?? (isComplete ? now : undefined);
    if (since !== undefined) nextMarks[id] = since;
    isChanged ||= since !== marked;
    return true;
  });
  if (!isChanged) return grown;
  return {
    ...grown,
    mergedAlertIds: kept.length > 0 ? kept : undefined,
    mergedAbsentSince: Object.keys(nextMarks).length > 0 ? nextMarks : undefined,
  };
}

/** Owed pushes share the ledger, so the row ID names the incident beside the notice. */
function owedRowId(alertId: string, incidentKey: string): string {
  return `owed:${incidentKey}:${alertId}`;
}

function owedNoticeId({ alertId, incidentKey }: AlertDeliveryRecord): string {
  return alertId.slice(owedRowId("", incidentKey).length);
}

/**
 * A source that never reads complete cannot prove an incident ended, so a lasting
 * absence retires its row without an all-clear and a recurrence pushes again.
 * A complete read ends the run of partial reads; a temporarily partial read
 * changes nothing.
 */
function deliveryAbsenceUpdates(
  deliveries: readonly AlertDeliveryRecord[],
  snapshot: AgencySnapshot,
  isPartialRead: boolean,
  now: number,
): readonly DeliveryAbsenceUpdate[] {
  if (isPartialRead && !snapshot.partialCoverage) return [];
  // Partial-source copies count: they cannot push, but show the incident remains.
  const current = snapshot.alerts.filter(
    (alert) => alert.severity === "severe" && alert.lifecycle === "active",
  );
  const keys = new Set(
    current.flatMap((alert) => {
      const key = incidentKeyForAlert(snapshot.agencyId, alert);
      return [key, titleIncidentKey(key)];
    }),
  );
  const ids = new Set(current.map((alert) => alert.id));
  return deliveries.flatMap((delivery): DeliveryAbsenceUpdate[] => {
    if (delivery.status !== "active_sent") return [];
    const { absentSince } = delivery;
    if (
      !isPartialRead ||
      keys.has(delivery.incidentKey) ||
      rowAlertIds(delivery).some((id) => ids.has(id))
    )
      return absentSince === undefined ? [] : [{ delivery, change: "present" }];
    if (absentSince === undefined) return [{ delivery, change: "missing" }];
    return now - absentSince >= ABSENT_DELIVERY_RETIREMENT_MS
      ? [{ delivery, change: "retire" }]
      : [];
  });
}

export function createLiveAlertEvaluatorService(
  options: { readonly onDiagnostic?: (event: EvaluationDiagnostic) => void } = {},
): Layer.Layer<AlertEvaluatorService, never, SubscriptionRepository | VapidClient> {
  return Layer.effect(
    AlertEvaluatorService,
    Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const vapid = yield* VapidClient;

      return AlertEvaluatorService.of({
        getRequiredLocales: (agencyId) =>
          Effect.gen(function* () {
            const subscriptions = yield* subRepo.getActiveSubscriptions();
            // Self-hosted deployments poll every agency each cycle. Workers
            // select recipients and budget locales separately in the scheduler.
            if (subscriptions.length === 0) return [DEFAULT_UI_LOCALE];
            const outstanding = yield* subRepo.getOutstandingDeliveryTargets();
            const recoveryRecipients = new Set(
              outstanding
                .filter((target) => target.agencyId === agencyId)
                .map((target) => target.subscriptionId),
            );
            const relevantSubscriptions = subscriptions.filter(
              (subscription) =>
                recoveryRecipients.has(subscription.id) ||
                subscription.favouriteLines.some((favourite) => favourite.agencyId === agencyId) ||
                subscription.favouriteStations.some(
                  (favourite) => favourite.agencyId === agencyId,
                ) ||
                subscription.favouriteSurfaceRoutes.some(
                  (favourite) => favourite.agencyId === agencyId,
                ),
            );
            return relevantSubscriptions.length > 0
              ? requiredSubscriptionLocales(relevantSubscriptions)
              : [DEFAULT_UI_LOCALE];
          }),
        evaluateAndDispatch: (
          snapshot: AgencySnapshot,
          now = Date.now(),
          evaluationOptions: EvaluationOptions = {},
        ) =>
          Effect.gen(function* () {
            const startedAt = Date.now();
            const repository = evaluationOptions.repository ?? subRepo;
            const emit = (
              event: Omit<EvaluationDiagnostic, "agencyId" | "evaluatedAt" | "observedAt">,
            ) => {
              if (
                !options.onDiagnostic &&
                (event.stage === "skip" || event.stage === "snapshot") &&
                logger.getLevel() !== "debug"
              )
                return;
              const diagnostic: EvaluationDiagnostic = {
                ...event,
                agencyId: snapshot.agencyId,
                evaluatedAt: now,
                observedAt: Date.now(),
              };
              if (options.onDiagnostic) {
                try {
                  options.onDiagnostic(diagnostic);
                } catch {
                  logger.warn("AlertEvaluator: diagnostic observer failed");
                }
              } else if (
                event.stage === "failed" ||
                (event.stage === "push" && event.outcome !== "accepted")
              ) {
                logger.warn("AlertEvaluator: diagnostic", diagnostic);
              } else if (event.stage === "complete" || event.stage === "push") {
                logger.info("AlertEvaluator: diagnostic", diagnostic);
              } else {
                logger.debug("AlertEvaluator: diagnostic", diagnostic);
              }
            };
            emit({
              stage: "snapshot",
              generatedAt: snapshot.generatedAt,
              sourceUpdatedAt: snapshot.sourceUpdatedAt,
              freshness: snapshot.freshness,
              alertCount: snapshot.alerts.length,
            });
            // A partial read's alerts are current, so they still push. Only a
            // complete live snapshot can prove that an incident ended.
            const isPartialRead = snapshot.freshness === "stale" && snapshot.partialRead === true;
            const completeUnevaluated = () => {
              const summary: EvaluationSummary = {
                activeAlertsEvaluated: 0,
                subscriptionsChecked: 0,
                activePushesSent: 0,
                clearedPushesSent: 0,
                expiredSubscriptionsPruned: 0,
                rejectedSubscriptionsPruned: 0,
              };
              emit({ stage: "complete", summary, elapsedMs: Date.now() - startedAt });
              return summary;
            };
            // An empty board from a source that must never be empty proves no end.
            const isEmptyBoard = snapshot.emptyBoard === true && snapshot.alerts.length === 0;
            if (snapshot.freshness !== "live" && !isPartialRead) {
              emit({ stage: "skip", reason: "snapshot-not-live" });
              if (!isEmptyBoard) return completeUnevaluated();
            }
            const isPastDeadline = () =>
              evaluationOptions.deadline !== undefined && Date.now() >= evaluationOptions.deadline;
            if (isPastDeadline()) {
              emit({ stage: "skip", reason: "run-deadline" });
              return completeUnevaluated();
            }
            if (isPartialRead) emit({ stage: "skip", reason: "partial-read-no-recovery" });
            // Filter for active severe alerts only per §38 strict severe-only
            // rule. Expired severe alerts must not be sent late, and must be
            // absent from the recovery baseline below.
            const severeAlerts = snapshot.alerts.filter((a) => {
              const reason =
                a.severity !== "severe"
                  ? "not-severe"
                  : a.lifecycle !== "active"
                    ? "not-active"
                    : // Partial sources rate every notice severe for display.
                      isPartialRead && a.partialSourceOnly
                      ? "partial-source"
                      : undefined;
              if (reason) emit({ stage: "skip", alertId: a.id, reason });
              return reason === undefined;
            });
            const tickedAt = evaluationOptions.tickedAt ?? now;
            // Either time counts, so waiting to evaluate never closes a rider's window.
            const isCommuteOpen = (sub: PushSubscriptionRecord) =>
              sub.commuteSchedules.some(
                (schedule) =>
                  isScheduleActive(schedule, sub.timezone, tickedAt) ||
                  isScheduleActive(schedule, sub.timezone, now),
              );
            // Best effort: a later read repeats any observation that fails to save.
            const observeAbsence = (deliveries: readonly AlertDeliveryRecord[]) =>
              Effect.suspend(() =>
                repository.updateDeliveryAbsence(
                  deliveryAbsenceUpdates(deliveries, snapshot, isPartialRead, now),
                  now,
                ),
              ).pipe(
                Effect.catchTag("SubscriptionStorageError", () =>
                  Effect.sync(() =>
                    logger.warn("AlertEvaluator: delivery absence not saved", {
                      agencyId: snapshot.agencyId,
                    }),
                  ),
                ),
              );
            // A caller sharing one query budget runs this after every agency has pushed.
            const settleAbsence = (observation: Effect.Effect<void>) => {
              const defer = evaluationOptions.deferAbsenceObservation;
              return defer ? Effect.sync(() => defer(observation)) : observation;
            };
            const settleTitles = (dispatch: Effect.Effect<void>) => {
              const defer = evaluationOptions.deferTitleDispatch;
              return defer ? Effect.sync(() => defer(dispatch)) : dispatch;
            };
            const isTitleWorkOver = () =>
              evaluationOptions.titleWorkCutoff !== undefined &&
              Date.now() >= evaluationOptions.titleWorkCutoff;
            const unlessTitleWorkOver = (work: Effect.Effect<void>) =>
              Effect.suspend(() => (isTitleWorkOver() ? Effect.void : work));
            // Debts only add all-clears, so their queries wait for all other work.
            const settleDebt = (work: Effect.Effect<void>, kind: "write" | "send") => {
              const defer = evaluationOptions.deferDebtWork;
              return defer ? Effect.sync(() => defer(work, kind)) : settleAbsence(work);
            };
            // Recipients outstanding here only for a debt, which a caller's own list excludes.
            const debtOnlyIds = new Set<string>();
            const findOutstandingIds = Effect.suspend(() =>
              evaluationOptions.outstandingSubscriptionIds === undefined
                ? repository.getOutstandingDeliveryTargets().pipe(
                    Effect.map((targets) => {
                      const here = targets.filter(
                        (target) => target.agencyId === snapshot.agencyId,
                      );
                      for (const target of here)
                        if (target.isDebtOnly) debtOnlyIds.add(target.subscriptionId);
                      return new Set(here.map((target) => target.subscriptionId));
                    }),
                  )
                : Effect.succeed(new Set(evaluationOptions.outstandingSubscriptionIds)),
            );
            const followsAgency = (subscription: PushSubscriptionRecord) =>
              [
                subscription.favouriteLines,
                subscription.favouriteStations,
                subscription.favouriteSurfaceRoutes,
              ].some((favourites) =>
                favourites.some((favourite) => favourite.agencyId === snapshot.agencyId),
              );
            // Read only because of a debt: nothing but debt rows may change for them.
            const isForDebtsOnly = (subscription: PushSubscriptionRecord) =>
              evaluationOptions.onlyTargetDebts === true ||
              (debtOnlyIds.has(subscription.id) &&
                !(followsAgency(subscription) && isCommuteOpen(subscription)));
            const selectedLocale = evaluationOptions.locale;
            const inSelectedLocale = (subscription: PushSubscriptionRecord) =>
              selectedLocale === undefined ||
              normalizeLocale(subscription.locale) === selectedLocale;
            // A late push may quote any ongoing notice from a source that can push.
            const mayOweLatePush = snapshot.alerts.some(
              (a) =>
                !a.partialSourceOnly && (a.lifecycle === "active" || a.lifecycle === "upcoming"),
            );
            const showsMerge = snapshot.alerts.some((a) => a.mergedAlertIds?.length);
            // Only an agency with drawn stations has station-title rows. They are not
            // outstanding targets, so a partial read that may change them reads them all.
            const observesStationRows =
              isPartialRead &&
              (snapshot.partialCoverage === true || showsMerge) &&
              (evaluationOptions.stationNetwork?.stations.length ?? 0) > 0;
            const observeStationRows = Effect.gen(function* () {
              // A read covers the rows in its language, and those of recipients now using it.
              const readers = new Set(
                (evaluationOptions.subscriptions ?? []).filter(inSelectedLocale).map((s) => s.id),
              );
              const stored = (yield* repository.getStationDeliveries(snapshot.agencyId)).filter(
                (row) =>
                  selectedLocale === undefined ||
                  normalizeLocale(row.locale) === selectedLocale ||
                  readers.has(row.subscriptionId),
              );
              const listed = listedAlertsById(snapshot.alerts);
              const rows = stored.map((row) => trackMergedIds(row, listed, new Map(), now, false));
              const grown = rows.filter((row, index) => row !== stored[index]);
              if (grown.length > 0) yield* repository.recordDeliveries(grown, now);
              yield* observeAbsence(rows);
            }).pipe(
              Effect.catchTag("SubscriptionStorageError", () =>
                Effect.sync(() =>
                  logger.warn("AlertEvaluator: station deliveries not read", {
                    agencyId: snapshot.agencyId,
                  }),
                ),
              ),
            );
            // Nothing recovers on an empty board, but a notice published again is new, so
            // the delivered rows are held like any row whose incident has left the feed.
            if (isEmptyBoard && snapshot.freshness !== "live") {
              const holdOutstanding = Effect.gen(function* () {
                const outstanding = yield* findOutstandingIds;
                if (outstanding.size === 0) return;
                const recipients = (
                  evaluationOptions.subscriptions ?? (yield* repository.getActiveSubscriptions())
                ).filter((sub) => outstanding.has(sub.id) && inSelectedLocale(sub));
                const stored = yield* repository.getDeliveriesForSubscriptions(
                  snapshot.agencyId,
                  recipients.map((sub) => sub.id),
                );
                const held = stored
                  .filter(
                    (row) =>
                      row.status === "active_sent" &&
                      row.lapsedSince === undefined &&
                      !isTitleRow(row),
                  )
                  .map((row) => ({ ...row, lapsedSince: now }));
                if (held.length > 0) yield* repository.recordDeliveries(held, now);
              }).pipe(
                Effect.catchTag("SubscriptionStorageError", () =>
                  Effect.sync(() =>
                    logger.warn("AlertEvaluator: outstanding deliveries not held", {
                      agencyId: snapshot.agencyId,
                    }),
                  ),
                ),
              );
              yield* settleAbsence(holdOutstanding);
              return completeUnevaluated();
            }
            // With nothing to send, only rows that may retire, or that a merged notice
            // may widen, still need this read.
            if (isPartialRead && severeAlerts.length === 0 && !mayOweLatePush) {
              const warnUnread = () =>
                Effect.sync(() =>
                  logger.warn("AlertEvaluator: outstanding deliveries not read", {
                    agencyId: snapshot.agencyId,
                  }),
                );
              const observeOutstanding = Effect.gen(function* () {
                const outstanding = yield* findOutstandingIds;
                if (outstanding.size === 0) return;
                const recipients = (
                  evaluationOptions.subscriptions ?? (yield* repository.getActiveSubscriptions())
                ).filter((sub) => outstanding.has(sub.id) && inSelectedLocale(sub));
                const stored = (yield* repository.getDeliveriesForSubscriptions(
                  snapshot.agencyId,
                  recipients.map((sub) => sub.id),
                )).filter((row) => !isTitleRow(row));
                // A later complete read may no longer show the merge.
                const listed = listedAlertsById(snapshot.alerts);
                const rows = stored.map((row) =>
                  row.status === "active_sent"
                    ? trackMergedIds(row, listed, new Map(), now, false)
                    : row,
                );
                const grown = rows.filter((row, index) => row !== stored[index]);
                const observe = (isDebt: boolean) =>
                  Effect.gen(function* () {
                    const widened = grown.filter((row) => isTargetDebt(row) === isDebt);
                    if (widened.length > 0) yield* repository.recordDeliveries(widened, now);
                    yield* observeAbsence(rows.filter((row) => isTargetDebt(row) === isDebt));
                  }).pipe(Effect.catchTag("SubscriptionStorageError", warnUnread));
                yield* observe(false);
                if (rows.some(isTargetDebt)) yield* settleDebt(observe(true), "write");
              }).pipe(Effect.catchTag("SubscriptionStorageError", warnUnread));
              const showsMerge = snapshot.alerts.some((a) => a.mergedAlertIds?.length);
              if (snapshot.partialCoverage || showsMerge) yield* settleAbsence(observeOutstanding);
              if (observesStationRows) yield* settleTitles(unlessTitleWorkOver(observeStationRows));
              return completeUnevaluated();
            }
            const allSubscriptions =
              evaluationOptions.subscriptions ?? (yield* repository.getActiveSubscriptions());
            const outstandingSubscriptionIds =
              allSubscriptions.length === 0 ? new Set<string>() : yield* findOutstandingIds;
            const subscriptions = allSubscriptions.filter((subscription) => {
              if (outstandingSubscriptionIds.has(subscription.id)) return true;
              const hasFavourite = followsAgency(subscription);
              const isCommuteActive = isCommuteOpen(subscription);
              if (hasFavourite && isCommuteActive) return true;
              if (snapshot.alerts.length > 0) {
                emit({
                  stage: "skip",
                  reason: hasFavourite ? "commute-inactive" : "favourites-unmatched",
                });
              }
              return false;
            });
            const localeSubscriptions = subscriptions.filter(inSelectedLocale);
            const recipientOffset =
              localeSubscriptions.length === 0
                ? 0
                : (((evaluationOptions.recipientOffset ?? 0) % localeSubscriptions.length) +
                    localeSubscriptions.length) %
                  localeSubscriptions.length;
            const orderedSubscriptions =
              recipientOffset === 0
                ? localeSubscriptions
                : [
                    ...localeSubscriptions.slice(recipientOffset),
                    ...localeSubscriptions.slice(0, recipientOffset),
                  ];
            const deliveryRows =
              orderedSubscriptions.length === 0
                ? []
                : yield* repository.getDeliveriesForSubscriptions(
                    snapshot.agencyId,
                    orderedSubscriptions.map((subscription) => subscription.id),
                  );
            const severeByKey = new Map<string, AgencyAlert[]>();
            for (const alert of severeAlerts) {
              const key = incidentKeyForAlert(snapshot.agencyId, alert);
              for (const each of [key, titleIncidentKey(key)])
                severeByKey.set(each, [...(severeByKey.get(each) ?? []), alert]);
            }
            const titleClosures = equipmentTitleClosures(
              snapshot.alerts,
              evaluationOptions.stationNetwork?.stations ?? [],
            );
            const currentSevereIncidentKeys = new Set(severeByKey.keys());
            const listedAlerts = listedAlertsById(snapshot.alerts);

            // Released, owed and widened rows, saved in one query after dispatch so no
            // recipient's push waits on them. A later direct write of a row replaces it.
            // Title and trip-only rows are saved apart, after their own sends.
            const bookkeeping = new Map<string, AlertDeliveryRecord>();
            const titleBookkeeping = new Map<string, AlertDeliveryRecord>();
            const tripBookkeeping = new Map<string, AlertDeliveryRecord>();
            const bookkeepingKey = (row: AlertDeliveryRecord) =>
              JSON.stringify([row.subscriptionId, row.alertId]);
            const isTripRow = (row: AlertDeliveryRecord) => isTripIncidentKey(row.incidentKey);
            const ledgerFor = (row: AlertDeliveryRecord) =>
              isTitleRow(row) ? titleBookkeeping : isTripRow(row) ? tripBookkeeping : bookkeeping;
            const saveLater = (row: AlertDeliveryRecord) =>
              ledgerFor(row).set(bookkeepingKey(row), row);
            // A closed row may sit in either apart-ledger, or the main one.
            const forget = (row: AlertDeliveryRecord) => {
              bookkeeping.delete(bookkeepingKey(row));
              titleBookkeeping.delete(bookkeepingKey(row));
              tripBookkeeping.delete(bookkeepingKey(row));
            };
            const localeById = new Map(
              orderedSubscriptions.map((sub) => [
                sub.id,
                normalizeLocale(sub.locale, DEFAULT_UI_LOCALE),
              ]),
            );
            const deliveriesBySubscription = new Map<string, AlertDeliveryRecord[]>();
            for (const stored of deliveryRows) {
              let delivery = stored;
              if (stored.status === "active_sent") {
                // Another language's notice can share an incident key without being the same
                // one, so only the rider's own language widens a row by key.
                const ownLocale =
                  normalizeLocale(stored.locale) === localeById.get(stored.subscriptionId);
                delivery = trackMergedIds(
                  stored,
                  listedAlerts,
                  ownLocale ? severeByKey : new Map(),
                  now,
                  // Another language's feed may not reuse IDs, so only its own can drop one.
                  ownLocale && !isPartialRead,
                );
                if (delivery !== stored) saveLater(delivery);
              }
              const rows = deliveriesBySubscription.get(delivery.subscriptionId) ?? [];
              rows.push(delivery);
              deliveriesBySubscription.set(delivery.subscriptionId, rows);
            }

            let stationPlacement: ReturnType<typeof placeStations> | undefined;
            const currentSevereAlertIds = new Set(severeAlerts.map((alert) => alert.id));
            // Closures no severe notice shows to route matching: a merged copy's own reading,
            // or a severe equipment notice, which that matching skips.
            const unshownClosures: readonly AgencyAlert[] = [
              ...snapshot.alerts.flatMap((alert) =>
                (alert.severeCopies ?? []).map((copy): AgencyAlert => ({
                  id: alert.id,
                  startsAt: alert.startsAt,
                  updatedAt: alert.updatedAt,
                  severity: "severe",
                  lifecycle: "active",
                  ...copy,
                })),
              ),
              ...severeAlerts.filter((alert) => alert.kind === "accessibility"),
            ].map((alert) =>
              alert.kind === "accessibility" ? { ...alert, kind: "information" } : alert,
            );
            // Everything an all-clear waits for.
            const hiddenClosures = [...severeAlerts, ...unshownClosures];
            const isNetworkSuspended = severeAlerts.some(isSevereNetworkDisruption);
            // A permanent rider reminder is no evidence that the incident being cleared continues.
            const isNetworkDisrupted = snapshot.alerts.some(
              (alert) => !alert.standing && isNetworkDisruption(alert),
            );
            const currentSevereSnapshot: SevereSnapshotEvidence = {
              severeAlerts,
              severeIncidentKeys: currentSevereIncidentKeys,
              severeAlertIds: currentSevereAlertIds,
            };

            let activePushesSent = 0;
            let clearedPushesSent = 0;
            let expiredSubscriptionsPruned = 0;
            let rejectedSubscriptionsPruned = 0;
            let subscriptionsChecked = 0;
            // Recipients this run finished; the rest have their unsent pushes queued on exit.
            const settledRecipients = new Set<string>();
            const markRecipientProcessed = (subscription: PushSubscriptionRecord) => {
              settledRecipients.add(subscription.id);
              subscriptionsChecked += 1;
              evaluationOptions.onRecipientProcessed?.(snapshot.agencyId, subscription.id);
            };

            // Each recipient's trip-only sends: suspensions, then all-clears.
            const tripAlertSends: Effect.Effect<void, SubscriptionStorageError>[][] = [];
            const tripClearSends: Effect.Effect<void, SubscriptionStorageError>[][] = [];
            const tripRecipients: string[] = [];
            let isTripPhase = false;
            let tripRun: TripRun | undefined;
            let isTripRunOver = false;
            const declaredIncidentKeys = new Set(
              severeAlerts
                .filter((alert) => alert.incidentIdentity !== undefined)
                .flatMap((alert) => {
                  const key = incidentKeyForAlert(snapshot.agencyId, alert);
                  return [key, titleIncidentKey(key)];
                }),
            );
            /** Incidents already sent to this recipient that must not push again. */
            const seenKeysFor = (sub: PushSubscriptionRecord) =>
              new Set(
                (deliveriesBySubscription.get(sub.id) ?? [])
                  .filter(
                    (d) =>
                      d.status === "active_sent" &&
                      d.lapsedSince === undefined &&
                      (normalizeLocale(d.locale) ===
                        normalizeLocale(sub.locale, DEFAULT_UI_LOCALE) ||
                        declaredIncidentKeys.has(d.incidentKey)),
                  )
                  .map((d) => d.incidentKey),
              );
            /** A row for each severe push not yet sent to this recipient or already owed. */
            const unsentRows = (
              sub: PushSubscriptionRecord,
              seen: ReadonlySet<string>,
            ): AlertDeliveryRecord[] => {
              if (isForDebtsOnly(sub)) return [];
              const queued = new Set(
                (deliveriesBySubscription.get(sub.id) ?? [])
                  .filter((row) => row.status === "push_owed")
                  .map((row) => row.alertId),
              );
              // A trip-only push is never owed: it must not cost another push its query.
              return severeAlerts.flatMap((alert) => {
                if (alert.scope === "trip") return [];
                const match = doesAlertMatchSubscription(
                  alert,
                  sub,
                  snapshot.agencyId,
                  evaluationOptions.routeIdNormalization,
                );
                const incidentKey = incidentKeyForAlert(snapshot.agencyId, alert);
                if (!match.matches || seen.has(incidentKey)) return [];
                // Any merged source may be the one that stays published.
                return [alert.id, ...(alert.mergedAlertIds ?? [])].flatMap((noticeId) => {
                  const alertId = owedRowId(noticeId, incidentKey);
                  if (queued.has(alertId)) return [];
                  queued.add(alertId);
                  const row: AlertDeliveryRecord = {
                    id: `owed_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                    agencyId: snapshot.agencyId,
                    alertId,
                    incidentKey,
                    subscriptionId: sub.id,
                    locale: normalizeLocale(sub.locale, DEFAULT_UI_LOCALE),
                    lineId: match.lineId,
                    routeId: match.routeId,
                    status: "push_owed",
                    deliveredAt: now,
                  };
                  return [row];
                });
              });
            };
            /** Incidents each reached recipient accepted during this run. */
            const acceptedByRecipient = new Map<string, ReadonlySet<string>>();
            const isBackedOff = (sub: PushSubscriptionRecord) => (sub.pushRetryAt ?? 0) > now;
            /** Rows a skipped recipient must stop letting suppress their ended incident. */
            const releasableRows = (sub: PushSubscriptionRecord) =>
              (isPartialRead ? [] : (deliveriesBySubscription.get(sub.id) ?? [])).filter(
                (row) =>
                  row.status === "active_sent" &&
                  row.lapsedSince === undefined &&
                  normalizeLocale(row.locale) === localeById.get(sub.id) &&
                  !currentSevereIncidentKeys.has(row.incidentKey),
              );
            // One query held for the bookkeeping, lent to any send that needs it.
            let reservedWrite: DeliveryWriteReservation | undefined;
            const releaseWrite = () => {
              reservedWrite?.release();
              reservedWrite = undefined;
            };
            const holdWrite = Effect.suspend(() =>
              reservedWrite !== undefined || repository.reserveDeliveryWrite === undefined
                ? Effect.void
                : repository.reserveDeliveryWrite().pipe(
                    Effect.map((reservation) => {
                      reservedWrite = reservation;
                    }),
                    Effect.catchTag("SubscriptionStorageError", () => Effect.void),
                  ),
            );
            // Debt rows alone hold no query: they are written from what is left over.
            const isOtherRow = (row: AlertDeliveryRecord) => !isTargetDebt(row);
            if (
              [...bookkeeping.values()].some(isOtherRow) ||
              orderedSubscriptions.some(
                (sub) =>
                  deliveriesBySubscription
                    .get(sub.id)
                    ?.some((row) => !isTitleRow(row) && !isTripRow(row) && isOtherRow(row)) ||
                  (isCommuteOpen(sub) && unsentRows(sub, seenKeysFor(sub)).length > 0),
              )
            )
              yield* holdWrite;
            // Runs even when dispatch fails. Best effort: a later read repeats what it can.
            const saveBookkeeping = Effect.suspend(() => {
              // A run that stopped among current alerts still rotates past those it served.
              if (!hasStartedFollowUps)
                for (const sub of awaitingFollowUp)
                  evaluationOptions.onRecipientProcessed?.(snapshot.agencyId, sub.id);
              // A run cut short carries every push it did not reach into the ledger.
              for (const sub of orderedSubscriptions) {
                if (settledRecipients.has(sub.id)) continue;
                for (const row of releasableRows(sub)) {
                  const pending = ledgerFor(row).get(bookkeepingKey(row)) ?? row;
                  if (pending.status === "active_sent" && pending.lapsedSince === undefined)
                    saveLater({ ...pending, lapsedSince: now });
                }
                if (!isCommuteOpen(sub)) continue;
                const seen = new Set([
                  ...seenKeysFor(sub),
                  ...(acceptedByRecipient.get(sub.id) ?? []),
                ]);
                unsentRows(sub, seen).forEach(saveLater);
              }
              const rows = [...bookkeeping.values()];
              const reservation = reservedWrite;
              const release = Effect.sync(releaseWrite);
              if (rows.length === 0) return release;
              const isDebtOnly = rows.every(isTargetDebt);
              const save = Effect.suspend(() =>
                (isDebtOnly ? repository : (reservation ?? repository)).recordDeliveries(rows, now),
              ).pipe(
                Effect.catchTag("SubscriptionStorageError", () =>
                  Effect.sync(() =>
                    logger.warn("AlertEvaluator: delivery bookkeeping not saved", {
                      agencyId: snapshot.agencyId,
                    }),
                  ),
                ),
                Effect.ensuring(release),
              );
              if (repository.reserveDeliveryWrite === undefined) return save;
              // Debts only add all-clears, so alone they leave the held query to a later push.
              if (isDebtOnly) return release.pipe(Effect.andThen(settleDebt(save, "write")));
              // Saved at once so a later read sees it, unless that would spend a query
              // another agency's push may need.
              return reservation === undefined ? settleAbsence(save) : save;
            });
            const isPastTripStart = () => tripRun?.isOver?.() === true;
            // Set when the invocation cannot send any more.
            let isRunDeferred = false;
            // Late pushes and all-clears, run once every recipient's current alerts are sent.
            const followUps: Effect.Effect<void, SubscriptionStorageError>[] = [];
            const awaitingFollowUp: PushSubscriptionRecord[] = [];
            let hasStartedFollowUps = false;
            // Pushes and all-clears for cards equipment titles close, run after everything else.
            const titlePushes: Effect.Effect<void, SubscriptionStorageError>[] = [];
            const titleClears: Effect.Effect<void, SubscriptionStorageError>[] = [];
            let isTitlePhase = false;
            let isTitleRunOver = false;
            // All-clears main would never send, so they wait for every other push.
            const debtAllClears: Effect.Effect<void, SubscriptionStorageError>[] = [];
            // Debts whose target's all-clear another debt's send had accepted.
            const paidDebts: AlertDeliveryRecord[] = [];
            const isPastDebtStart = () =>
              evaluationOptions.debtStartDeadline !== undefined &&
              Date.now() >= evaluationOptions.debtStartDeadline;

            const dispatch = Effect.gen(function* () {
              recipientLoop: for (const sub of orderedSubscriptions) {
                const subscriptionLocale = normalizeLocale(sub.locale, DEFAULT_UI_LOCALE);
                const notificationCopy = getLocaleMessages(subscriptionLocale).notifications;
                const acceptedIncidentKeys = new Set<string>();
                acceptedByRecipient.set(sub.id, acceptedIncidentKeys);
                const acceptedAlertIds = new Set<string>();
                const acceptedTargets = new Set<string>();
                // Debts this run's pushes created, by their bookkeeping key.
                const newDebtTargets = new Map<string, string>();
                const clearedIncidentKeys = new Set<string>();
                // Check if any commute schedule is currently active
                const isCommuteActive = isCommuteOpen(sub);

                let isSubPruned = false;
                let isRecipientDeferred = false;
                let isRecipientBackedOff = false;
                let recipientStorageFailed = false;
                const isolateStorageFailure = (
                  effect: Effect.Effect<void, SubscriptionStorageError>,
                ) =>
                  effect.pipe(
                    Effect.catchTag("SubscriptionStorageError", (error) => {
                      if (causedByInvocationBudgetExceeded(error)) return Effect.fail(error);
                      recipientStorageFailed = true;
                      logger.warn("AlertEvaluator: subscription storage failed", {
                        agencyId: snapshot.agencyId,
                        subscriptionId: sub.id,
                      });
                      return Effect.void;
                    }),
                  );

                // Delivery history, read once: dedupe and recovery share it.
                // Only outstanding (active_sent) rows suppress: a cleared
                // incident that recurs with identical content is a new
                // inactive→active edge and must push again.
                const storedDeliveries = deliveriesBySubscription.get(sub.id) ?? [];
                const previousDeliveries = storedDeliveries.filter(
                  (d) => d.status === "active_sent",
                );
                // Newest first, so a notice's latest wording is the one sent.
                const owedDeliveries = storedDeliveries
                  .filter((d) => d.status === "push_owed")
                  .sort((a, b) => b.deliveredAt - a.deliveredAt);
                // Rows a partial read may recover or clear: none.
                const clearableDeliveries = isPartialRead ? [] : previousDeliveries;
                const isStillSevere = (delivery: AlertDeliveryRecord) =>
                  currentSevereIncidentKeys.has(delivery.incidentKey) ||
                  currentSevereAlertIds.has(severeNoticeId(delivery));
                // Kept by its ID alone: the notice now states another incident.
                const isRewritten = (delivery: AlertDeliveryRecord) =>
                  currentSevereAlertIds.has(severeNoticeId(delivery)) &&
                  !currentSevereIncidentKeys.has(delivery.incidentKey);
                const reachesStationOf = (delivery: AlertDeliveryRecord) => {
                  stationPlacement ??= placeStations(
                    evaluationOptions.stationNetwork,
                    evaluationOptions.routeIdNormalization,
                    evaluationOptions.routeNaming?.alertInterpretation?.routeLineMap,
                  );
                  return stationReachFor(delivery, sub, snapshot.agencyId, stationPlacement);
                };
                // A late push may only quote wording that still reaches the rider's target, and a
                // debt waits only on such wording.
                const reachesOwedTarget = (alert: AgencyAlert, owed: AlertDeliveryRecord) =>
                  owed.lineId || owed.routeId
                    ? alertReachesTarget(alert, owed, evaluationOptions.routeIdNormalization)
                    : doesAlertMatchSubscription(
                        {
                          ...alert,
                          lifecycle: "active",
                          kind: alert.kind === "upcoming" ? "information" : alert.kind,
                        },
                        sub,
                        snapshot.agencyId,
                        evaluationOptions.routeIdNormalization,
                      ).matches;
                // A debt's notice was re-sent elsewhere, so it holds only while it reaches this
                // target or one of its stations, or names no line or route to rule it out.
                const listedUnder = (delivery: AlertDeliveryRecord) => {
                  const listed = rowAlertIds(delivery).flatMap((id) => listedAlerts.get(id) ?? []);
                  if (!isTargetDebt(delivery)) return listed;
                  const reachesStation = reachesStationOf(delivery);
                  return listed.filter(
                    (alert) =>
                      (!alert.affectedLineIds?.length && !alert.affectedRouteIds?.length) ||
                      reachesOwedTarget(alert, delivery) ||
                      reachesStation(alert),
                  );
                };
                const isSevereById = (delivery: AlertDeliveryRecord) =>
                  rowAlertIds(delivery).some((id) => currentSevereAlertIds.has(id));
                // Rows whose notice is still listed but no longer severe under its own ID.
                const heldDeliveries = new Set(
                  clearableDeliveries.filter(
                    (delivery) =>
                      delivery.status === "active_sent" &&
                      !currentSevereAlertIds.has(severeNoticeId(delivery)) &&
                      isStillPublished(
                        delivery,
                        hasFullIdList(delivery) ? snapshot.alerts : listedUnder(delivery),
                        now,
                      ) &&
                      subscriptionStillFavouritesDeliveryTarget(delivery, sub, snapshot.agencyId),
                  ),
                );
                // One all-clear closes every row of its key, so a key waits for all its listed
                // rows. Built on first use, which follows any push that replaced one.
                let listedKeys: ReadonlySet<string> | undefined;
                const isHeld = (delivery: AlertDeliveryRecord) => {
                  listedKeys ??= new Set(
                    clearableDeliveries
                      .filter(
                        (row) =>
                          heldDeliveries.has(row) ||
                          (currentSevereAlertIds.has(severeNoticeId(row)) &&
                            !acceptedAlertIds.has(row.alertId)),
                      )
                      .map((row) => row.incidentKey),
                  );
                  return heldDeliveries.has(delivery) || listedKeys.has(delivery.incidentKey);
                };
                // A row with no target may stand for any of the rider's favourites.
                const isReachedBy = (
                  alerts: readonly AgencyAlert[],
                  delivery: AlertDeliveryRecord,
                ) =>
                  alerts.some((alert) =>
                    delivery.lineId || delivery.routeId
                      ? alertReachesTarget(alert, delivery, evaluationOptions.routeIdNormalization)
                      : doesAlertMatchSubscription(
                          alert,
                          sub,
                          snapshot.agencyId,
                          evaluationOptions.routeIdNormalization,
                        ).matches,
                  );
                // A severe station notice holds the all-clear even when it names no line or route.
                const isStationClosed = (delivery: AlertDeliveryRecord) => {
                  if (hiddenClosures.length === 0) return false;
                  return hiddenClosures.some(reachesStationOf(delivery));
                };
                // Rows this pass has already written, which a later release must not overwrite.
                const settledDeliveries = new Set<AlertDeliveryRecord>();
                const closeSilently = (delivery: AlertDeliveryRecord) => {
                  settledDeliveries.add(delivery);
                  saveLater({ ...delivery, status: "cleared_silent" });
                };
                // A row whose notice this language still lists can send its all-clear here.
                const moveToLocale = (delivery: AlertDeliveryRecord) =>
                  saveLater({
                    ...delivery,
                    locale: subscriptionLocale,
                    lapsedSince: delivery.lapsedSince ?? now,
                  });
                const closeWithAllClear = (delivery: AlertDeliveryRecord) => {
                  const key = bookkeepingKey(delivery);
                  const row = tripBookkeeping.get(key);
                  if (row === undefined) return;
                  tripBookkeeping.delete(key);
                  bookkeeping.set(key, row);
                };
                // The row still owes an all-clear, but must not suppress the next push.
                const keepLapsed = (delivery: AlertDeliveryRecord) => {
                  settledDeliveries.add(delivery);
                  if (delivery.lapsedSince === undefined)
                    saveLater({ ...delivery, lapsedSince: now });
                };
                // A rejected or backed-off recipient skips rows whose incident key has already
                // left the severe set.
                const releaseUnsent = () => {
                  for (const delivery of clearableDeliveries) {
                    if (
                      delivery.lapsedSince === undefined &&
                      normalizeLocale(delivery.locale) === subscriptionLocale &&
                      !currentSevereIncidentKeys.has(delivery.incidentKey) &&
                      !acceptedAlertIds.has(delivery.alertId) &&
                      !clearedIncidentKeys.has(delivery.incidentKey) &&
                      !settledDeliveries.has(delivery)
                    )
                      saveLater({ ...delivery, lapsedSince: now });
                  }
                };
                // Reconcile old-language evidence against the complete live
                // state before the commute gate. A localized notification may
                // have been rejected, so delivery success cannot decide whether
                // the old incident is still active. `deliveryTargetStillPresent`
                // uses stable v2 identity when available and a conservative
                // recipient-target match for legacy content keys.
                for (const delivery of clearableDeliveries) {
                  if (
                    delivery.status !== "active_sent" ||
                    normalizeLocale(delivery.locale) === subscriptionLocale
                  )
                    continue;
                  if (
                    heldDeliveries.has(delivery) ||
                    // A row an unshown closure holds follows the rider to keep its all-clear.
                    (!isStillSevere(delivery) && isReachedBy(unshownClosures, delivery)) ||
                    // Its notice may have left this target, so listing it is enough.
                    (isTargetDebt(delivery) &&
                      rowAlertIds(delivery).some((id) => listedAlerts.has(id))) ||
                    // A row a closed station holds follows the rider to keep its all-clear.
                    (delivery.lapsedSince !== undefined &&
                      !isStillSevere(delivery) &&
                      isStationClosed(delivery))
                  ) {
                    moveToLocale(delivery);
                  } else if (
                    !deliveryTargetStillPresent(
                      delivery,
                      currentSevereSnapshot,
                      sub,
                      snapshot.agencyId,
                      evaluationOptions.routeIdNormalization,
                    )
                  ) {
                    (isSevereById(delivery) ? moveToLocale : closeSilently)(delivery);
                  } else if (!isStillSevere(delivery)) {
                    // Kept for its target, but an ended incident must be able to return.
                    keepLapsed(delivery);
                  }
                }
                const seenIncidentKeys = seenKeysFor(sub);
                const ongoingOwedNotices = (owed: AlertDeliveryRecord) =>
                  (listedAlerts.get(owedNoticeId(owed)) ?? []).filter((alert) =>
                    isStillPublished(owed, [alert], now),
                  );
                const hasOwedNotice = (owed: AlertDeliveryRecord) =>
                  ongoingOwedNotices(owed).length > 0;
                const isAged = (since: number) =>
                  tickedAt - since >= UNSENDABLE_DELIVERY_RETENTION_MS;
                // The rider has the incident, or the notice's newer wording.
                const isSuperseded = (owed: AlertDeliveryRecord) => {
                  const noticeId = owedNoticeId(owed);
                  return (
                    seenIncidentKeys.has(owed.incidentKey) ||
                    acceptedAlertIds.has(noticeId) ||
                    severeAlerts.some(
                      (alert) =>
                        alert.id === noticeId &&
                        seenIncidentKeys.has(incidentKeyForAlert(snapshot.agencyId, alert)),
                    ) ||
                    previousDeliveries.some(
                      (d) =>
                        d.deliveredAt >= owed.deliveredAt &&
                        (d.alertId === noticeId || d.incidentKey === owed.incidentKey),
                    )
                  );
                };
                // Drops owed pushes that no longer apply and, while the commute window is
                // open, records each severe push still unsent.
                const settleOwed = (recordUnsent: boolean) => {
                  if (isForDebtsOnly(sub)) return;
                  for (const owed of owedDeliveries) {
                    if (
                      !subscriptionStillFavouritesDeliveryTarget(owed, sub, snapshot.agencyId) ||
                      isSuperseded(owed) ||
                      isAged(owed.deliveredAt) ||
                      // Only a complete read, or a long run of partial ones, ends a notice.
                      (!hasOwedNotice(owed) &&
                        (!isPartialRead ||
                          tickedAt - owed.deliveredAt >= OWED_PARTIAL_RETIREMENT_MS))
                    )
                      saveLater({ ...owed, status: "cleared_silent" });
                  }
                  if (recordUnsent) unsentRows(sub, seenIncidentKeys).forEach(saveLater);
                };
                // A rider whose schedules can never open cannot receive a held all-clear.
                const canNeverNotify = !sub.commuteSchedules.some(
                  (schedule) => schedule.enabled && schedule.days.length > 0,
                );
                if (!isCommuteActive) {
                  emit({ stage: "skip", reason: "commute-inactive" });
                  // Observe recovery even while delivery is disabled. Otherwise
                  // an identical incident can stay suppressed for later commutes.
                  // Keep the recorded locale unchanged for incidents that remain
                  // active: no notification in the selected locale was accepted.
                  for (const delivery of clearableDeliveries) {
                    if (
                      canNeverNotify &&
                      delivery.lapsedSince !== undefined &&
                      isAged(delivery.lapsedSince)
                    ) {
                      closeSilently(delivery);
                    } else if (
                      delivery.status === "active_sent" &&
                      normalizeLocale(delivery.locale) === subscriptionLocale &&
                      (!isStillSevere(delivery) || isRewritten(delivery)) &&
                      // A held row waits for an open window rather than lose its all-clear.
                      delivery.lapsedSince === undefined
                    ) {
                      (isRewritten(delivery) || isHeld(delivery) ? keepLapsed : closeSilently)(
                        delivery,
                      );
                    }
                  }
                  settleOwed(false);
                  markRecipientProcessed(sub);
                  continue;
                }
                if (isBackedOff(sub)) {
                  emit({ stage: "skip", reason: "push-backoff" });
                  releaseUnsent();
                  settleOwed(true);
                  markRecipientProcessed(sub);
                  continue;
                }

                const sendPush = (
                  phase: "active" | "recovery",
                  alertId: string,
                  incidentKey: string,
                  payload: PushPayload,
                ) =>
                  Effect.suspend(() => {
                    const sendStartedAt = Date.now();
                    const attempt = vapid
                      .sendNotification(sub, payload, evaluationOptions.sendOptions)
                      .pipe(
                        Effect.tapError(() =>
                          Effect.sync(() =>
                            emit({
                              stage: "push",
                              phase,
                              alertId,
                              incidentKey,
                              outcome: "failed",
                              elapsedMs: Date.now() - sendStartedAt,
                            }),
                          ),
                        ),
                        Effect.tap((result) =>
                          Effect.sync(() =>
                            emit({
                              stage: "push",
                              phase,
                              alertId,
                              incidentKey,
                              outcome: result.expired
                                ? "expired"
                                : result.success
                                  ? "accepted"
                                  : "rejected",
                              statusCode: result.statusCode,
                              elapsedMs: Date.now() - sendStartedAt,
                            }),
                          ),
                        ),
                        // Transport failure belongs to this attempt, not the
                        // agency's batch. Leave its ledger untouched for retry.
                        Effect.catchTag("VapidError", (error) =>
                          Effect.succeed({
                            success: false,
                            expired: false,
                            statusCode: 0,
                            credentialFailure: false,
                            retryAfterAt: undefined,
                            deferred:
                              error.cause instanceof InvocationBudgetExceeded && !error.attempted,
                          } satisfies SendPushResult),
                        ),
                      );
                    // A deferred send is owed to a later run, like one the budget refused.
                    if (
                      isPastDeadline() ||
                      (isTitlePhase && isTitleWorkOver()) ||
                      (isTripPhase && isPastTripStart())
                    )
                      return Effect.succeed({
                        success: false,
                        expired: false,
                        statusCode: 0,
                        credentialFailure: false,
                        retryAfterAt: undefined,
                        deferred: true,
                      } satisfies SendPushResult);
                    return Effect.flatMap(attempt, (result) => {
                      if (result.deferred && isTitlePhase) isTitleRunOver = true;
                      if (result.deferred && isTripPhase) isTripRunOver = true;
                      if (!result.deferred || reservedWrite === undefined)
                        return Effect.succeed(result);
                      // The held query is the last thing a push waits for.
                      releaseWrite();
                      return attempt;
                    });
                  });

                const reserveMutation = Effect.suspend(
                  () => repository.reserveMutation?.() ?? Effect.succeed(undefined),
                ).pipe(
                  Effect.catchTag("SubscriptionStorageError", (error) => {
                    if (reservedWrite === undefined || !causedByInvocationBudgetExceeded(error))
                      return Effect.fail(error);
                    // A push comes first: lend it the bookkeeping query.
                    releaseWrite();
                    return repository.reserveMutation!().pipe(Effect.tapError(() => holdWrite));
                  }),
                );
                const withMutation = <A, E>(
                  attempt: (
                    mutation: Pick<
                      typeof repository,
                      | "claimDelivery"
                      | "completeDeliveryClaim"
                      | "releaseDeliveryClaim"
                      | "holdStationSends"
                      | "holdTripSends"
                      | "recordPushFailure"
                      | "deleteSubscriptionByEndpoint"
                    > &
                      Pick<SubscriptionMutationReservation, "keepDeliveryWrite">,
                  ) => Effect.Effect<A, E>,
                ) =>
                  Effect.acquireUseRelease(
                    reserveMutation,
                    (reservation) => attempt(reservation ?? repository),
                    (reservation) =>
                      Effect.sync(() => {
                        // A query the push left unspent goes to the bookkeeping.
                        if (!isTitlePhase && !isTripPhase)
                          reservedWrite ??= reservation?.keepDeliveryWrite?.();
                        reservation?.release();
                      }),
                  );

                // A row holds one target per notice, so moving it would drop an owed all-clear.
                // Saved with the bookkeeping: should the push's own write fail, it only repeats.
                // A station row never leaves a debt: its card is one more notice, not a target.
                const keepReplacedTarget = (sent: AlertDeliveryRecord) => {
                  const replaced = previousDeliveries.find((row) => row.alertId === sent.alertId);
                  if (
                    replaced === undefined ||
                    isTitleRow(replaced) ||
                    isTitleRow(sent) ||
                    // A trip-only row's all-clear is best effort, so it leaves no debt.
                    isTripRow(replaced) ||
                    deliveryTargetKey(replaced) === deliveryTargetKey(sent) ||
                    !subscriptionStillFavouritesDeliveryTarget(replaced, sub, snapshot.agencyId)
                  )
                    return;
                  const debt = targetDebtRow(replaced, sent.incidentKey, subscriptionLocale, now);
                  // A debt already owed for this target keeps its merged copies.
                  const earlier = previousDeliveries.find((row) => row.alertId === debt.alertId);
                  const mergedAlertIds = [
                    ...new Set([
                      ...(debt.mergedAlertIds ?? []),
                      ...(earlier?.mergedAlertIds ?? []),
                    ]),
                  ].slice(0, MERGED_ALERT_ID_LIMIT);
                  newDebtTargets.set(bookkeepingKey(debt), deliveryTargetKey(debt));
                  saveLater({
                    ...debt,
                    mergedAlertIds: mergedAlertIds.length > 0 ? mergedAlertIds : undefined,
                  });
                };

                /**
                 * Records a rejected send. A trip-only one never counts toward pruning, and
                 * delays the recipient's other pushes only when the provider asks.
                 */
                const recordRejection = (
                  mutation: Pick<
                    typeof repository,
                    "holdTripSends" | "recordPushFailure" | "deleteSubscriptionByEndpoint"
                  >,
                  claim: AlertDeliveryClaim,
                  result: SendPushResult,
                  isExtraPush: boolean,
                  markRecorded: () => void,
                ) =>
                  Effect.gen(function* () {
                    const isTrip = isTripIncidentKey(claim.incidentKey);
                    if (isTrip) tripRun?.failedRecipients.add(sub.id);
                    const providerAsks =
                      result.statusCode === 429 || result.retryAfterAt !== undefined;
                    if (isTrip && !providerAsks) {
                      // No answer costs the full timeout, so trip-only sends wait a moment.
                      if (result.statusCode === 0)
                        yield* mutation.holdTripSends(claim, now + TRIP_UNANSWERED_HOLD_MS);
                      markRecorded();
                      isRecipientBackedOff = true;
                      return;
                    }
                    const failure = yield* mutation.recordPushFailure(claim, {
                      attemptedAt: now,
                      hardFailure:
                        !isTrip &&
                        shouldCountHardPushFailure(result.statusCode, result.credentialFailure),
                      retryAfterAt: result.retryAfterAt,
                      firstRetryAtOnce: !isTrip && mayRetryAtOnce(isExtraPush, result),
                    });
                    markRecorded();
                    if (failure !== null && failure.hardFailureCount >= PUSH_HARD_FAILURE_LIMIT) {
                      yield* mutation.deleteSubscriptionByEndpoint(sub.endpoint);
                      rejectedSubscriptionsPruned++;
                      isSubPruned = true;
                    }
                    isRecipientBackedOff = !isSubPruned;
                  });

                // A current notice, or a late push still owed. Without a notice that reaches
                // the target, the text names only the target. A late push is recorded as
                // lapsed, so a notice no longer severe suppresses nothing.
                const pushNotice = (
                  alertId: string,
                  alert: AgencyAlert | undefined,
                  match: AlertMatchResult,
                  incidentKey: string,
                  owedSince?: number,
                  rowId = alertId,
                ) => {
                  const lapsedSince = owedSince === undefined ? undefined : now;
                  // Construct Active Push Payload, guarantee visible text:
                  // whitespace-only feed values must never produce a blank notification
                  const alertTitle = (alert?.title ?? "").trim();
                  const { routeNaming, drawnLineNames } = evaluationOptions;
                  const targetLabel = match.lineId
                    ? (drawnLineNames?.get(match.lineId) ??
                      formatLocaleMessage(notificationCopy.active.lineTarget, {
                        id: riderLineName(match.lineId, routeNaming),
                      }))
                    : !alert && match.routeId
                      ? (drawnLineNames?.get(canonicalAlertRouteId(match.routeId, routeNaming)) ??
                        formatLocaleMessage(notificationCopy.recovery.routeTarget, {
                          id: riderRouteName(match.routeId, routeNaming),
                        }))
                      : notificationCopy.active.genericTarget;
                  const alertBody =
                    (alert?.description ?? "").trim() ||
                    alertTitle ||
                    notificationCopy.active.fallbackBody;
                  const payload: PushPayload = {
                    title: formatLocaleMessage(notificationCopy.active.title, {
                      target: targetLabel,
                      alert: alertTitle || notificationCopy.active.fallbackTitle,
                    }),
                    body: alertBody,
                    tag: `transit-alert-${snapshot.agencyId}-${incidentKey}`,
                    data: {
                      url: alert
                        ? `/?alert=${encodeURIComponent(alertId)}`
                        : match.lineId
                          ? `/?line=${encodeURIComponent(match.lineId)}`
                          : "/",
                      agencyId: snapshot.agencyId,
                      alertId,
                      lineId: match.lineId,
                      routeId: match.routeId,
                    },
                  };
                  // The rider has been offered this one: it is late, or a row records it.
                  const isExtraPush =
                    rowId !== alertId ||
                    owedSince !== undefined ||
                    previousDeliveries.some((d) => d.incidentKey === incidentKey);
                  const claim = {
                    ...makeDeliveryClaim({
                      agencyId: snapshot.agencyId,
                      alertId: rowId,
                      incidentKey,
                      subscriptionId: sub.id,
                      locale: subscriptionLocale,
                      phase: "active",
                    }),
                    // Another evaluator may have sent this late push since this one read.
                    deliveredSince: owedSince,
                  };

                  return isolateStorageFailure(
                    withMutation((mutation) =>
                      Effect.gen(function* () {
                        if (!(yield* mutation.claimDelivery(claim))) return;
                        let settled = false;
                        yield* Effect.acquireUseRelease(
                          Effect.succeed(undefined),
                          () =>
                            Effect.gen(function* () {
                              const result = yield* sendPush(
                                "active",
                                alertId,
                                incidentKey,
                                payload,
                              );
                              if (result.deferred) {
                                isRecipientDeferred = true;
                                return;
                              }
                              if (result.expired) {
                                // Deleting the endpoint is the terminal outcome;
                                // a leftover claim expires after the short lease.
                                settled = true;
                                yield* mutation.deleteSubscriptionByEndpoint(sub.endpoint);
                                expiredSubscriptionsPruned++;
                                isSubPruned = true;
                              } else if (result.success) {
                                activePushesSent++;
                                seenIncidentKeys.add(incidentKey);
                                acceptedIncidentKeys.add(incidentKey);
                                acceptedAlertIds.add(rowId);
                                acceptedTargets.add(deliveryTargetKey(match));
                                const sent: AlertDeliveryClaimOutcome = {
                                  id: `del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                                  agencyId: snapshot.agencyId,
                                  alertId: rowId,
                                  incidentKey,
                                  subscriptionId: sub.id,
                                  locale: subscriptionLocale,
                                  lineId: match.lineId,
                                  routeId: match.routeId,
                                  status: "active_sent",
                                  deliveredAt: now,
                                  lapsedSince,
                                };
                                // Every copy listed now, even when the text names none.
                                const delivery = withListedAlertIds(
                                  sent,
                                  listedAlerts,
                                  severeByKey,
                                );
                                keepReplacedTarget(delivery);
                                // If persistence fails after HTTP acceptance, the
                                // claim lease bounds recovery and retry. The push
                                // service and SQL store cannot share a transaction.
                                settled = true;
                                forget({ ...delivery, status: "active_sent" });
                                yield* mutation.completeDeliveryClaim(claim, delivery);
                              } else if (
                                isTitleIncidentKey(incidentKey) &&
                                result.retryAfterAt === undefined
                              ) {
                                // Only a push service's Retry-After reaches other pushes; any
                                // other failure holds this rider's station sends alone.
                                yield* mutation.holdStationSends(claim, now + TITLE_SEND_HOLD_MS);
                                settled = true;
                                yield* mutation.releaseDeliveryClaim(claim);
                                isRecipientBackedOff = true;
                              } else {
                                yield* recordRejection(mutation, claim, result, isExtraPush, () => {
                                  settled = true;
                                });
                                yield* mutation.releaseDeliveryClaim(claim);
                              }
                            }),
                          () => (settled ? Effect.void : mutation.releaseDeliveryClaim(claim)),
                        );
                      }),
                    ),
                  );
                };

                // Whether this recipient can still be sent a trip-only push.
                const canSendTrip = () =>
                  !isSubPruned &&
                  !isRecipientBackedOff &&
                  !recipientStorageFailed &&
                  !tripRun?.failedRecipients.has(sub.id);
                // A rider keeps one row per notice ID, so one from before the notice named
                // only trips stands: replacing it would lose that line or route's all-clear.
                const holdsOtherRow = (alertId: string) =>
                  acceptedAlertIds.has(alertId) ||
                  (deliveriesBySubscription.get(sub.id) ?? []).some(
                    (row) =>
                      row.status === "active_sent" && row.alertId === alertId && !isTripRow(row),
                  );
                const tripAlerts: Effect.Effect<void, SubscriptionStorageError>[] = [];
                const tripClears: Effect.Effect<void, SubscriptionStorageError>[] = [];
                tripAlertSends.push(tripAlerts);
                tripClearSends.push(tripClears);
                tripRecipients.push(sub.id);

                // 1. Evaluate active severe alerts
                for (const alert of isForDebtsOnly(sub) ? [] : severeAlerts) {
                  const match = doesAlertMatchSubscription(
                    alert,
                    sub,
                    snapshot.agencyId,
                    evaluationOptions.routeIdNormalization,
                  );
                  if (!match.matches) {
                    emit({ stage: "skip", alertId: alert.id, reason: "favourites-unmatched" });
                    continue;
                  }

                  // Deduplicate by incident content, not upstream id: feed
                  // publishers churn FeedEntity ids across fetches, and only
                  // content identifies the rider-visible incident.
                  const incidentKey = incidentKeyForAlert(snapshot.agencyId, alert);
                  if (seenIncidentKeys.has(incidentKey)) {
                    emit({
                      stage: "skip",
                      alertId: alert.id,
                      incidentKey,
                      reason: "incident-already-sent",
                    });
                    continue;
                  }

                  if (alert.scope === "trip") {
                    tripAlerts.push(
                      Effect.suspend(() =>
                        !canSendTrip() ||
                        seenIncidentKeys.has(incidentKey) ||
                        holdsOtherRow(alert.id)
                          ? Effect.void
                          : pushNotice(alert.id, alert, match, incidentKey),
                      ),
                    );
                    continue;
                  }

                  yield* pushNotice(alert.id, alert, match, incidentKey);
                  if (recipientStorageFailed) break;
                  if (isSubPruned) break;
                  if (isRecipientDeferred) break;
                  if (isRecipientBackedOff) break;
                }

                if (recipientStorageFailed) continue recipientLoop;
                if (isRecipientDeferred) {
                  isRunDeferred = true;
                  break recipientLoop;
                }
                if (isSubPruned) {
                  markRecipientProcessed(sub);
                  continue;
                }
                if (isRecipientBackedOff) {
                  releaseUnsent();
                  settleOwed(true);
                  markRecipientProcessed(sub);
                  continue;
                }

                const followUp = Effect.gen(function* () {
                  // Current incidents go first; then those a rejection or backoff delayed.
                  for (const owed of isForDebtsOnly(sub) ? [] : owedDeliveries) {
                    const notices = ongoingOwedNotices(owed).filter(
                      (alert) => !isPartialRead || !alert.partialSourceOnly,
                    );
                    if (
                      notices.length === 0 ||
                      isAged(owed.deliveredAt) ||
                      // The current alerts carry it, unless it is now severe only elsewhere.
                      severeByKey
                        .get(owed.incidentKey)
                        ?.some(
                          (alert) =>
                            doesAlertMatchSubscription(
                              alert,
                              sub,
                              snapshot.agencyId,
                              evaluationOptions.routeIdNormalization,
                            ).matches,
                        ) ||
                      isSuperseded(owed) ||
                      !subscriptionStillFavouritesDeliveryTarget(owed, sub, snapshot.agencyId)
                    )
                      continue;
                    yield* pushNotice(
                      owedNoticeId(owed),
                      notices.find((alert) => reachesOwedTarget(alert, owed)),
                      { matches: true, lineId: owed.lineId, routeId: owed.routeId },
                      owed.incidentKey,
                      owed.deliveredAt,
                    );
                    if (recipientStorageFailed) break;
                    if (isSubPruned) break;
                    if (isRecipientDeferred) break;
                    if (isRecipientBackedOff) break;
                  }
                  if (recipientStorageFailed) return;
                  if (isRecipientDeferred) {
                    isRunDeferred = true;
                    return;
                  }
                  if (isSubPruned) {
                    markRecipientProcessed(sub);
                    return;
                  }
                  if (isRecipientBackedOff) {
                    releaseUnsent();
                    settleOwed(true);
                    markRecipientProcessed(sub);
                    return;
                  }
                  settleOwed(true);

                  // 2. Evaluate Cleared / Recovery Notifications
                  // Station rows go after the rest, so they never take another row's all-clear
                  // turn, trip-only rows before them, and debts after every row has had its say
                  // about a target.
                  const rank = (row: AlertDeliveryRecord) =>
                    isTargetDebt(row) ? 3 : isTitleRow(row) ? 2 : isTripRow(row) ? 1 : 0;
                  const activeDeliveries = clearableDeliveries
                    .filter((d) => d.status === "active_sent")
                    .sort((a, b) => rank(a) - rank(b));
                  // One all-clear per incident: id churn can leave several rows
                  // for the same content hash behind (one per upstream id).
                  const attemptedRecoveryIncidentKeys = new Set<string>();
                  // One all-clear per line or route, however many of its rows end together.
                  const attemptedRecoveryTargets = new Set<string>();
                  // The same, less trip-only rows' turns: a debt or station row waits on those
                  // of ordinary rows alone, and a trip-only all-clear never carries them.
                  const attemptedOtherTargets = new Set<string>();
                  const clearedTargets = new Set<string>();
                  // Title rows a target's queued all-clear closes once it is accepted.
                  const awaitingTitleClear = new Map<string, AlertDeliveryRecord[]>();
                  const debtSends: {
                    readonly target: string;
                    readonly send: Effect.Effect<void, SubscriptionStorageError>;
                  }[] = [];
                  // For each target with a debt send queued, its other debts released now.
                  const debtsAwaiting = new Map<string, AlertDeliveryRecord[]>();
                  // A debt as this read's own write leaves it, which lands before any send.
                  const afterOwnWrite = (row: AlertDeliveryRecord) => {
                    const pending = isTargetDebt(row)
                      ? bookkeeping.get(bookkeepingKey(row))
                      : undefined;
                    return pending ? { ...pending, revision: (row.revision ?? 0) + 1 } : row;
                  };
                  // An all-clear for a target also pays a debt this run has not yet saved.
                  const payNewDebts = (target: string) => {
                    for (const [key, owedTarget] of newDebtTargets) {
                      if (owedTarget === target) bookkeeping.delete(key);
                    }
                  };
                  // Rows a target's queued all-clear closes once it is accepted.
                  const awaitingQueuedClear = new Map<string, AlertDeliveryRecord[]>();
                  // An owed notice, sent just now or still waiting, blocks like a held one.
                  const owedPublished = owedDeliveries.filter(
                    (owed) =>
                      hasOwedNotice(owed) &&
                      subscriptionStillFavouritesDeliveryTarget(owed, sub, snapshot.agencyId),
                  );
                  // A row can stay severe under its own ID while a merged copy has only eased.
                  const stillPublished = [
                    ...heldDeliveries,
                    ...clearableDeliveries.filter(
                      (delivery) =>
                        !heldDeliveries.has(delivery) &&
                        // A debt is already held by any copy that still concerns its target.
                        !isTargetDebt(delivery) &&
                        (delivery.mergedAlertIds ?? []).some(
                          (id) =>
                            !currentSevereAlertIds.has(id) &&
                            isStillPublished(delivery, listedAlerts.get(id) ?? [], now),
                        ) &&
                        subscriptionStillFavouritesDeliveryTarget(delivery, sub, snapshot.agencyId),
                    ),
                  ];
                  // A holds object is what rows still published say about their targets.
                  const holdsFrom = (rows: readonly AlertDeliveryRecord[]) => ({
                    targets: new Set([...rows, ...owedPublished].map(deliveryTargetKey)),
                    notices: [
                      ...rows.flatMap(listedUnder),
                      ...owedPublished.flatMap(ongoingOwedNotices),
                    ],
                  });
                  // A debt waits on every hold of an earlier-target or ordinary row, and no row
                  // waits on a debt. A station row sees every hold but a debt's, and neither of
                  // the others sees a station row's. A trip-only row's notice holds ordinary
                  // rows alone: debts and station rows never wait on it, nor it on them.
                  const debtHolds = holdsFrom(
                    stillPublished.filter((row) => !isTitleRow(row) && !isTripRow(row)),
                  );
                  const titleHolds = holdsFrom(
                    stillPublished.filter((row) => !isTargetDebt(row) && !isTripRow(row)),
                  );
                  const otherHolds = holdsFrom(
                    stillPublished.filter((row) => !isTitleRow(row) && !isTargetDebt(row)),
                  );
                  const isStillReached = (delivery: AlertDeliveryRecord) => {
                    const held = isTargetDebt(delivery)
                      ? debtHolds
                      : isTitleRow(delivery)
                        ? titleHolds
                        : otherHolds;
                    if (!delivery.lineId && !delivery.routeId)
                      return (
                        held.targets.size > 0 ||
                        isReachedBy(unshownClosures, delivery) ||
                        (!isTitleRow(delivery) && hiddenClosures.some(isUnplacedTripNotice))
                      );
                    const reaches = (alert: AgencyAlert) =>
                      alertReachesTarget(alert, delivery, evaluationOptions.routeIdNormalization);
                    // A trip notice with a trip on no known route can't be ruled out for any
                    // target, except for a station row, whose holds stay as they were.
                    const mayReach = (alert: AgencyAlert) =>
                      (!isTitleRow(delivery) && isUnplacedTripNotice(alert)) || reaches(alert);
                    return (
                      held.targets.has(deliveryTargetKey(delivery)) ||
                      hiddenClosures.some(mayReach) ||
                      held.notices.some(mayReach)
                    );
                  };
                  // Whether another outstanding row will send this target's all-clear later.
                  // A debt carries no row and is never carried: only an accepted send pays it.
                  const isCarried = (delivery: AlertDeliveryRecord) => {
                    if (isTargetDebt(delivery)) return false;
                    const target = deliveryTargetKey(delivery);
                    return (
                      acceptedTargets.has(target) ||
                      activeDeliveries.some(
                        (other) =>
                          !isTargetDebt(other) &&
                          other.alertId !== delivery.alertId &&
                          (isTitleRow(delivery) || !isTitleRow(other)) &&
                          !(isTitleRow(delivery) && isTripRow(other)) &&
                          !acceptedAlertIds.has(other.alertId) &&
                          normalizeLocale(other.locale) === subscriptionLocale &&
                          deliveryTargetKey(other) === target &&
                          (isStillSevere(other) || isHeld(other)),
                      )
                    );
                  };

                  for (const prevDelivery of activeDeliveries) {
                    if (normalizeLocale(prevDelivery.locale) !== subscriptionLocale) {
                      // A locale change can churn source IDs and translated
                      // headlines. Keep the last accepted language through a
                      // rejected send or an inactive commute; after a new
                      // language push succeeds, retire old-language evidence
                      // silently so it cannot create a false recovery push.
                      if (acceptedIncidentKeys.has(prevDelivery.incidentKey)) {
                        // A successful localized send under this upstream ID
                        // replaced the old row. Other same-incident rows are retired
                        // silently unless this language still lists their notice.
                        if (
                          acceptedAlertIds.has(prevDelivery.alertId) ||
                          heldDeliveries.has(prevDelivery)
                        )
                          continue;
                        (isSevereById(prevDelivery) ? moveToLocale : closeSilently)(prevDelivery);
                      }
                      continue;
                    }
                    // If the incident's content hash left the active set, send recovery notification
                    if (isStillSevere(prevDelivery)) {
                      // Keep prior locale evidence until the active pass records a
                      // successful delivery in this locale. A rejected push must
                      // never turn old-language history into a recovery baseline
                      // for a notification the rider did not receive.
                      if (
                        isRewritten(prevDelivery) &&
                        !acceptedAlertIds.has(prevDelivery.alertId)
                      ) {
                        keepLapsed(prevDelivery);
                      }
                      continue;
                    }
                    // The active loop may have re-recorded this upstream id under
                    // a new key this same tick (headline rewrite); do not recover a
                    // row already replaced by the active pass.
                    if (acceptedAlertIds.has(prevDelivery.alertId)) continue;
                    // An earlier row's all-clear covers every row of this incident.
                    if (attemptedRecoveryIncidentKeys.has(prevDelivery.incidentKey)) continue;
                    const isFavourite = subscriptionStillFavouritesDeliveryTarget(
                      prevDelivery,
                      sub,
                      snapshot.agencyId,
                    );
                    if (isFavourite && isHeld(prevDelivery)) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    // A row with no target may stand for any of the rider's favourites.
                    const isUntargeted = !prevDelivery.lineId && !prevDelivery.routeId;
                    const isStillDisrupted =
                      isNetworkSuspended ||
                      (isUntargeted &&
                        (isNetworkDisrupted ||
                          severeAlerts.some(
                            (alert) =>
                              doesAlertMatchSubscription(
                                alert,
                                sub,
                                snapshot.agencyId,
                                evaluationOptions.routeIdNormalization,
                              ).matches,
                          )));
                    // Close every silenced row so none can suppress a recurrence.
                    if (!isFavourite || isStillDisrupted) {
                      // A held row waits out the disruption rather than lose its all-clear.
                      if (isFavourite && prevDelivery.lapsedSince !== undefined) continue;
                      closeSilently(prevDelivery);
                      continue;
                    }
                    const target = deliveryTargetKey(prevDelivery);
                    if (isStillReached(prevDelivery)) {
                      (isCarried(prevDelivery) ? closeSilently : keepLapsed)(prevDelivery);
                      continue;
                    }
                    // Never closed here, even beside another row: only a delay is safe.
                    if (isStationClosed(prevDelivery)) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    const isQualified = (anyLineAtStation: boolean) =>
                      snapshot.alerts.some((alert) =>
                        mayStillDisrupt(
                          alert,
                          prevDelivery,
                          sub,
                          snapshot.agencyId,
                          evaluationOptions.routeIdNormalization,
                          anyLineAtStation,
                        ),
                      );
                    // The rows it replaced are gone, so a debt only ever reports a clear target.
                    if (isTargetDebt(prevDelivery) && isQualified(false)) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    if (clearedTargets.has(target)) {
                      closeSilently(prevDelivery);
                      // A row closed by a sent all-clear takes the held query, even a trip
                      // row: saved later, a spent budget could repeat the all-clear.
                      closeWithAllClear(prevDelivery);
                      continue;
                    }
                    const awaiting = debtsAwaiting.get(target);
                    if (awaiting) {
                      // Open until that send is accepted, so its notice still holds if refused.
                      awaiting.push(afterOwnWrite(prevDelivery));
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    if (
                      (isTargetDebt(prevDelivery) || isTitleRow(prevDelivery)
                        ? attemptedOtherTargets
                        : attemptedRecoveryTargets
                      ).has(target)
                    ) {
                      keepLapsed(prevDelivery);
                      if (isTitleRow(prevDelivery))
                        awaitingTitleClear.get(target)?.push(prevDelivery);
                      if (isTripRow(prevDelivery))
                        awaitingQueuedClear.get(target)?.push(prevDelivery);
                      continue;
                    }
                    // A debt is paid by its own send alone, so it takes no other row's turn.
                    if (!isTargetDebt(prevDelivery)) attemptedRecoveryTargets.add(target);
                    if (!isTargetDebt(prevDelivery) && !isTripRow(prevDelivery))
                      attemptedOtherTargets.add(target);
                    attemptedRecoveryIncidentKeys.add(prevDelivery.incidentKey);
                    const recoveryRecord: AlertDeliveryClaimOutcome = {
                      id: `del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                      agencyId: snapshot.agencyId,
                      alertId: prevDelivery.alertId,
                      incidentKey: prevDelivery.incidentKey,
                      subscriptionId: sub.id,
                      lineId: prevDelivery.lineId,
                      routeId: prevDelivery.routeId,
                      status: "cleared_sent",
                      deliveredAt: now,
                      locale: subscriptionLocale,
                    };
                    // Manifest naming only: transit reads here would fall outside the query budget.
                    const { routeNaming, drawnLineNames } = evaluationOptions;
                    const targetLabel = prevDelivery.lineId
                      ? (drawnLineNames?.get(prevDelivery.lineId) ??
                        formatLocaleMessage(notificationCopy.recovery.lineTarget, {
                          id: riderLineName(prevDelivery.lineId, routeNaming),
                        }))
                      : prevDelivery.routeId
                        ? (drawnLineNames?.get(
                            canonicalAlertRouteId(prevDelivery.routeId, routeNaming),
                          ) ??
                          formatLocaleMessage(notificationCopy.recovery.routeTarget, {
                            id: riderRouteName(prevDelivery.routeId, routeNaming),
                          }))
                        : notificationCopy.recovery.genericTarget;

                    const { title, body, qualifiedTitle, delaysRemainBody } =
                      notificationCopy.recovery;
                    // A debt replaces its earlier alert's notification, never a live one.
                    const originKey = isTargetDebt(prevDelivery) ? debtOriginKey(prevDelivery) : "";
                    const tagKey =
                      originKey &&
                      !acceptedIncidentKeys.has(originKey) &&
                      !currentSevereIncidentKeys.has(originKey) &&
                      !activeDeliveries.some((row) => row.incidentKey === originKey)
                        ? originKey
                        : prevDelivery.incidentKey;
                    const recoveryPayload: PushPayload = {
                      title: formatLocaleMessage(isQualified(true) ? qualifiedTitle : title, {
                        target: targetLabel,
                      }),
                      body: formatLocaleMessage(isQualified(true) ? delaysRemainBody : body, {
                        target: targetLabel,
                      }),
                      tag: `transit-alert-${snapshot.agencyId}-${tagKey}`,
                      data: {
                        url: prevDelivery.lineId
                          ? `/?line=${encodeURIComponent(prevDelivery.lineId)}`
                          : "/",
                        agencyId: snapshot.agencyId,
                        alertId: rowNoticeId(prevDelivery),
                        lineId: prevDelivery.lineId,
                        routeId: prevDelivery.routeId,
                      },
                    };
                    // Built when sent, so a queued all-clear's claim is fresh.
                    const sendAllClear = Effect.suspend(() => {
                      const claim = {
                        ...makeDeliveryClaim({
                          agencyId: snapshot.agencyId,
                          alertId: prevDelivery.alertId,
                          incidentKey: prevDelivery.incidentKey,
                          subscriptionId: sub.id,
                          locale: subscriptionLocale,
                          phase: "recovery",
                        }),
                        // A newer evaluation may have held this row since it was read.
                        // A debt's own write, such as of a merged copy, is saved either way.
                        expectedRevision: afterOwnWrite(prevDelivery).revision ?? 0,
                      };

                      return isolateStorageFailure(
                        withMutation((mutation) =>
                          Effect.gen(function* () {
                            if (!(yield* mutation.claimDelivery(claim))) return;
                            let settled = false;
                            yield* Effect.acquireUseRelease(
                              Effect.succeed(undefined),
                              () =>
                                Effect.gen(function* () {
                                  const result = yield* sendPush(
                                    "recovery",
                                    rowNoticeId(prevDelivery),
                                    prevDelivery.incidentKey,
                                    recoveryPayload,
                                  );
                                  if (result.deferred) {
                                    isRecipientDeferred = true;
                                    return;
                                  }
                                  if (result.expired) {
                                    settled = true;
                                    yield* mutation.deleteSubscriptionByEndpoint(sub.endpoint);
                                    expiredSubscriptionsPruned++;
                                    isSubPruned = true;
                                  } else if (result.success) {
                                    clearedPushesSent++;
                                    clearedTargets.add(target);
                                    clearedIncidentKeys.add(prevDelivery.incidentKey);
                                    // The completion closes this language's rows of the incident.
                                    for (const row of activeDeliveries) {
                                      if (
                                        row.incidentKey === prevDelivery.incidentKey &&
                                        normalizeLocale(row.locale) === subscriptionLocale
                                      )
                                        forget(row);
                                    }
                                    // A trip-only all-clear pays no debt, and no debt's pays it.
                                    if (!isTripRow(prevDelivery)) payNewDebts(target);
                                    // The history still reads active_sent until the
                                    // owner-checked outcome lands, so competing
                                    // evaluations cannot infer a recovery from a
                                    // pending claim.
                                    settled = true;
                                    yield* mutation.completeDeliveryClaim(claim, recoveryRecord);
                                    for (const row of awaitingTitleClear.get(target) ?? [])
                                      if (
                                        !isTripRow(prevDelivery) &&
                                        row.incidentKey !== prevDelivery.incidentKey
                                      )
                                        saveLater({ ...row, status: "cleared_silent" });
                                    // Only a trip-only or ordinary all-clear answers queued trip rows.
                                    const answered = (
                                      isTargetDebt(prevDelivery) || isTitleRow(prevDelivery)
                                        ? []
                                        : (awaitingQueuedClear.get(target) ?? [])
                                    )
                                      .filter((row) => row.incidentKey !== prevDelivery.incidentKey)
                                      .map((row) => ({
                                        ...row,
                                        status: "cleared_silent" as const,
                                      }));
                                    if (answered.length > 0) {
                                      // Saved now, or a later read finds these open and says
                                      // this again. The outcome leaves a query reserved for it.
                                      const kept = mutation.keepDeliveryWrite?.();
                                      yield* (kept ?? repository)
                                        .recordDeliveries(answered, now)
                                        .pipe(Effect.ensuring(Effect.sync(() => kept?.release())));
                                      // Until saved, their pending held marks must survive.
                                      answered.forEach(forget);
                                    }
                                  } else if (
                                    isTitleRow(prevDelivery) &&
                                    result.retryAfterAt === undefined
                                  ) {
                                    yield* mutation.holdStationSends(
                                      claim,
                                      now + TITLE_SEND_HOLD_MS,
                                    );
                                    settled = true;
                                    yield* mutation.releaseDeliveryClaim(claim);
                                    isRecipientBackedOff = true;
                                  } else {
                                    yield* recordRejection(
                                      mutation,
                                      claim,
                                      result,
                                      isTitleRow(prevDelivery) ||
                                        prevDelivery.lapsedSince !== undefined,
                                      () => {
                                        settled = true;
                                      },
                                    );
                                    yield* mutation.releaseDeliveryClaim(claim);
                                  }
                                }),
                              () => (settled ? Effect.void : mutation.releaseDeliveryClaim(claim)),
                            );
                          }),
                        ),
                      );
                    });
                    if (isTitleRow(prevDelivery)) {
                      // Until sent, it must not suppress the card's return.
                      keepLapsed(prevDelivery);
                      awaitingTitleClear.set(target, []);
                      titleClears.push(
                        Effect.suspend(() =>
                          recipientStorageFailed || isSubPruned || isRecipientBackedOff
                            ? Effect.void
                            : sendAllClear,
                        ),
                      );
                      continue;
                    }
                    if (isTargetDebt(prevDelivery)) {
                      debtsAwaiting.set(target, []);
                      debtSends.push({ target, send: sendAllClear });
                      continue;
                    }
                    if (isTripRow(prevDelivery)) {
                      // Until sent, it must not suppress the notice's return.
                      keepLapsed(prevDelivery);
                      awaitingQueuedClear.set(target, []);
                      tripClears.push(
                        Effect.suspend(() => (canSendTrip() ? sendAllClear : Effect.void)),
                      );
                      continue;
                    }
                    yield* sendAllClear;
                    if (recipientStorageFailed) break;
                    if (isSubPruned) break;
                    if (isRecipientDeferred) break;
                    if (isRecipientBackedOff) break;
                  }
                  if (debtSends.length > 0)
                    debtAllClears.push(
                      Effect.gen(function* () {
                        for (const { target, send } of debtSends) {
                          // One failed send per recipient, as for every other push.
                          if (recipientStorageFailed || isSubPruned) break;
                          if (isRecipientDeferred || isRecipientBackedOff) break;
                          if (isPastDebtStart()) break;
                          yield* send;
                          if (!clearedTargets.has(target)) continue;
                          for (const row of debtsAwaiting.get(target)!)
                            paidDebts.push({ ...row, status: "cleared_silent" });
                        }
                      }),
                    );
                  if (recipientStorageFailed) return;
                  if (isRecipientDeferred) {
                    isRunDeferred = true;
                    return;
                  }
                  if (isRecipientBackedOff) releaseUnsent();
                  markRecipientProcessed(sub);
                });
                followUps.push(followUp);
                awaitingFollowUp.push(sub);

                // A followed station whose card an equipment title's notice closes, when no
                // other favourite matches it. Never owed: a later read tries again.
                const titlePush = Effect.gen(function* () {
                  if (recipientStorageFailed || isSubPruned || isRecipientBackedOff) return;
                  if (isRecipientDeferred) return;
                  for (const alert of severeAlerts) {
                    const closed = titleClosures.get(alert.id);
                    if (
                      !closed ||
                      !sub.favouriteStations.some(
                        (favourite) =>
                          favourite.agencyId === snapshot.agencyId &&
                          closed.has(favourite.stationName),
                      ) ||
                      doesAlertMatchSubscription(
                        alert,
                        sub,
                        snapshot.agencyId,
                        evaluationOptions.routeIdNormalization,
                      ).matches
                    )
                      continue;
                    const incidentKey = titleIncidentKey(
                      incidentKeyForAlert(snapshot.agencyId, alert),
                    );
                    if (seenIncidentKeys.has(incidentKey)) continue;
                    yield* pushNotice(
                      alert.id,
                      alert,
                      { matches: true, lineId: alert.affectedLineIds?.[0] },
                      incidentKey,
                      undefined,
                      `${TITLE_ROW_PREFIX}${alert.id}`,
                    );
                    if (recipientStorageFailed || isSubPruned) break;
                    if (isRecipientDeferred || isRecipientBackedOff || isTitleWorkOver()) break;
                  }
                });
                if (titleClosures.size > 0) titlePushes.push(titlePush);
              }
              for (const followUp of followUps) {
                if (isRunDeferred) break;
                hasStartedFollowUps = true;
                yield* followUp;
              }
            });
            yield* dispatch.pipe(Effect.ensuring(saveBookkeeping));

            // After this agency's pushes; a deferring caller also waits for every other agency's.
            const titleRows = deliveryRows.filter(isTitleRow);
            yield* settleAbsence(
              observeAbsence(
                deliveryRows.filter(
                  (row) => !isTitleRow(row) && !isTripRow(row) && !isTargetDebt(row),
                ),
              ),
            );
            const debtRows = deliveryRows.filter(isTargetDebt);
            if (debtRows.length > 0) yield* settleDebt(observeAbsence(debtRows), "write");
            if (debtAllClears.length > 0)
              yield* settleDebt(
                Effect.all(debtAllClears, { discard: true }).pipe(
                  // The bookkeeping is saved, so a query a send left unspent is freed.
                  Effect.ensuring(Effect.sync(releaseWrite)),
                  // Best effort: a debt left open only repeats the all-clear later.
                  Effect.ensuring(
                    Effect.suspend(() => repository.recordDeliveries(paidDebts, now)).pipe(
                      Effect.catchTag("SubscriptionStorageError", () =>
                        Effect.sync(() =>
                          logger.warn("AlertEvaluator: paid earlier targets not closed", {
                            agencyId: snapshot.agencyId,
                          }),
                        ),
                      ),
                    ),
                  ),
                  // Best effort: the debt row stays for a later read.
                  Effect.catchTag("SubscriptionStorageError", () =>
                    Effect.sync(() =>
                      logger.warn("AlertEvaluator: earlier target all-clear not sent", {
                        agencyId: snapshot.agencyId,
                      }),
                    ),
                  ),
                ),
                "send",
              );

            // Spends only what is left; whatever the budget refuses, a later read repeats.
            const titleDispatch = Effect.gen(function* () {
              isTitlePhase = true;
              for (const send of [...titlePushes, ...titleClears]) {
                if (isTitleRunOver || isTitleWorkOver()) break;
                yield* send;
              }
            }).pipe(
              Effect.catchTag("SubscriptionStorageError", () => Effect.void),
              Effect.andThen(
                unlessTitleWorkOver(
                  Effect.suspend(() =>
                    repository.recordDeliveries([...titleBookkeeping.values()], now),
                  ).pipe(
                    Effect.catchTag("SubscriptionStorageError", () =>
                      Effect.sync(() =>
                        logger.warn("AlertEvaluator: title delivery bookkeeping not saved", {
                          agencyId: snapshot.agencyId,
                        }),
                      ),
                    ),
                  ),
                ),
              ),
              Effect.andThen(
                unlessTitleWorkOver(
                  Effect.suspend(() =>
                    observesStationRows ? observeStationRows : observeAbsence(titleRows),
                  ),
                ),
              ),
            );
            if (
              observesStationRows ||
              titlePushes.length > 0 ||
              titleClears.length > 0 ||
              titleBookkeeping.size > 0 ||
              titleRows.length > 0
            )
              yield* settleTitles(titleDispatch);
            const tripRows = deliveryRows.filter(isTripRow);

            // One send for each recipient in turn, so no recipient's list starves another.
            const sendInTurn = (queues: Effect.Effect<void, SubscriptionStorageError>[][]) =>
              Effect.gen(function* () {
                const longest = Math.max(0, ...queues.map((queue) => queue.length));
                for (let turn = 0; turn < longest; turn += 1) {
                  for (const [index, queue] of queues.entries()) {
                    const send = queue[turn];
                    if (send === undefined || isTripRunOver || isPastTripStart()) continue;
                    if (tripRun?.failedRecipients.has(tripRecipients[index]!)) continue;
                    yield* send;
                  }
                }
              });
            const tripDispatch: TripDispatch = (run) =>
              Effect.gen(function* () {
                tripRun = run;
                isTripPhase = true;
                yield* sendInTurn(tripAlertSends).pipe(
                  Effect.andThen(sendInTurn(tripClearSends)),
                  Effect.catchTag("SubscriptionStorageError", () =>
                    // A spent query budget ends the sends; a later read repeats them.
                    Effect.sync(() => {
                      isTripRunOver = true;
                    }),
                  ),
                );
                const rows = [...tripBookkeeping.values()];
                if (rows.length > 0)
                  yield* repository.recordDeliveries(rows, now).pipe(
                    Effect.catchTag("SubscriptionStorageError", () =>
                      Effect.sync(() =>
                        logger.warn("AlertEvaluator: trip delivery bookkeeping not saved", {
                          agencyId: snapshot.agencyId,
                        }),
                      ),
                    ),
                  );
                if (tripRows.length > 0) yield* observeAbsence(tripRows);
              });
            const hasTripWork =
              tripRows.length > 0 ||
              tripBookkeeping.size > 0 ||
              tripAlertSends.some((queue) => queue.length > 0);
            const deferTrips = evaluationOptions.deferTripDispatch;
            if (hasTripWork) {
              if (deferTrips) deferTrips(tripDispatch);
              else yield* tripDispatch({ failedRecipients: new Set() });
            }

            const summary = {
              activeAlertsEvaluated: severeAlerts.length,
              subscriptionsChecked,
              activePushesSent,
              clearedPushesSent,
              expiredSubscriptionsPruned,
              rejectedSubscriptionsPruned,
            };
            emit({ stage: "complete", summary, elapsedMs: Date.now() - startedAt });
            return summary;
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                const event: EvaluationDiagnostic = {
                  stage: "failed",
                  agencyId: snapshot.agencyId,
                  evaluatedAt: now,
                  observedAt: Date.now(),
                };
                if (options.onDiagnostic) {
                  try {
                    options.onDiagnostic(event);
                  } catch {
                    logger.warn("AlertEvaluator: diagnostic observer failed");
                  }
                } else logger.warn("AlertEvaluator: diagnostic", event);
              }),
            ),
          ),
      });
    }),
  );
}
