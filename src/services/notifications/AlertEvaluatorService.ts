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
import { pushAgencyName, type PushAgency } from "~/domain/notifications/pushAgency";
import { anyRunsOn, closedDayName, closureEnd, dayAfter } from "~/domain/alerts/closureEnd";
import { isPartId } from "~/domain/alerts/datedSentences";
import {
  closedDayId,
  isRecordedClosure,
  recordedClosureDate,
  recordedClosureIdentity,
} from "~/domain/alerts/manifestClosures";
import { alertNamedRoutes, alertRunLines } from "~/domain/alerts/runLines";
import {
  alertDisplayStationReferences,
  alertStationKey,
  alertNamedStationReferences,
  namesStationInWords,
  closedStationCard,
  equipmentTitleClosures,
  routeWideRoutes,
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
  pushRouteName,
  stationBadgeName,
  type RouteNaming,
  type SeededShortName,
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
import {
  InvocationBudgetExceeded,
  type InvocationBudget,
} from "~/infrastructure/http/InvocationIo";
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
import {
  isRaisedIncidentKey,
  RAISED_HOLD_MS,
  RAISED_INCIDENT_SUFFIX,
} from "~/domain/notifications/raisedIncident";
import type { RouteRunsOn, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { matchAlertsForSubscribedRoute } from "~/domain/surface/surfaceAlerts";
import { logger } from "~/infrastructure/logging/logger";

const DELIVERY_CLAIM_LEASE_MS = 30_000;
// How long a closed day's row keeps its clock, which outlasts any run of days and weekly window.
const CLOSED_DAY_MEMORY = 45;
// Short enough that a notice returning each day pushes each time; a duplicate costs less.
const ABSENT_DELIVERY_RETIREMENT_MS = 60 * 60 * 1000;
// An unsent push waits longer: closing it loses the push rather than repeating one.
const OWED_PARTIAL_RETIREMENT_MS = 24 * 60 * 60 * 1000;

export function causedByInvocationBudgetExceeded(error: unknown): boolean {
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
  followsStationOn: (routeId: string) => boolean,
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
        (subscription.favouriteSurfaceRoutes.some(
          (favourite) => favourite.agencyId === agencyId && favourite.routeId === delivery.routeId,
        ) ||
          followsStationOn(delivery.routeId)))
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
  /** The feed repeats a notice once per route, so one push may name several routes. */
  readonly repeatsPerRoute?: boolean;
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
  /** Take over the rule-raised sends, to run after everything else every agency does. */
  readonly deferRaisedDispatch?: (dispatch: RaisedDispatch) => void;
  /** Every recipient is here for rule-raised rows alone, so only those rows may change. */
  readonly onlyRaisedRows?: boolean;
  /** Hold late pushes and all-clears until every agency has sent its current alerts. */
  readonly deferLatePass?: LatePasses;
  /** Route matching uses the same declared policy as alert interpretation. */
  readonly routeIdNormalization?: RouteIdNormalization;
  /** Rider-facing route labels, resolved as the service sheet resolves them. */
  readonly routeNaming?: RouteNaming;
  /** Words a route in push text only, where the manifest would leave its feed ID. */
  readonly seededShortName?: SeededShortName;
  /** Names agencies in push text only; it never throws, and an unknown one goes unnamed. */
  readonly agencyNaming?: (agencyId: string) => PushAgency | undefined;
  /** The map's line names by ID; a drawn name is the whole push target. */
  readonly drawnLineNames?: ReadonlyMap<string, string>;
  /** Places stations on lines and routes. Without it, every followed station counts. */
  readonly stationNetwork?: StationNetwork;
  /** The agency's date, given when its closed days push by date: any read may clear a past one. */
  readonly closedDayToday?: string;
  /** Closures the manifest records whose day is over, which any read may clear. */
  readonly endedClosures?: readonly NonNullable<AgencyAlert["incidentIdentity"]>[];
  /** The agency's date, which times the all-clear of a closed day its notices state. */
  readonly localDate?: string;
  /** The days each route runs, read only once a closure's all-clear is due. */
  readonly routeDays?: ScheduledStopLookup["routeDays"];
  /** Pays for a transit database read, which counts toward the run's own D1 limit. */
  readonly transitQueryBudget?: InvocationBudget;
  /** Each language reads a feed of its own, so one may lack a notice another still lists. */
  readonly hasLanguageFeeds?: boolean;
  /** Wall-clock time after which this run no longer owns evaluation and starts nothing. */
  readonly deadline?: number;
  /**
   * When the run's tick fired, before any wait to evaluate. A commute window open then
   * or at evaluation is open, and stored pushes age only up to then.
   */
  readonly tickedAt?: number;
}

export type StationNetwork = Pick<Schematic, "stations" | "stationIndex">;

/**
 * What one run's agencies share so no late push spends a query before every agency's
 * current alerts are sent.
 */
export interface LatePasses {
  /** Takes over an agency's late pushes, all-clears and bookkeeping write, in turn. */
  readonly defer: (pass: Effect.Effect<void, unknown>) => void;
  /** Queries held for a ledger write, which another agency's current push may take instead. */
  readonly lendableWrites: Set<() => boolean>;
  /**
   * The capacity of one send, held for the first agency with late work to send. Reads cannot
   * take it, so every agency's reads leave a late send what it needs; a current push may borrow it,
   * and the late passes release it before the first one starts.
   */
  readonly sendHold?: { isHeld: boolean; release?: () => void };
}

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

/**
 * One agency's rule-raised sends and ledger writes. They run beside the trip-only ones,
 * on the same terms, but a recipient's failure in one kind never reaches the other.
 */
export type RaisedDispatch = TripDispatch;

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

/** A rule-raised notice never shares a key with one that is severe without the rule. */
const raisedSuffix = (alert: AgencyAlert) => (alert.raisedFrom ? RAISED_INCIDENT_SUFFIX : "");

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
 *
 * A rule-raised notice never shares a key with one that is severe without the
 * rule, which would otherwise be read as already sent. Its content key also
 * covers the description, since the wording is what rated it.
 *
 * A notice with a Spanish copy is keyed by its `sharedText`, so its key is the same in
 * every language.
 */
function declaredIncidentKey(
  agencyId: string,
  { namespace, value }: NonNullable<AgencyAlert["incidentIdentity"]>,
): string {
  const canonical = JSON.stringify([agencyId.trim(), namespace.trim(), value.trim()]);
  return `v2-${cyrb53(canonical).toString(16)}`;
}

/** Which closed day a row was sent for, and whether the clock has ended it. */
function closedDayRows(snapshot: AgencySnapshot, today: string | undefined) {
  let dates: Map<string, string> | undefined;
  const dateOf = (row: Pick<AlertDeliveryRecord, "incidentKey">) => {
    if (today === undefined) return undefined;
    dates ??= new Map(
      Array.from({ length: CLOSED_DAY_MEMORY }, (_, ago) => {
        const date = dayAfter(today, -ago);
        return [declaredIncidentKey(snapshot.agencyId, recordedClosureIdentity(date)), date];
      }),
    );
    return dates.get(row.incidentKey);
  };
  const stated = new Set(
    snapshot.alerts.flatMap((alert) =>
      isRecordedClosure(alert) ? [alert.incidentIdentity!.value] : [],
    ),
  );
  /** The last of a row's own closed day and those known to follow it. */
  const lastDateOf = (row: AlertDeliveryRecord) => {
    let last = dateOf(row);
    if (last === undefined) return undefined;
    while (row.mergedAlertIds?.includes(closedDayId(dayAfter(last)))) last = dayAfter(last);
    return last;
  };
  return {
    dateOf,
    lastDateOf,
    todayKey: today && declaredIncidentKey(snapshot.agencyId, recordedClosureIdentity(today)),
    /** Ended once its day, and each closed day known to follow it, is over. */
    isEnded: (row: AlertDeliveryRecord) => {
      const last = lastDateOf(row);
      return last !== undefined && last < today!;
    },
    /** Notes the closed days stated right after a row's own, as a later read may miss them. */
    withRun: <Row extends Pick<AlertDeliveryRecord, "incidentKey" | "mergedAlertIds">>(
      row: Row,
      date: string,
    ): Row => {
      const ids = new Set(row.mergedAlertIds);
      const known = ids.size;
      for (let next = dayAfter(date); stated.has(next); next = dayAfter(next))
        if (ids.size < MERGED_ALERT_ID_LIMIT) ids.add(closedDayId(next));
      return ids.size === known ? row : { ...row, mergedAlertIds: [...ids] };
    },
  };
}

export function incidentKeyForAlert(agencyId: string, alert: AgencyAlert): string {
  if (alert.incidentIdentity) {
    const declared = declaredIncidentKey(agencyId, alert.incidentIdentity);
    return `${declared}${raisedSuffix(alert)}${tripSuffix(alert)}`;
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
  const wording = alert.sharedText ?? alert;
  const canonical = JSON.stringify([
    agencyId.trim(),
    alert.kind,
    alert.severity,
    lines,
    routes,
    stations,
    normalizeIncidentText(wording.title),
    ...(alert.raisedFrom ? [normalizeIncidentText(wording.description)] : []),
  ]);
  return `v1-${cyrb53(canonical).toString(16)}${raisedSuffix(alert)}${tripSuffix(alert)}`;
}

/** The keys this notice's push has for riders of its other languages. */
const otherIncidentKeys = (agencyId: string, alert: AgencyAlert): readonly string[] =>
  (alert.otherWordings ?? []).map((wording) =>
    incidentKeyForAlert(agencyId, { ...alert, description: undefined, ...wording }),
  );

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

/**
 * Checks if an alert matches a user's subscription preferences.
 */
export function doesAlertMatchSubscription(
  published: AgencyAlert,
  sub: PushSubscriptionRecord,
  agencyId: string,
  routeIdNormalization?: RouteIdNormalization,
  naming?: RouteNaming,
  drawnLineNames?: ReadonlyMap<string, string>,
): AlertMatchResult {
  // Every language's copy reaches the same riders.
  const alert = published.sharedText ? { ...published, ...published.sharedText } : published;
  const lineId = alertRunLines(alert).find((id) =>
    sub.favouriteLines.some(
      (favourite) => favourite.agencyId === agencyId && favourite.lineId === id,
    ),
  );
  const firstAffectedLineId = alert.affectedLineIds?.[0];

  const followsAgency = () =>
    [sub.favouriteLines, sub.favouriteStations, sub.favouriteSurfaceRoutes].some((favourites) =>
      favourites.some((favourite) => favourite.agencyId === agencyId),
    );
  // Every favourite here is affected, so no single line or route names the push.
  if (isSevereNetworkDisruption(alert)) return { matches: followsAgency() };

  // 1. Line match
  if (lineId) {
    return { matches: true, lineId };
  }

  const spanMatch = (favourites: PushSubscriptionRecord["favouriteStations"]) =>
    matchSpanStations(alert, sub, favourites, {
      agencyId,
      routeIdNormalization,
      naming,
      drawnLineNames,
    });
  // A station a notice naming no route names is recorded under the line its span runs along there.
  const namedMatch = (
    favourite: PushSubscriptionRecord["favouriteStations"][number],
  ): AlertMatchResult =>
    (alertNamedRoutes(alert).length === 0 ? spanMatch([favourite]) : undefined) ?? {
      matches: true,
      lineId: firstAffectedLineId,
    };

  // 2. Match station references or explicit station mentions in prose.
  if (sub.favouriteStations.length > 0) {
    const stationReferences = alertNamedStationReferences(alert);
    for (const favourite of sub.favouriteStations) {
      if (favourite.agencyId !== agencyId) continue;
      if (
        stationReferences.some((station) => station.stationName === favourite.stationName) ||
        namesStationInWords(alert, favourite.stationName)
      ) {
        return namedMatch(favourite);
      }
    }
  }

  // 3. Stations a span only runs through, ahead of routes the span may not run along there.
  const through = spanMatch(
    sub.favouriteStations.filter((favourite) => favourite.agencyId === agencyId),
  );
  if (through) return through;

  // 4. Surface route match, or a route a span naming none runs along
  if (sub.favouriteSurfaceRoutes.length > 0) {
    const runRoutes = spanOnlyRoutes(alert);
    for (const favourite of sub.favouriteSurfaceRoutes) {
      if (favourite.agencyId !== agencyId) continue;
      if (
        runRoutes.some(
          (id) =>
            canonicalAlertRouteId(id, naming) === canonicalAlertRouteId(favourite.routeId, naming),
        )
      ) {
        return { matches: true, routeId: favourite.routeId };
      }
      const matched = matchAlertsForSubscribedRoute(
        favourite.routeId,
        [alert],
        routeIdNormalization,
        naming?.alertInterpretation?.routeLineMap,
      );
      if (matched.length > 0) {
        return { matches: true, routeId: favourite.routeId };
      }
    }
  }

  // 5. Any favourite may be the line it couldn't place.
  return { matches: hasUnknownLines(alert) && isCurrentDisruption(alert) && followsAgency() };
}

/**
 * Followers of stations a span runs through, recorded under a surface route they follow that
 * runs along it there, else under the line or route the span itself runs along.
 */
function matchSpanStations(
  alert: AgencyAlert,
  sub: PushSubscriptionRecord,
  favourites: PushSubscriptionRecord["favouriteStations"],
  {
    agencyId,
    routeIdNormalization,
    naming,
    drawnLineNames,
  }: {
    readonly agencyId: string;
    readonly routeIdNormalization: RouteIdNormalization | undefined;
    readonly naming: RouteNaming | undefined;
    readonly drawnLineNames: ReadonlyMap<string, string> | undefined;
  },
): AlertMatchResult | undefined {
  const through = favourites.flatMap(({ stationName }) => {
    const scopes = (alert.copyStationScopes ?? []).filter(
      (scope) => scope.span && scope.station.stationName === stationName,
    );
    return scopes.length > 0 ? [scopes.flatMap((scope) => scope.routeIds ?? [])] : [];
  });
  if (through.length === 0) return undefined;
  const along = through.flat();
  const isAlong = (routes: readonly string[], id: string) => {
    const key = canonicalAlertRouteId(id, naming);
    return routes.some((route) => route === id || canonicalAlertRouteId(route, naming) === key);
  };
  const named = alertNamedRoutes(alert);
  const followed = sub.favouriteSurfaceRoutes.find(
    (favourite) =>
      favourite.agencyId === agencyId &&
      (named.length === 0
        ? along.includes(favourite.routeId)
        : isAlong(along, favourite.routeId) &&
          matchAlertsForSubscribedRoute(favourite.routeId, [alert], routeIdNormalization).length >
            0),
  );
  if (followed) return { matches: true, routeId: followed.routeId };
  const first = through.find((routes) => routes.length > 0) ?? [];
  if (named.length === 0) {
    const [target] = first;
    if (!target) return { matches: true };
    return drawnLineNames?.has(target) === false
      ? { matches: true, routeId: target }
      : { matches: true, lineId: target };
  }
  const lineId = alert.affectedLineIds?.find((id) => isAlong(first, id));
  if (lineId) return { matches: true, lineId };
  const routeId = named.find((id) => isAlong(first, id));
  return routeId ? { matches: true, routeId } : { matches: true };
}

/** The lines and routes each reading of a notice leaves unbounded by a stop. */
function routeWideReadings(alert: AgencyAlert, naming: RouteNaming | undefined) {
  return [alert, ...(alert.severeCopies ?? [])].map((reading) => {
    const wide = new Set(
      // Trips-only notices reach a station follow only by name, and a title naming one
      // station's equipment pushes only as that station's card reads.
      reading.scope === "trip" || reading.copyStationScopes?.some((scope) => scope.equipmentTitle)
        ? []
        : routeWideRoutes(reading).flatMap((id) => [id, canonicalAlertRouteId(id, naming)]),
    );
    return {
      lineIds: (reading.affectedLineIds ?? []).filter((id) => wide.has(id)),
      routeIds: (reading.affectedRouteIds ?? []).filter((id) => wide.has(id)),
    };
  });
}

/**
 * A rider's match on a notice: by a favourite it names, else by a followed station that one
 * of its route-wide lines or routes serves, recorded under that line or route.
 */
function matchRiderAlert(
  alert: AgencyAlert,
  sub: PushSubscriptionRecord,
  agencyId: string,
  routeIdNormalization: RouteIdNormalization | undefined,
  naming: RouteNaming | undefined,
  placement: () => ReturnType<typeof placeStations>,
  drawnLineNames: ReadonlyMap<string, string> | undefined,
): AlertMatchResult {
  const named = doesAlertMatchSubscription(
    alert,
    sub,
    agencyId,
    routeIdNormalization,
    naming,
    drawnLineNames,
  );
  if (named.matches) return named;
  const followed = sub.favouriteStations.filter((favourite) => favourite.agencyId === agencyId);
  if (followed.length === 0) return named;
  const readings = routeWideReadings(alert, naming);
  const serving = (ids: readonly string[]) =>
    ids.find((id) => followed.some(({ stationName }) => placement().serves(stationName, id)));
  const lineId = serving(readings.flatMap((reading) => reading.lineIds));
  if (lineId) return { matches: true, lineId };
  const routeId = serving(readings.flatMap((reading) => reading.routeIds));
  return routeId ? { matches: true, routeId } : named;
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

/** The upstream ID a row was sent under, which a station, rule-raised or debt row's own ID wraps. */
function rowNoticeId(row: Pick<AlertDeliveryRecord, "alertId" | "incidentKey">): string {
  if (isTitleRow(row)) return row.alertId.slice(TITLE_ROW_PREFIX.length);
  if (isRaisedRow(row)) return row.alertId.slice(RAISED_ROW_PREFIX.length);
  return isTargetDebt(row)
    ? row.alertId.slice(row.alertId.indexOf("\u001f", TARGET_DEBT_PREFIX.length) + 1)
    : row.alertId;
}

/**
 * A rule-raised push is additive: its row and incident key are its own, so it never
 * replaces, suppresses, holds or answers for another push's row.
 */
const RAISED_ROW_PREFIX = "raised:";
/** A station can be served by a hundred routes, and a push title shows few. */
const MAX_NAMED_TARGETS = 6;

const listTargets = (names: readonly string[]) =>
  names.slice(0, MAX_NAMED_TARGETS).join(", ") + (names.length > MAX_NAMED_TARGETS ? "…" : "");

/** One row whose all-clear is due, with the words it ends in. */
interface AllClear {
  readonly row: AlertDeliveryRecord;
  readonly target: string;
  readonly label: string;
  readonly title: string;
  readonly body: string;
  readonly date: string;
  readonly tagKey: string;
}

/** One notice a push tells a rider of, with the row that records it. */
interface PushCopy {
  readonly rowId: string;
  readonly alert: AgencyAlert | undefined;
  readonly match: AlertMatchResult;
  readonly incidentKey: string;
}

const rowIdOf = ({ id, raisedFrom }: AgencyAlert): string =>
  `${raisedFrom ? RAISED_ROW_PREFIX : ""}${id}`;

/** Whether two notices from a publisher that repeats them per route are one, listed twice. */
const isSameNotice = (one: AgencyAlert, other: AgencyAlert): boolean =>
  one !== other &&
  one.scope !== "trip" &&
  other.scope !== "trip" &&
  one.title === other.title &&
  one.description === other.description &&
  (one.raisedFrom === undefined) === (other.raisedFrom === undefined);

// The key marks the row: an upstream ID could start with the prefix, a hash key never marks so.
const isRaisedRow = ({ incidentKey }: Pick<AlertDeliveryRecord, "incidentKey">) =>
  isRaisedIncidentKey(incidentKey);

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
  matchRider: (alert: AgencyAlert) => AlertMatchResult,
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
    const match = matchRider(alert);
    if (!match.matches) continue;
    if (hasUnknownLines(alert)) return true;
    if (delivery.lineId) {
      const lineId = normalizeIncidentId(delivery.lineId);
      if (
        alertRunLines(alert).some((candidate) => normalizeIncidentId(candidate) === lineId) ||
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

/** The routes a notice names, and those a span naming none runs along, as a row may record. */
function alertRunRoutes(alert: AgencyAlert): readonly string[] {
  return [...(alert.affectedRouteIds ?? []), ...spanOnlyRoutes(alert)];
}

/** The ids a span naming no route runs along, which are not lines the notice names. */
function spanOnlyRoutes(alert: AgencyAlert): readonly string[] {
  return alertRunLines(alert).filter((id) => !alert.affectedLineIds?.includes(id));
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
  naming?: RouteNaming,
): boolean {
  // A severe network suspension silences rows earlier, so this covers a held notice.
  if ((alert.scope === "network" || hasUnknownLines(alert)) && alert.kind !== "accessibility")
    return true;
  const names = (ids: readonly string[] | undefined, id: string) =>
    ids?.some((candidate) => normalizeIncidentId(candidate) === normalizeIncidentId(id)) === true;
  if (lineId) return names(alertRunLines(alert), lineId);
  if (!routeId) return false;
  // A span's routes are canonical, and the row keeps the route as the rider follows it.
  const canonical = canonicalAlertRouteId(routeId, naming);
  if (
    names(alertRunRoutes(alert), routeId) ||
    alertRunRoutes(alert).some((id) => canonicalAlertRouteId(id, naming) === canonical)
  ) {
    return true;
  }
  // A held notice may be upcoming, which the route matcher would otherwise skip.
  const current: AgencyAlert = {
    ...alert,
    lifecycle: "active",
    kind: alert.kind === "upcoming" ? "information" : alert.kind,
  };
  return matchAlertsForSubscribedRoute(routeId, [current], routeIdNormalization).length > 0;
}

/** A notice that some line has no service, without a line it matches, may reach any target. */
const hasUnknownLines = (alert: AgencyAlert) => alert.hasUnknownLines === true;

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
  naming: RouteNaming | undefined,
  anyLineAtStation: boolean,
  matchRider: (alert: AgencyAlert) => AlertMatchResult,
): boolean {
  // A permanent reminder says nothing about whether the incident being cleared continues.
  if (alert.standing || !isCurrentDisruption(alert)) return false;
  const matches = (rider: PushSubscriptionRecord) =>
    doesAlertMatchSubscription(alert, rider, agencyId, routeIdNormalization).matches;
  // A row with no target may stand for any of the rider's favourites.
  if (!delivery.lineId && !delivery.routeId) return matchRider(alert).matches;
  return (
    isUnplacedTripNotice(alert) ||
    alertReachesTarget(alert, delivery, routeIdNormalization, naming) ||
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
  // Entries sharing a station ID are one station, whatever each is named.
  const idsOf = (stationName: string): ReadonlySet<string> => {
    const nameKey = alertStationKey(stationName);
    return new Set(stations.filter((s) => s.nameKey === nameKey).map((s) => s.id));
  };
  const routesByName = new Map<string, ReadonlySet<string>>();
  const routesAt = (stationName: string) => {
    let routes = routesByName.get(stationName);
    if (!routes) {
      const ids = idsOf(stationName);
      routes = new Set(stations.flatMap((s) => (ids.has(s.id) ? [...s.routes] : [])));
      routesByName.set(stationName, routes);
    }
    return routes;
  };
  return {
    on,
    idsOf,
    /** True only when the station data lists the line or route, or its mapped line, there. */
    serves: (stationName: string, target: string) => {
      const routes = routesAt(stationName);
      return routes.has(routeKey(target)) || routes.has(mappedKey(target));
    },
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
 * The followed stations a row speaks for: every one, unless its line or route is itself a
 * favourite, which rules out a station the data lists apart from it.
 */
function stationsSpokenFor(
  { lineId, routeId }: AlertDeliveryRecord,
  subscription: PushSubscriptionRecord,
  agencyId: string,
  placement: ReturnType<typeof placeStations>,
) {
  const target = lineId || routeId;
  const favourites = lineId
    ? subscription.favouriteLines.flatMap((f) => (f.agencyId === agencyId ? [f.lineId] : []))
    : subscription.favouriteSurfaceRoutes.flatMap((f) =>
        f.agencyId === agencyId ? [f.routeId] : [],
      );
  // A line row from a station favourite records only the first line its station notice named.
  const favouriteTarget =
    target && favourites.some((id) => normalizeIncidentId(id) === normalizeIncidentId(target))
      ? target
      : undefined;
  const followed = subscription.favouriteStations.filter(
    (favourite) =>
      favourite.agencyId === agencyId &&
      (!favouriteTarget || placement.mayServe(favourite.stationName, favouriteTarget, !lineId)),
  );
  return { favouriteTarget, followed };
}

/**
 * Matches notices reaching a station that a row's all-clear speaks for: any station on its
 * line or route, and each followed station it speaks for. A row with no target speaks
 * for every favourite.
 */
function stationReachFor(
  delivery: AlertDeliveryRecord,
  subscription: PushSubscriptionRecord,
  agencyId: string,
  placement: ReturnType<typeof placeStations>,
): (alert: AgencyAlert) => boolean {
  const { lineId, routeId } = delivery;
  const lines = subscription.favouriteLines.flatMap((favourite) =>
    favourite.agencyId === agencyId ? [favourite.lineId] : [],
  );
  const routes = subscription.favouriteSurfaceRoutes.flatMap((favourite) =>
    favourite.agencyId === agencyId ? [favourite.routeId] : [],
  );
  const target = lineId || routeId;
  const { favouriteTarget, followed } = stationsSpokenFor(
    delivery,
    subscription,
    agencyId,
    placement,
  );
  // A station follower's row names its line or route as a favourite's does, except a title
  // row, which only speaks for its card.
  const spoken = favouriteTarget ?? (isTitleRow(delivery) ? undefined : target);
  const covered = (target ? (spoken ? [spoken] : []) : [...lines, ...routes]).flatMap(placement.on);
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

/** Every listed notice, under its own ID and under each ID merged or folded into it. */
function listedAlertsById(
  alerts: readonly AgencyAlert[],
): ReadonlyMap<string, readonly AgencyAlert[]> {
  const listed = new Map<string, AgencyAlert[]>();
  for (const alert of alerts) {
    for (const id of [alert.id, ...(alert.mergedAlertIds ?? []), ...(alert.copyIds ?? [])]) {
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
 * that absorbed it, and severe notices carrying the same incident. A notice folded from
 * per-stop copies adds only its own ID, which stands for them all and never fills the row.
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
      ...merged.filter((id) => isRowMark(id) || listed.has(id)),
      ...merged.filter((id) => !isRowMark(id) && !listed.has(id)),
    ].slice(0, MERGED_ALERT_ID_LIMIT);
    const current = new Set(delivery.mergedAlertIds);
    if (merged.length === current.size && merged.every((id) => current.has(id))) return delivery;
  }
  return { ...delivery, mergedAlertIds: merged };
}

/** Kept among a row's merged IDs: the closed day its notice stated, for its all-clear to name. */
const CLOSED_DAY_MARK = "closed-day:";
const isClosedDayMark = (id: string) => id.startsWith(CLOSED_DAY_MARK);
const markedClosedDay = ({ mergedAlertIds }: AlertDeliveryRecord) =>
  mergedAlertIds?.find(isClosedDayMark)?.slice(CLOSED_DAY_MARK.length);
const withClosedDayMark = (
  row: AlertDeliveryClaimOutcome,
  closedDay: string | undefined,
): AlertDeliveryClaimOutcome =>
  closedDay
    ? { ...row, mergedAlertIds: [`${CLOSED_DAY_MARK}${closedDay}`, ...(row.mergedAlertIds ?? [])] }
    : row;

/** Kept among a row's merged IDs: the key its push went out under, before a language change. */
const SENT_AS_MARK = "sent-as:";
const sentAsMark = (row: Pick<AlertDeliveryRecord, "incidentKey">) =>
  `${SENT_AS_MARK}${row.incidentKey}=`;
/** A later push merges the row's marks, so one speaks only for the key it was made for. */
const sentKeyOf = (row: AlertDeliveryRecord): string | undefined => {
  const mark = sentAsMark(row);
  return row.mergedAlertIds?.find((id) => id.startsWith(mark))?.slice(mark.length);
};
/** The same push, known by its notice's key in the rider's new language. */
function inNewLanguage(row: AlertDeliveryRecord, incidentKey: string): AlertDeliveryRecord {
  const moved = { ...row, incidentKey };
  const kept = (row.mergedAlertIds ?? []).filter((id) => !id.startsWith(SENT_AS_MARK));
  const sentKey = sentKeyOf(row) ?? row.incidentKey;
  return { ...moved, mergedAlertIds: [`${sentAsMark(moved)}${sentKey}`, ...kept] };
}
const isRowMark = (id: string) => isClosedDayMark(id) || id.startsWith(SENT_AS_MARK);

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
    if (isRowMark(id)) return true;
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
  const statedIds = new Set(current.filter((alert) => !alert.raisedFrom).map(({ id }) => id));
  return deliveries.flatMap((delivery): DeliveryAbsenceUpdate[] => {
    if (delivery.status !== "active_sent") return [];
    const { absentSince } = delivery;
    if (
      !isPartialRead ||
      keys.has(delivery.incidentKey) ||
      rowAlertIds(delivery).some((id) => (isRaisedRow(delivery) ? ids : statedIds).has(id))
    )
      return absentSince === undefined ? [] : [{ delivery, change: "present" }];
    if (absentSince === undefined) return [{ delivery, change: "missing" }];
    return now - absentSince >= ABSENT_DELIVERY_RETIREMENT_MS
      ? [{ delivery, change: "retire" }]
      : [];
  });
}

/** A failed evaluation reports only that it failed. */
function reportFailure(
  options: { readonly onDiagnostic?: (event: EvaluationDiagnostic) => void },
  snapshot: AgencySnapshot,
  now: number,
): void {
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
                .filter((target) => target.agencyId === agencyId && !target.isStationRows)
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
        ) => {
          const incidentKeys = new WeakMap<AgencyAlert, string>();
          const keyOf = (alert: AgencyAlert) => {
            let key = incidentKeys.get(alert);
            if (key === undefined)
              incidentKeys.set(alert, (key = incidentKeyForAlert(snapshot.agencyId, alert)));
            return key;
          };
          return Effect.gen(function* () {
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
            const closedDays = closedDayRows(snapshot, evaluationOptions.closedDayToday);
            const endedClosureDates = new Map(
              (evaluationOptions.endedClosures ?? []).map((incidentIdentity) => [
                declaredIncidentKey(snapshot.agencyId, incidentIdentity),
                recordedClosureDate(incidentIdentity),
              ]),
            );
            // A whole closed day also waits for the closed days known to follow it.
            const isEndedClosure = (row: AlertDeliveryRecord) =>
              closedDays.dateOf(row) === undefined
                ? endedClosureDates.has(row.incidentKey)
                : closedDays.isEnded(row);
            // Read only once a closure's all-clear is due, and once for every recipient.
            const { routeDays } = evaluationOptions;
            const loadRouteDays = routeDays
              ? yield* Effect.cached(
                  Effect.suspend(routeDays).pipe(
                    Effect.catch((cause) =>
                      Effect.sync(() => {
                        logger.warn("AlertEvaluator: service days not read", {
                          agencyId: snapshot.agencyId,
                          err: String(cause),
                        });
                        return "failed" as const;
                      }),
                    ),
                  ),
                )
              : Effect.succeed("missing" as const);
            // An empty board from a source that must never be empty proves no end.
            const hasEmptySource = snapshot.emptyBoard === true && snapshot.freshness !== "live";
            const isEmptyBoard = hasEmptySource && snapshot.alerts.length === 0;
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
                      isPartialRead && a.partialSourceOnly && !isRecordedClosure(a)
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
                  deliveryAbsenceUpdates(
                    // Their all-clear comes from the clock, whatever the sources still list.
                    deliveries.filter(
                      (row) => closedDays.dateOf(row) === undefined && !isEndedClosure(row),
                    ),
                    snapshot,
                    isPartialRead,
                    now,
                  ),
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
            // Rule-raised pushes are extra, so their reads, sends and writes wait for all other
            // work, and for the same cutoff as trip-only sends.
            const settleRaised = (work: Effect.Effect<void>) => {
              const defer = evaluationOptions.deferRaisedDispatch;
              return defer
                ? Effect.sync(() => defer((run) => (run.isOver?.() ? Effect.void : work)))
                : work;
            };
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
                        (target) => target.agencyId === snapshot.agencyId && !target.isStationRows,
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
            // Nothing recovers beside an empty board, but a notice published again is new,
            // so a delivered row whose incident is not listed severe is held like any row
            // whose incident has left the feed.
            const holdForEmptySource = (
              row: AlertDeliveryRecord,
              severeKeys: ReadonlySet<string>,
            ): AlertDeliveryRecord =>
              hasEmptySource &&
              row.status === "active_sent" &&
              row.lapsedSince === undefined &&
              !isTitleRow(row) &&
              !severeKeys.has(row.incidentKey)
                ? { ...row, lapsedSince: now }
                : row;
            const mayClearClosure =
              isPartialRead &&
              closedDays.todayKey !== undefined &&
              (yield* findOutstandingIds).size > 0;
            // With nothing to send, holding is all an empty board asks.
            if (
              !mayClearClosure &&
              (isEmptyBoard || (hasEmptySource && severeAlerts.length === 0 && !mayOweLatePush))
            ) {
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
                // A later complete read may no longer show a merge listed now.
                const listed = listedAlertsById(snapshot.alerts);
                const changed = stored.flatMap((row) => {
                  const widened =
                    row.status === "active_sent" && !isTitleRow(row)
                      ? trackMergedIds(row, listed, new Map(), now, false)
                      : row;
                  const held = holdForEmptySource(widened, new Set());
                  return held === row ? [] : [held];
                });
                if (changed.length > 0) yield* repository.recordDeliveries(changed, now);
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
              if (observesStationRows) yield* settleTitles(unlessTitleWorkOver(observeStationRows));
              return completeUnevaluated();
            }
            // With nothing to send, only rows that may retire, or that a merged notice
            // may widen, still need this read.
            if (!mayClearClosure && isPartialRead && severeAlerts.length === 0 && !mayOweLatePush) {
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
                // Debts and rule-raised rows are each read apart, and a read held only for one
                // kind changes no other.
                const observe = (isOfKind: (row: AlertDeliveryRecord) => boolean) =>
                  Effect.gen(function* () {
                    const widened = grown.filter(isOfKind);
                    if (widened.length > 0) yield* repository.recordDeliveries(widened, now);
                    yield* observeAbsence(rows.filter(isOfKind));
                  }).pipe(Effect.catchTag("SubscriptionStorageError", warnUnread));
                const isOther = (row: AlertDeliveryRecord) =>
                  !isTargetDebt(row) && !isRaisedRow(row);
                if (!evaluationOptions.onlyTargetDebts && !evaluationOptions.onlyRaisedRows)
                  yield* observe(isOther);
                if (!evaluationOptions.onlyRaisedRows && rows.some(isTargetDebt))
                  yield* settleDebt(observe(isTargetDebt), "write");
                if (!evaluationOptions.onlyTargetDebts && rows.some(isRaisedRow))
                  yield* settleRaised(observe(isRaisedRow));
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
            const storedRows =
              orderedSubscriptions.length === 0
                ? []
                : yield* repository.getDeliveriesForSubscriptions(
                    snapshot.agencyId,
                    orderedSubscriptions.map((subscription) => subscription.id),
                  );
            // Work held for one kind of row reads, sends and writes that kind alone.
            const deliveryRows = evaluationOptions.onlyRaisedRows
              ? storedRows.filter(isRaisedRow)
              : evaluationOptions.onlyTargetDebts
                ? storedRows.filter(isTargetDebt)
                : storedRows;
            const severeByKey = new Map<string, AgencyAlert[]>();
            /** This language's key for a push sent in another of the notice's languages. */
            const translatedKeys = new Map<string, string>();
            for (const alert of severeAlerts) {
              const key = keyOf(alert);
              for (const other of otherIncidentKeys(snapshot.agencyId, alert)) {
                translatedKeys.set(other, key);
                translatedKeys.set(titleIncidentKey(other), titleIncidentKey(key));
              }
              for (const each of [key, titleIncidentKey(key)])
                severeByKey.set(each, [...(severeByKey.get(each) ?? []), alert]);
            }
            const titleClosures = equipmentTitleClosures(
              snapshot.alerts,
              evaluationOptions.stationNetwork?.stations ?? [],
              evaluationOptions.stationNetwork?.stationIndex,
              evaluationOptions.routeNaming,
            );
            // Only the clock ends a day stated as closed, even when its notice is gone.
            const currentSevereIncidentKeys = new Set(severeByKey.keys());
            if (closedDays.todayKey) currentSevereIncidentKeys.add(closedDays.todayKey);
            const closuresById = new Map(
              severeAlerts.filter(isRecordedClosure).map((alert) => [alert.id, alert]),
            );
            const listedAlerts = listedAlertsById(snapshot.alerts);

            // Released, owed and widened rows, saved in one query after dispatch so no
            // recipient's push waits on them. A later direct write of a row replaces it.
            // Title, trip-only and rule-raised rows are saved apart, after their own sends.
            const bookkeeping = new Map<string, AlertDeliveryRecord>();
            const titleBookkeeping = new Map<string, AlertDeliveryRecord>();
            const tripBookkeeping = new Map<string, AlertDeliveryRecord>();
            const raisedBookkeeping = new Map<string, AlertDeliveryRecord>();
            const bookkeepingKey = (row: AlertDeliveryRecord) =>
              JSON.stringify([row.subscriptionId, row.alertId]);
            const isTripRow = (row: AlertDeliveryRecord) => isTripIncidentKey(row.incidentKey);
            const ledgerFor = (row: AlertDeliveryRecord) =>
              isTitleRow(row)
                ? titleBookkeeping
                : isTripRow(row)
                  ? tripBookkeeping
                  : isRaisedRow(row)
                    ? raisedBookkeeping
                    : bookkeeping;
            const saveLater = (row: AlertDeliveryRecord) =>
              ledgerFor(row).set(bookkeepingKey(row), row);
            // A closed row may sit in any apart-ledger, or the main one.
            const forget = (row: AlertDeliveryRecord) => {
              bookkeeping.delete(bookkeepingKey(row));
              titleBookkeeping.delete(bookkeepingKey(row));
              tripBookkeeping.delete(bookkeepingKey(row));
              raisedBookkeeping.delete(bookkeepingKey(row));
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
              // A push sent today for this notice, before its day named it, told the rider.
              const closure = closuresById.get(stored.alertId);
              if (
                closure &&
                stored.status === "active_sent" &&
                stored.deliveredAt >= closure.startsAt &&
                closedDays.dateOf(stored) === undefined
              )
                delivery = {
                  ...stored,
                  incidentKey: keyOf(closure),
                };
              const closedDate =
                stored.status === "active_sent" ? closedDays.dateOf(delivery) : undefined;
              // The clock ends a closed day in every language, so its row follows the rider's.
              const riderLocale = localeById.get(stored.subscriptionId);
              const isClosureRow =
                closedDate !== undefined ||
                endedClosureDates.has(delivery.incidentKey) ||
                severeByKey.get(delivery.incidentKey)?.some(isRecordedClosure) === true;
              if (
                stored.status === "active_sent" &&
                isClosureRow &&
                riderLocale &&
                normalizeLocale(stored.locale) !== riderLocale
              )
                delivery = { ...delivery, locale: riderLocale };
              if (closedDate !== undefined) {
                delivery = closedDays.withRun(delivery, closedDate);
                if (delivery !== stored) saveLater(delivery);
              } else if (stored.status === "active_sent") {
                // Another language's notice can share an incident key without being the same
                // one, so only the rider's own language widens a row by key.
                const ownLocale =
                  normalizeLocale(stored.locale) === localeById.get(stored.subscriptionId);
                const translatedKey = translatedKeys.get(stored.incidentKey);
                if (!ownLocale && translatedKey && !severeByKey.has(stored.incidentKey))
                  delivery = inNewLanguage(stored, translatedKey);
                delivery = trackMergedIds(
                  delivery,
                  listedAlerts,
                  ownLocale ? severeByKey : new Map(),
                  now,
                  // Another language's feed may not reuse IDs, so only its own can drop one.
                  ownLocale && !isPartialRead,
                );
                delivery = holdForEmptySource(delivery, currentSevereIncidentKeys);
                if (delivery !== stored) saveLater(delivery);
              }
              const rows = deliveriesBySubscription.get(delivery.subscriptionId) ?? [];
              rows.push(delivery);
              deliveriesBySubscription.set(delivery.subscriptionId, rows);
            }

            let stationPlacement: ReturnType<typeof placeStations> | undefined;
            const placement = () =>
              (stationPlacement ??= placeStations(
                evaluationOptions.stationNetwork,
                evaluationOptions.routeIdNormalization,
                evaluationOptions.routeNaming?.alertInterpretation?.routeLineMap,
              ));
            const closedStations = new Map<string, boolean>();
            const isClosedStation = (name: string) => {
              let closed = closedStations.get(name);
              if (closed === undefined) {
                const network = evaluationOptions.stationNetwork;
                const ids = placement().idsOf(name);
                closed = (network?.stations ?? []).some(
                  (station) =>
                    ids.has(station.id) &&
                    closedStationCard(
                      snapshot.alerts,
                      station,
                      network?.stationIndex,
                      evaluationOptions.routeNaming,
                    ) !== undefined,
                );
                closedStations.set(name, closed);
              }
              return closed;
            };
            // Each pass over a recipient asks again, and a storm suspends hundreds of routes.
            const riderMatches = new WeakMap<
              PushSubscriptionRecord,
              Map<AgencyAlert, AlertMatchResult>
            >();
            const matchRider = (alert: AgencyAlert, sub: PushSubscriptionRecord) => {
              let matches = riderMatches.get(sub);
              if (!matches) riderMatches.set(sub, (matches = new Map()));
              let match = matches.get(alert);
              if (!match) {
                match = matchRiderAlert(
                  alert,
                  sub,
                  snapshot.agencyId,
                  evaluationOptions.routeIdNormalization,
                  evaluationOptions.routeNaming,
                  placement,
                  evaluationOptions.drawnLineNames,
                );
                matches.set(alert, match);
              }
              return match;
            };
            /** The days a row's line or route runs, or any favourite when it names neither. */
            const runsOnFor = (
              { lineId, routeId }: AlertDeliveryRecord,
              sub: PushSubscriptionRecord,
              days: ReadonlyMap<string, RouteRunsOn>,
            ): RouteRunsOn => {
              const naming = evaluationOptions.routeNaming;
              const keyOf = (id: string) => normalizeIncidentId(canonicalAlertRouteId(id, naming));
              const daysOf = (isWanted: (id: string) => boolean) =>
                anyRunsOn([...days].flatMap(([id, runsOn]) => (isWanted(id) ? [runsOn] : [])));
              const ofRoute = (wanted: string) =>
                daysOf((id) => id === wanted || keyOf(id) === keyOf(wanted));
              const target = lineId || routeId;
              if (target) return ofRoute(target);
              const here = <Favourite extends { readonly agencyId: string }>(
                favourites: readonly Favourite[],
              ) => favourites.filter(({ agencyId }) => agencyId === snapshot.agencyId);
              return anyRunsOn([
                ...here(sub.favouriteLines).map((favourite) => ofRoute(favourite.lineId)),
                ...here(sub.favouriteSurfaceRoutes).map((favourite) => ofRoute(favourite.routeId)),
                ...here(sub.favouriteStations).map(({ stationName }) =>
                  daysOf((id) => placement().serves(stationName, id)),
                ),
              ]);
            };
            // A route row may come from a followed station, so one on the route keeps it.
            const isStillFollowed = (row: AlertDeliveryRecord, sub: PushSubscriptionRecord) =>
              subscriptionStillFavouritesDeliveryTarget(
                row,
                sub,
                snapshot.agencyId,
                (routeId) =>
                  evaluationOptions.stationNetwork !== undefined &&
                  sub.favouriteStations.some(
                    ({ agencyId, stationName }) =>
                      agencyId === snapshot.agencyId &&
                      (placement().serves(stationName, routeId) ||
                        placement().mayServe(stationName, routeId, true)),
                  ),
              );
            // Closures no severe notice shows to route matching: a merged copy's own reading,
            // or a severe equipment notice, which that matching skips. A row that is severe
            // without any rule raise reads a raised notice, or a raised copy, as no longer
            // severe; the raise only delays its all-clear. A raised row reads all.
            const evidenceOf = (alerts: readonly AgencyAlert[], includeRaisedCopies: boolean) => {
              const unshownClosures: readonly AgencyAlert[] = [
                ...snapshot.alerts.flatMap((alert) =>
                  (alert.severeCopies ?? [])
                    .filter((copy) => includeRaisedCopies || !copy.raisedFrom)
                    .map((copy): AgencyAlert => ({
                      id: alert.id,
                      startsAt: alert.startsAt,
                      updatedAt: alert.updatedAt,
                      severity: "severe",
                      lifecycle: "active",
                      ...copy,
                    })),
                ),
                ...alerts.filter((alert) => alert.kind === "accessibility"),
              ].map((alert) =>
                alert.kind === "accessibility" ? { ...alert, kind: "information" } : alert,
              );
              return {
                severeAlerts: alerts,
                severeIncidentKeys: new Set(alerts.map((alert) => keyOf(alert))),
                severeAlertIds: new Set(alerts.map((alert) => alert.id)),
                isNetworkSuspended: alerts.some(isSevereNetworkDisruption),
                unshownClosures,
                // Everything an all-clear waits for.
                hiddenClosures: [...alerts, ...unshownClosures],
              };
            };
            const statedAlerts = severeAlerts.filter((alert) => !alert.raisedFrom);
            const raisedAlerts = severeAlerts.filter((alert) => alert.raisedFrom);
            const statedEvidence = evidenceOf(statedAlerts, false);
            // A trip-only notice holds ordinary rows, but never a rule-raised one, as it is none's.
            const allEvidence = evidenceOf(
              severeAlerts.filter((alert) => alert.scope !== "trip"),
              true,
            );
            // Merged copies that only a rule raise rates severe.
            const raisedClosures = allEvidence.unshownClosures.filter((copy) => copy.raisedFrom);
            const evidenceFor = (row: AlertDeliveryRecord) =>
              isRaisedRow(row) ? allEvidence : statedEvidence;
            // Stated rows close silently only where the other rules' reading would.
            // A permanent rider reminder is no evidence that the incident being cleared continues.
            const isStatedNetworkDisrupted = snapshot.alerts.some(
              (alert) =>
                !alert.standing &&
                isNetworkDisruption(
                  alert.raisedFrom ? { ...alert, severity: alert.raisedFrom } : alert,
                ),
            );
            const isNetworkDisrupted = snapshot.alerts.some(
              (alert) => !alert.standing && isNetworkDisruption(alert),
            );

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
            const endsToday = (alert: AgencyAlert) =>
              isSevereNetworkDisruption(alert) &&
              periodsForAlert(alert).every(({ endsAt = Infinity }) => endsAt <= now + 86_400_000);
            /** Incidents already sent to this recipient that must not push again. */
            const seenKeysFor = (sub: PushSubscriptionRecord) => {
              const seen = new Set(
                (deliveriesBySubscription.get(sub.id) ?? [])
                  .filter(
                    // Whatever language it was sent in, the rider has read this incident.
                    (d) => d.status === "active_sent" && d.lapsedSince === undefined,
                  )
                  .map((d) => d.incidentKey),
              );
              // Told the agency is closed today, whichever source still says so.
              if (closedDays.todayKey && seen.has(closedDays.todayKey))
                for (const alert of severeAlerts) if (endsToday(alert)) seen.add(keyOf(alert));
              return seen;
            };
            /**
             * A closure added beside this notice for today, which carries its whole text and so
             * pushes in its place.
             */
            const addedClosures = severeAlerts.filter(({ id }) => isPartId(id));
            const addedClosureFor = (alert: AgencyAlert, sub: PushSubscriptionRecord) =>
              addedClosures.find(
                (other) =>
                  other.id !== alert.id &&
                  other.copyIds?.includes(alert.id) === true &&
                  matchRider(other, sub).matches,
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
              // Trip-only and rule-raised pushes are never owed: they must not cost another
              // push its query.
              return (evaluationOptions.onlyRaisedRows ? [] : statedAlerts).flatMap((alert) => {
                if (alert.scope === "trip" || addedClosureFor(alert, sub)) return [];
                const match = matchRider(alert, sub);
                const incidentKey = keyOf(alert);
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
            // Set once the late pass starts, when a push no longer outranks another agency's write.
            let isLatePhase = false;
            const latePasses = evaluationOptions.deferLatePass;
            // Frees the held query for a push that would otherwise be refused; the write then
            // takes a free one, or is lost when none is left.
            const lendOwnWrite = () => {
              if (reservedWrite === undefined) return false;
              releaseWrite();
              return true;
            };
            // A batch that can lose an all-clear or an owed push keeps its query: a debt row, an
            // owed row or a lapse mark, saved or still to come, would be lost with it.
            const isRiskyRow = (row: AlertDeliveryRecord) =>
              row.status === "push_owed" ||
              row.lapsedSince !== undefined ||
              isTargetDebt(row) ||
              isRaisedRow(row);
            const batchMayLoseWork = () =>
              raisedBookkeeping.size > 0 ||
              [...bookkeeping.values()].some(isRiskyRow) ||
              orderedSubscriptions.some((sub) => {
                if ((deliveriesBySubscription.get(sub.id) ?? []).some(isRiskyRow)) return true;
                if (releasableRows(sub).length > 0) return true;
                if (settledRecipients.has(sub.id) || !isCommuteOpen(sub)) return false;
                const seen = new Set([
                  ...seenKeysFor(sub),
                  ...(acceptedByRecipient.get(sub.id) ?? []),
                ]);
                return unsentRows(sub, seen).length > 0;
              });
            const lendToOthers = () => !batchMayLoseWork() && lendOwnWrite();
            latePasses?.lendableWrites.add(lendToOthers);
            // Debt rows alone hold no query: they are written from what is left over.
            const isOtherRow = (row: AlertDeliveryRecord) =>
              !isTargetDebt(row) && !isRaisedRow(row);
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
              // Mid-write, the held query is no longer another agency's to take.
              latePasses?.lendableWrites.delete(lendToOthers);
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
            // Each recipient's rule-raised sends: pushes, then all-clears.
            const raisedAlertSends: Effect.Effect<void, SubscriptionStorageError>[][] = [];
            const raisedClearSends: Effect.Effect<void, SubscriptionStorageError>[][] = [];
            const raisedRecipients: string[] = [];
            let isRaisedPhase = false;
            let raisedRun: TripRun | undefined;
            let isRaisedRunOver = false;
            const isPastRaisedStart = () => raisedRun?.isOver?.() === true;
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
                // Read only when a push is built. Its text feeds no tag, claim or stored row.
                const agencyName = () => {
                  const { agencyNaming } = evaluationOptions;
                  const agency = agencyNaming?.(snapshot.agencyId);
                  if (!agencyNaming || !agency) return undefined;
                  const followedIds = new Set(
                    [sub.favouriteLines, sub.favouriteStations, sub.favouriteSurfaceRoutes].flatMap(
                      (refs) => refs.map(({ agencyId }) => agencyId),
                    ),
                  );
                  const followed = [...followedIds].flatMap((id) => agencyNaming(id) ?? []);
                  return pushAgencyName(agency, followed, subscriptionLocale);
                };
                // The body's start shows on a lock screen and survives the payload limit.
                const withAgency = (agency: string | undefined, body: string) =>
                  agency ? `${agency} · ${body}` : body;
                const acceptedIncidentKeys = new Set<string>();
                acceptedByRecipient.set(sub.id, acceptedIncidentKeys);
                const acceptedAlertIds = new Set<string>();
                // Each notice pushed this run with the target it was pushed for.
                const acceptedNotices = new Set<string>();
                const noticeTargetKey = (
                  noticeId: string,
                  target: Pick<AlertDeliveryRecord, "lineId" | "routeId">,
                ) => JSON.stringify([noticeId, deliveryTargetKey(target)]);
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
                // Rows a partial read may recover or clear: only those whose end the clock proves.
                const clearableDeliveries = isPartialRead
                  ? previousDeliveries.filter(isEndedClosure)
                  : previousDeliveries;
                const isSevereAsPublished = (delivery: AlertDeliveryRecord) =>
                  evidenceFor(delivery).severeAlertIds.has(severeNoticeId(delivery));
                const isStillSevere = (delivery: AlertDeliveryRecord) =>
                  currentSevereIncidentKeys.has(delivery.incidentKey) ||
                  isSevereAsPublished(delivery);
                // Kept by its ID alone: the notice now states another incident.
                const isRewritten = (delivery: AlertDeliveryRecord) =>
                  isSevereAsPublished(delivery) &&
                  !currentSevereIncidentKeys.has(delivery.incidentKey);
                const reachesStationOf = (delivery: AlertDeliveryRecord) =>
                  stationReachFor(delivery, sub, snapshot.agencyId, placement());
                // A late push may only quote wording that still reaches the rider's target, and a
                // debt waits only on such wording.
                const reachesOwedTarget = (alert: AgencyAlert, owed: AlertDeliveryRecord) =>
                  owed.lineId || owed.routeId
                    ? alertReachesTarget(
                        alert,
                        owed,
                        evaluationOptions.routeIdNormalization,
                        evaluationOptions.routeNaming,
                      )
                    : matchRider(
                        {
                          ...alert,
                          lifecycle: "active",
                          kind: alert.kind === "upcoming" ? "information" : alert.kind,
                        },
                        sub,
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
                  rowAlertIds(delivery).some((id) => evidenceFor(delivery).severeAlertIds.has(id));
                // Rows whose notice is still listed but no longer severe under its own ID.
                const heldDeliveries = new Set(
                  clearableDeliveries.filter(
                    (delivery) =>
                      delivery.status === "active_sent" &&
                      // Its page may list the whole notice long after this day.
                      !isEndedClosure(delivery) &&
                      !isSevereAsPublished(delivery) &&
                      isStillPublished(
                        delivery,
                        hasFullIdList(delivery) ? snapshot.alerts : listedUnder(delivery),
                        now,
                      ) &&
                      isStillFollowed(delivery, sub),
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
                          (isSevereAsPublished(row) && !acceptedAlertIds.has(row.alertId)),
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
                      ? alertReachesTarget(
                          alert,
                          delivery,
                          evaluationOptions.routeIdNormalization,
                          evaluationOptions.routeNaming,
                        )
                      : doesAlertMatchSubscription(
                          alert,
                          sub,
                          snapshot.agencyId,
                          evaluationOptions.routeIdNormalization,
                        ).matches,
                  );
                // A severe station notice holds the all-clear even when it names no line or route.
                const isStationClosed = (
                  delivery: AlertDeliveryRecord,
                  alerts: readonly AgencyAlert[] = evidenceFor(delivery).hiddenClosures,
                ) => {
                  if (alerts.length === 0) return false;
                  return alerts.some(reachesStationOf(delivery));
                };
                // A row waits while the card of a followed station it speaks for is closed. A
                // station-title row speaks for every card.
                const isCardClosed = (delivery: AlertDeliveryRecord) => {
                  if (isTripRow(delivery) || isRaisedRow(delivery)) return false;
                  const followed = isTitleRow(delivery)
                    ? sub.favouriteStations.filter((f) => f.agencyId === snapshot.agencyId)
                    : stationsSpokenFor(delivery, sub, snapshot.agencyId, placement()).followed;
                  return followed.some(({ stationName }) => isClosedStation(stationName));
                };
                // A row with no target may stand for a followed station a route-wide notice closes.
                // It only ever waits for one: closing it silently would lose its all-clear.
                const isStationRouteClosed = (delivery: AlertDeliveryRecord) =>
                  !delivery.lineId &&
                  !delivery.routeId &&
                  evidenceFor(delivery).hiddenClosures.some(
                    (alert) => matchRider(alert, sub).matches,
                  );
                // Closed stops the rider doesn't follow leave their line running. Such a notice can
                // stay up for years, so waiting on it would lose a closure's all-clear.
                const stationsOnly = { ...sub, favouriteLines: [], favouriteSurfaceRoutes: [] };
                const followsStation = sub.favouriteStations.some(
                  (favourite) => favourite.agencyId === snapshot.agencyId,
                );
                const isElsewhereOnLine = (alert: AgencyAlert) => {
                  if (!alert.leavesRoutesRunning) return false;
                  if (!followsStation) return true;
                  // A stop it can't name may be one the rider follows.
                  const stops = alertNamedStationReferences(alert);
                  return (
                    stops.length > 0 &&
                    !stops.some((station) => station.unresolvedStopId) &&
                    !alert.copyStationScopes &&
                    !doesAlertMatchSubscription(alert, stationsOnly, snapshot.agencyId).matches
                  );
                };
                // Every notice behind the row must be read, as an unread one may stop the route. A
                // full list may have dropped some.
                const isPushedElsewhereOnLine = (row: AlertDeliveryRecord) =>
                  !hasFullIdList(row) &&
                  rowAlertIds(row).every(
                    (id) => isRowMark(id) || listedAlerts.get(id)?.every(isElsewhereOnLine),
                  ) &&
                  (severeByKey.get(row.incidentKey) ?? []).every(isElsewhereOnLine);
                // A closed day's all-clear waits for the next closed day, anything else severe that
                // stops the rider's service, and, when sources are unread, any push still
                // outstanding for one.
                const isClosureHeld = () =>
                  [...snapshot.alerts, ...allEvidence.unshownClosures].some(
                    (alert) =>
                      alert.severity === "severe" &&
                      alert.lifecycle === "active" &&
                      !alert.standing &&
                      matchRider(alert, sub).matches &&
                      !isElsewhereOnLine(alert),
                  ) ||
                  (isPartialRead &&
                    previousDeliveries.some(
                      (row) =>
                        !isEndedClosure(row) &&
                        !isTitleRow(row) &&
                        !isTripRow(row) &&
                        !isPushedElsewhereOnLine(row),
                    ));
                // Rows this pass has already written, which a later release must not overwrite.
                const settledDeliveries = new Set<AlertDeliveryRecord>();
                const closeSilently = (delivery: AlertDeliveryRecord) => {
                  settledDeliveries.add(delivery);
                  saveLater({ ...delivery, status: "cleared_silent" });
                };
                /** Lets the rider's new language send the all-clear, once the incident ends. */
                const followLocale = (delivery: AlertDeliveryRecord) =>
                  saveLater({ ...delivery, locale: subscriptionLocale });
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
                const endedInOldLanguage: AlertDeliveryRecord[] = [];
                for (const delivery of clearableDeliveries) {
                  if (
                    delivery.status !== "active_sent" ||
                    normalizeLocale(delivery.locale) === subscriptionLocale
                  )
                    continue;
                  if (
                    heldDeliveries.has(delivery) ||
                    // A row an unshown closure holds follows the rider to keep its all-clear.
                    (!isStillSevere(delivery) &&
                      isReachedBy(evidenceFor(delivery).unshownClosures, delivery)) ||
                    // Its notice may have left this target, so listing it is enough.
                    (isTargetDebt(delivery) &&
                      rowAlertIds(delivery).some((id) => listedAlerts.has(id))) ||
                    // A row a closed station holds follows the rider to keep its all-clear.
                    (delivery.lapsedSince !== undefined &&
                      !isStillSevere(delivery) &&
                      (isStationClosed(delivery) ||
                        isCardClosed(delivery) ||
                        isStationRouteClosed(delivery)))
                  ) {
                    moveToLocale(delivery);
                  } else if (
                    !deliveryTargetStillPresent(delivery, evidenceFor(delivery), (alert) =>
                      matchRider(alert, sub),
                    )
                  ) {
                    // Where every language reads one feed, a missing notice has ended.
                    const canAllClear =
                      isSevereById(delivery) || !evaluationOptions.hasLanguageFeeds;
                    if (currentSevereIncidentKeys.has(delivery.incidentKey)) followLocale(delivery);
                    else {
                      (canAllClear ? moveToLocale : closeSilently)(delivery);
                      if (canAllClear && !isSevereById(delivery)) endedInOldLanguage.push(delivery);
                    }
                  } else if (currentSevereIncidentKeys.has(delivery.incidentKey)) {
                    // The rider has this incident, so its push isn't repeated.
                    followLocale(delivery);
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
                // The rider has the notice that absorbed this one, for the same line or route.
                const isToldByMerge = (owed: AlertDeliveryRecord) => {
                  const notices = listedAlerts.get(owedNoticeId(owed)) ?? [];
                  return (
                    notices.some((alert) => acceptedNotices.has(noticeTargetKey(alert.id, owed))) ||
                    statedAlerts.some(
                      (alert) =>
                        notices.some(({ id }) => id === alert.id) &&
                        previousDeliveries.some(
                          (row) =>
                            row.incidentKey === keyOf(alert) &&
                            row.lapsedSince === undefined &&
                            deliveryTargetKey(row) === deliveryTargetKey(owed),
                        ),
                    )
                  );
                };
                // The rider has the incident, or the notice's newer wording.
                const isSuperseded = (owed: AlertDeliveryRecord) => {
                  const noticeId = owedNoticeId(owed);
                  return (
                    isToldByMerge(owed) ||
                    seenIncidentKeys.has(owed.incidentKey) ||
                    acceptedAlertIds.has(noticeId) ||
                    statedAlerts.some(
                      (alert) => alert.id === noticeId && seenIncidentKeys.has(keyOf(alert)),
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
                      !isStillFollowed(owed, sub) ||
                      isSuperseded(owed) ||
                      isAged(owed.deliveredAt) ||
                      // Only a complete read, or a long run of partial ones, ends a notice.
                      // An empty board ends none.
                      (!hasOwedNotice(owed) &&
                        !hasEmptySource &&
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
                      (isRewritten(delivery) || isEndedClosure(delivery) || isHeld(delivery)
                        ? keepLapsed
                        : closeSilently)(delivery);
                    }
                  }
                  // Rule-raised rows alone must not retire an owed push this window would keep.
                  if (previousDeliveries.length === 0 || !previousDeliveries.every(isRaisedRow))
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
                      (isTripPhase && isPastTripStart()) ||
                      (isRaisedPhase && isPastRaisedStart())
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
                      if (result.deferred && isRaisedPhase) isRaisedRunOver = true;
                      if (!result.deferred || reservedWrite === undefined)
                        return Effect.succeed(result);
                      // The held query is the last thing a push waits for.
                      releaseWrite();
                      return attempt;
                    });
                  });

                // Only a current alert outranks another agency's ledger write.
                const lendWrite = () =>
                  lendOwnWrite() ||
                  (!isLatePhase &&
                    !isTitlePhase &&
                    !isTripPhase &&
                    !isRaisedPhase &&
                    [...(latePasses?.lendableWrites ?? [])].some((lend) => lend()));
                const reserveMutation: Effect.Effect<
                  SubscriptionMutationReservation | undefined,
                  SubscriptionStorageError
                > = Effect.suspend(
                  () => repository.reserveMutation?.() ?? Effect.succeed(undefined),
                ).pipe(
                  Effect.catchTag("SubscriptionStorageError", (error) => {
                    if (!causedByInvocationBudgetExceeded(error) || !lendWrite())
                      return Effect.fail(error);
                    // A push comes first: lend it a bookkeeping query and try again.
                    return reserveMutation.pipe(Effect.tapError(() => holdWrite));
                  }),
                );
                const withMutation = <A, E>(
                  attempt: (
                    mutation: Pick<
                      typeof repository,
                      | "claimDelivery"
                      | "completeDeliveryClaim"
                      | "releaseDeliveryClaim"
                      | "claimAllClears"
                      | "completeAllClears"
                      | "releaseAllClears"
                      | "holdStationSends"
                      | "holdTripSends"
                      | "holdPushes"
                      | "holdRaisedSends"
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
                        if (!isTitlePhase && !isTripPhase && !isRaisedPhase)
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
                    // A rule-raised row is extra, so it leaves none either.
                    isRaisedRow(replaced) ||
                    isRaisedRow(sent) ||
                    deliveryTargetKey(replaced) === deliveryTargetKey(sent) ||
                    !isStillFollowed(replaced, sub)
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
                 * delays the recipient's other pushes only when the provider asks. A
                 * rule-raised one counts no retry or failure, and reaches them only for as
                 * long as the push service says to wait.
                 */
                const recordRejection = (
                  mutation: Pick<
                    typeof repository,
                    | "holdTripSends"
                    | "holdPushes"
                    | "holdRaisedSends"
                    | "recordPushFailure"
                    | "deleteSubscriptionByEndpoint"
                  >,
                  claim: AlertDeliveryClaim,
                  result: SendPushResult,
                  isExtraPush: boolean,
                  markRecorded: () => void,
                ) =>
                  Effect.gen(function* () {
                    if (isRaisedIncidentKey(claim.incidentKey)) {
                      raisedRun?.failedRecipients.add(sub.id);
                      if (result.retryAfterAt !== undefined)
                        yield* mutation.holdPushes(claim, result.retryAfterAt);
                      else if (result.statusCode === 0 || result.statusCode === 429)
                        yield* mutation.holdRaisedSends(claim, now + RAISED_HOLD_MS);
                      markRecorded();
                      isRecipientBackedOff = true;
                      return;
                    }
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

                /** A line's or route's name in the rider's language. */
                const targetName = (match: AlertMatchResult) => {
                  const { routeNaming, drawnLineNames, seededShortName } = evaluationOptions;
                  if (match.lineId)
                    return (
                      drawnLineNames?.get(match.lineId) ??
                      formatLocaleMessage(notificationCopy.active.lineTarget, {
                        id: stationBadgeName(match.lineId, routeNaming, seededShortName),
                      })
                    );
                  return match.routeId
                    ? (drawnLineNames?.get(canonicalAlertRouteId(match.routeId, routeNaming)) ??
                        formatLocaleMessage(notificationCopy.recovery.routeTarget, {
                          id: pushRouteName(match.routeId, routeNaming, seededShortName),
                        }))
                    : undefined;
                };

                // A current notice, or a late push still owed. Without a notice that reaches
                // the target, the text names only the target. A late push is recorded as
                // lapsed, so a notice no longer severe suppresses nothing. `copies` are the same
                // words published for the rider's other routes: one push names and records all.
                const pushNotice = (
                  alertId: string,
                  alert: AgencyAlert | undefined,
                  match: AlertMatchResult,
                  incidentKey: string,
                  owedSince?: number,
                  rowId = alertId,
                  copies: readonly PushCopy[] = [],
                ) => {
                  const lapsedSince = owedSince === undefined ? undefined : now;
                  // Construct Active Push Payload, guarantee visible text:
                  // whitespace-only feed values must never produce a blank notification
                  const alertTitle = (alert?.title ?? "").trim();
                  const agency = agencyName();
                  const names = [
                    ...new Set(
                      [match, ...copies.map((copy) => copy.match)].flatMap(
                        (target) => targetName(target) ?? [],
                      ),
                    ),
                  ];
                  const namedTarget =
                    copies.length > 0
                      ? listTargets(names)
                      : match.lineId || !alert
                        ? targetName(match)
                        : undefined;
                  const alertBody =
                    (alert?.description ?? "").trim() ||
                    alertTitle ||
                    notificationCopy.active.fallbackBody;
                  const payload: PushPayload = {
                    title: formatLocaleMessage(notificationCopy.active.title, {
                      target: namedTarget ?? agency ?? notificationCopy.active.genericTarget,
                      alert: alertTitle || notificationCopy.active.fallbackTitle,
                    }),
                    body: namedTarget ? withAgency(agency, alertBody) : alertBody,
                    // One route's all-clear must not take down a push that names others.
                    tag: `transit-alert-${snapshot.agencyId}-${incidentKey}${copies.length > 0 ? "-routes" : ""}`,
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
                                const recordSent = (sent: PushCopy) => {
                                  seenIncidentKeys.add(sent.incidentKey);
                                  acceptedIncidentKeys.add(sent.incidentKey);
                                  acceptedAlertIds.add(sent.rowId);
                                  const row = withClosedDayMark(
                                    {
                                      id: `del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                                      agencyId: snapshot.agencyId,
                                      alertId: sent.rowId,
                                      incidentKey: sent.incidentKey,
                                      subscriptionId: sub.id,
                                      locale: subscriptionLocale,
                                      lineId: sent.match.lineId,
                                      routeId: sent.match.routeId,
                                      status: "active_sent",
                                      deliveredAt: now,
                                      lapsedSince,
                                    } satisfies AlertDeliveryClaimOutcome,
                                    sent.alert?.closedDay,
                                  );
                                  // Every copy listed now, even when the text names none.
                                  const closedDate = closedDays.dateOf(row);
                                  const delivery = closedDate
                                    ? closedDays.withRun(row, closedDate)
                                    : withListedAlertIds(row, listedAlerts, severeByKey);
                                  keepReplacedTarget(delivery);
                                  // A trip-only, station or rule-raised row may never send this
                                  // target's all-clear, so its push answers no other notice.
                                  if (
                                    !isTripRow(delivery) &&
                                    !isTitleRow(delivery) &&
                                    !isRaisedRow(delivery)
                                  )
                                    acceptedNotices.add(
                                      noticeTargetKey(sent.alert?.id ?? alertId, sent.match),
                                    );
                                  forget({ ...delivery, status: "active_sent" });
                                  return delivery;
                                };
                                const delivery = recordSent({ rowId, alert, match, incidentKey });
                                const others = copies.map(recordSent);
                                // If persistence fails after HTTP acceptance, the
                                // claim lease bounds recovery and retry. The push
                                // service and SQL store cannot share a transaction.
                                settled = true;
                                const untilSaved = new Set([delivery, ...others]);
                                yield* Effect.gen(function* () {
                                  yield* mutation.completeDeliveryClaim(claim, delivery);
                                  untilSaved.delete(delivery);
                                  if (others.length === 0) return;
                                  // Saved now, or a later read finds them untold and says
                                  // this again. The outcome leaves a query reserved for it.
                                  const kept = mutation.keepDeliveryWrite?.();
                                  yield* (kept ?? repository)
                                    .recordDeliveries(others, now)
                                    .pipe(Effect.ensuring(Effect.sync(() => kept?.release())));
                                }).pipe(
                                  // Tried again with the bookkeeping, or a route the push named
                                  // would never get its all-clear.
                                  Effect.tapError(() =>
                                    Effect.sync(() => untilSaved.forEach(saveLater)),
                                  ),
                                );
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

                /** The same words still to push to this rider for other routes. */
                const currentCopiesOf = (alert: AgencyAlert): readonly PushCopy[] =>
                  severeAlerts.flatMap((other) => {
                    if (!evaluationOptions.repeatsPerRoute || !isSameNotice(alert, other))
                      return [];
                    const match = matchRider(other, sub);
                    const incidentKey = keyOf(other);
                    return match.matches &&
                      !seenIncidentKeys.has(incidentKey) &&
                      !addedClosureFor(other, sub)
                      ? [{ rowId: rowIdOf(other), alert: other, match, incidentKey }]
                      : [];
                  });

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

                // Whether this recipient can still be sent a rule-raised push.
                const canSendRaised = () =>
                  !isSubPruned &&
                  !isRecipientBackedOff &&
                  !recipientStorageFailed &&
                  !raisedRun?.failedRecipients.has(sub.id);
                const raisedPushes: Effect.Effect<void, SubscriptionStorageError>[] = [];
                const raisedClears: Effect.Effect<void, SubscriptionStorageError>[] = [];
                raisedAlertSends.push(raisedPushes);
                raisedClearSends.push(raisedClears);
                raisedRecipients.push(sub.id);

                // Notices whose added closure pushes for them on its day.
                const answeredByClosure: {
                  readonly closureKey: string;
                  readonly row: AlertDeliveryRecord;
                }[] = [];

                // 1. Evaluate active severe alerts
                for (const alert of isForDebtsOnly(sub) ? [] : severeAlerts) {
                  if (evaluationOptions.onlyRaisedRows && !alert.raisedFrom) continue;
                  const match = matchRider(alert, sub);
                  if (!match.matches) {
                    emit({ stage: "skip", alertId: alert.id, reason: "favourites-unmatched" });
                    continue;
                  }

                  // Deduplicate by incident content, not upstream id: feed
                  // publishers churn FeedEntity ids across fetches, and only
                  // content identifies the rider-visible incident.
                  const incidentKey = keyOf(alert);
                  if (seenIncidentKeys.has(incidentKey)) {
                    emit({
                      stage: "skip",
                      alertId: alert.id,
                      incidentKey,
                      reason: "incident-already-sent",
                    });
                    continue;
                  }

                  const closure = addedClosureFor(alert, sub);
                  if (closure) {
                    answeredByClosure.push({
                      closureKey: keyOf(closure),
                      row: withClosedDayMark(
                        {
                          id: `del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                          agencyId: snapshot.agencyId,
                          alertId: `${alert.raisedFrom ? RAISED_ROW_PREFIX : ""}${alert.id}`,
                          incidentKey,
                          subscriptionId: sub.id,
                          locale: subscriptionLocale,
                          lineId: match.lineId,
                          routeId: match.routeId,
                          status: "active_sent",
                          deliveredAt: now,
                        },
                        closure.closedDay,
                      ),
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

                  const push = Effect.suspend(() =>
                    pushNotice(
                      alert.id,
                      alert,
                      match,
                      incidentKey,
                      undefined,
                      rowIdOf(alert),
                      currentCopiesOf(alert),
                    ),
                  );
                  if (alert.raisedFrom) {
                    raisedPushes.push(
                      Effect.suspend(() =>
                        !canSendRaised() || seenIncidentKeys.has(incidentKey) ? Effect.void : push,
                      ),
                    );
                    continue;
                  }
                  yield* push;
                  if (recipientStorageFailed) break;
                  if (isSubPruned) break;
                  if (isRecipientDeferred) break;
                  if (isRecipientBackedOff) break;
                }

                // Recorded as sent, so the notice doesn't push once the closed day is over.
                for (const { closureKey, row } of answeredByClosure) {
                  if (isSubPruned || !seenIncidentKeys.has(closureKey)) continue;
                  seenIncidentKeys.add(row.incidentKey);
                  acceptedIncidentKeys.add(row.incidentKey);
                  keepReplacedTarget(row);
                  saveLater(row);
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
                  /** An owed push still to send, with the notice that reaches its target. */
                  const lateCopy = (owed: AlertDeliveryRecord): PushCopy | undefined => {
                    const notices = ongoingOwedNotices(owed).filter(
                      (alert) =>
                        !isPartialRead || !alert.partialSourceOnly || isRecordedClosure(alert),
                    );
                    if (
                      notices.length === 0 ||
                      isAged(owed.deliveredAt) ||
                      // The current alerts carry it, unless it is now severe only elsewhere.
                      severeByKey
                        .get(owed.incidentKey)
                        ?.some((alert) => matchRider(alert, sub).matches) ||
                      isSuperseded(owed) ||
                      !isStillFollowed(owed, sub)
                    )
                      return undefined;
                    return {
                      rowId: owedNoticeId(owed),
                      alert: notices.find((alert) => reachesOwedTarget(alert, owed)),
                      match: { matches: true, lineId: owed.lineId, routeId: owed.routeId },
                      incidentKey: owed.incidentKey,
                    };
                  };
                  for (const owed of isForDebtsOnly(sub) ? [] : owedDeliveries) {
                    const late = lateCopy(owed);
                    if (!late) continue;
                    const { rowId, alert, match, incidentKey } = late;
                    const copies =
                      alert && evaluationOptions.repeatsPerRoute
                        ? owedDeliveries.flatMap((other) => {
                            const copy = other === owed ? undefined : lateCopy(other);
                            return copy?.alert && isSameNotice(alert, copy.alert) ? [copy] : [];
                          })
                        : [];
                    yield* pushNotice(
                      rowId,
                      alert,
                      match,
                      incidentKey,
                      owed.deliveredAt,
                      rowId,
                      copies,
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
                  // turn, trip-only rows before them, debts after every row has had its say
                  // about a target, and rule-raised rows last of all.
                  const rank = (row: AlertDeliveryRecord) =>
                    isRaisedRow(row)
                      ? 4
                      : isTargetDebt(row)
                        ? 3
                        : isTitleRow(row)
                          ? 2
                          : isTripRow(row)
                            ? 1
                            : 0;
                  const activeDeliveries = clearableDeliveries
                    .filter((d) => d.status === "active_sent")
                    .sort(
                      (a, b) =>
                        rank(a) - rank(b) ||
                        // A closed day speaks for whatever else ends with it on its target.
                        Number(!markedClosedDay(a)) - Number(!markedClosedDay(b)),
                    );
                  // A run of closed days is over with its last, whichever row speaks for it.
                  const closedDateFor = (target: string) =>
                    activeDeliveries
                      .filter((row) => deliveryTargetKey(row) === target)
                      .flatMap(
                        (row) =>
                          (isEndedClosure(row)
                            ? (closedDays.lastDateOf(row) ?? endedClosureDates.get(row.incidentKey))
                            : markedClosedDay(row)) ?? [],
                      )
                      .reduce((latest, date) => (date > latest ? date : latest), "");
                  // One all-clear per incident: id churn can leave several rows
                  // for the same content hash behind (one per upstream id).
                  const attemptedRecoveryIncidentKeys = new Set<string>();
                  // One all-clear per line or route, however many of its rows end together.
                  const attemptedRecoveryTargets = new Set<string>();
                  // The same, less trip-only rows' turns: a debt or station row waits on those
                  // of ordinary rows alone, and a trip-only all-clear never carries them.
                  const attemptedOtherTargets = new Set<string>();
                  const clearedTargets = new Set<string>();
                  // Targets an ordinary or rule-raised all-clear answered, which alone close a
                  // rule-raised row silently; trip-only, station and debt all-clears never do.
                  const clearedRaisedTargets = new Set<string>();
                  const attemptedRaisedTargets = new Set<string>();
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
                  // The same for rule-raised rows, which no other kind's all-clear answers.
                  const awaitingRaisedClear = new Map<string, AlertDeliveryRecord[]>();
                  // An owed notice, sent just now or still waiting, blocks like a held one.
                  const owedPublished = owedDeliveries.filter(
                    (owed) => hasOwedNotice(owed) && isStillFollowed(owed, sub),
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
                            !evidenceFor(delivery).severeAlertIds.has(id) &&
                            isStillPublished(delivery, listedAlerts.get(id) ?? [], now),
                        ) &&
                        isStillFollowed(delivery, sub),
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
                  // rows alone: debts and station rows never wait on it, nor it on them. A
                  // rule-raised row's notice holds only ordinary rows and rule-raised ones, and
                  // is held by nothing else: the other kinds never see its row.
                  const debtHolds = holdsFrom(
                    stillPublished.filter(
                      (row) => !isTitleRow(row) && !isTripRow(row) && !isRaisedRow(row),
                    ),
                  );
                  const titleHolds = holdsFrom(
                    stillPublished.filter(
                      (row) => !isTargetDebt(row) && !isTripRow(row) && !isRaisedRow(row),
                    ),
                  );
                  const otherHolds = holdsFrom(
                    stillPublished.filter(
                      (row) => !isTitleRow(row) && !isTargetDebt(row) && !isRaisedRow(row),
                    ),
                  );
                  const raisedHolds = holdsFrom(
                    stillPublished.filter(
                      (row) => !isTitleRow(row) && !isTargetDebt(row) && !isTripRow(row),
                    ),
                  );
                  const isStillReached = (delivery: AlertDeliveryRecord) => {
                    const held = isRaisedRow(delivery)
                      ? raisedHolds
                      : isTargetDebt(delivery)
                        ? debtHolds
                        : isTitleRow(delivery)
                          ? titleHolds
                          : otherHolds;
                    if (!delivery.lineId && !delivery.routeId)
                      return (
                        held.targets.size > 0 ||
                        isReachedBy(evidenceFor(delivery).unshownClosures, delivery) ||
                        (!isTitleRow(delivery) &&
                          !isRaisedRow(delivery) &&
                          evidenceFor(delivery).hiddenClosures.some(isUnplacedTripNotice))
                      );
                    const reaches = (alert: AgencyAlert) =>
                      alertReachesTarget(
                        alert,
                        delivery,
                        evaluationOptions.routeIdNormalization,
                        evaluationOptions.routeNaming,
                      );
                    // A trip notice with a trip on no known route can't be ruled out for any
                    // target, except for a station row, whose holds stay as they were.
                    const mayReach = (alert: AgencyAlert) =>
                      (!isTitleRow(delivery) &&
                        !isRaisedRow(delivery) &&
                        isUnplacedTripNotice(alert)) ||
                      reaches(alert);
                    return (
                      held.targets.has(deliveryTargetKey(delivery)) ||
                      evidenceFor(delivery).hiddenClosures.some(mayReach) ||
                      held.notices.some(mayReach)
                    );
                  };
                  const reachesRider = (alert: AgencyAlert) =>
                    doesAlertMatchSubscription(
                      alert,
                      sub,
                      snapshot.agencyId,
                      evaluationOptions.routeIdNormalization,
                    ).matches;
                  // A raised notice reaching a stated row's target delays its all-clear.
                  const isAwaitingRaise = (delivery: AlertDeliveryRecord) =>
                    !isRaisedRow(delivery) &&
                    !isTripRow(delivery) &&
                    !isTitleRow(delivery) &&
                    !isTargetDebt(delivery) &&
                    (raisedAlerts.length > 0 || raisedClosures.length > 0) &&
                    ([...raisedAlerts, ...raisedClosures].some((alert) =>
                      delivery.lineId || delivery.routeId
                        ? alertReachesTarget(
                            alert,
                            delivery,
                            evaluationOptions.routeIdNormalization,
                            evaluationOptions.routeNaming,
                          )
                        : matchRider(alert, sub).matches,
                    ) ||
                      isStationClosed(delivery, raisedAlerts));
                  // Each target an ended row waits for in this pass, under that row's rank.
                  const waitingTargets = new Set<string>();
                  // Whether an ended row already waits to send this target's all-clear: an ordinary
                  // one, which comes first, or one of the same kind. A row still severe or held
                  // never counts, because its notice may move to another line first. A debt is
                  // never carried: only an accepted send pays it.
                  const isCarried = (delivery: AlertDeliveryRecord) => {
                    if (isTargetDebt(delivery)) return false;
                    const target = deliveryTargetKey(delivery);
                    const own = `${rank(delivery)} ${target}`;
                    if (waitingTargets.has(own) || waitingTargets.has(`0 ${target}`)) return true;
                    waitingTargets.add(own);
                    return false;
                  };

                  const allClearPayload = (
                    { row, title, body, date, tagKey }: AllClear,
                    clears: readonly AllClear[],
                  ): PushPayload => {
                    const names = [...new Set(clears.map(({ label }) => label))];
                    const isGroup = clears.length > 1;
                    const target = listTargets(names);
                    return {
                      title: formatLocaleMessage(title, { target }),
                      // Never the title's target, which would claim the whole agency is back.
                      body: withAgency(agencyName(), formatLocaleMessage(body, { target, date })),
                      // It must not take down a push that also names routes still suspended.
                      tag: `transit-alert-${snapshot.agencyId}-${tagKey}${isGroup ? "-cleared" : ""}`,
                      data: {
                        url:
                          row.lineId && !isGroup ? `/?line=${encodeURIComponent(row.lineId)}` : "/",
                        agencyId: snapshot.agencyId,
                        alertId: rowNoticeId(row),
                        lineId: isGroup ? undefined : row.lineId,
                        routeId: isGroup ? undefined : row.routeId,
                      },
                    };
                  };

                  /** Sends one all-clear for these rows, which end in the same words. */
                  const sendAllClears = (due: readonly AllClear[]) =>
                    // Built when sent, so a queued all-clear's claim is fresh.
                    Effect.suspend(() => {
                      const isGroup = due.length > 1;
                      const ownerToken = crypto.randomUUID();
                      const claims = due.map(({ row }) => ({
                        ...makeDeliveryClaim({
                          agencyId: snapshot.agencyId,
                          alertId: row.alertId,
                          incidentKey: row.incidentKey,
                          subscriptionId: sub.id,
                          locale: subscriptionLocale,
                          phase: "recovery",
                        }),
                        ownerToken,
                        // A newer evaluation may have held this row since it was read.
                        // A debt's own write, such as of a merged copy, is saved either way.
                        expectedRevision: afterOwnWrite(row).revision ?? 0,
                      }));

                      return isolateStorageFailure(
                        withMutation((mutation) =>
                          Effect.gen(function* () {
                            const claimed = isGroup
                              ? yield* mutation.claimAllClears(claims)
                              : (yield* mutation.claimDelivery(claims[0]!))
                                ? [claims[0]!.incidentKey]
                                : [];
                            // A route another evaluation took or held is not this push's to name.
                            const clears = due.filter(({ row }) =>
                              claimed.includes(row.incidentKey),
                            );
                            const claim = claims.find(({ incidentKey }) =>
                              claimed.includes(incidentKey),
                            );
                            const lead = clears[0];
                            if (!lead || !claim) return;
                            const release = isGroup
                              ? mutation.releaseAllClears(claim)
                              : mutation.releaseDeliveryClaim(claim);
                            const isTitle = isTitleRow(lead.row);
                            const isRaised = isRaisedRow(lead.row);
                            const isTrip = isTripRow(lead.row);
                            const isDebt = isTargetDebt(lead.row);
                            let settled = false;
                            yield* Effect.acquireUseRelease(
                              Effect.succeed(undefined),
                              () =>
                                Effect.gen(function* () {
                                  const result = yield* sendPush(
                                    "recovery",
                                    rowNoticeId(lead.row),
                                    lead.row.incidentKey,
                                    allClearPayload(lead, clears),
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
                                    for (const { row: cleared, target } of clears) {
                                      if (!isRaised) clearedTargets.add(target);
                                      // Only an ordinary or rule-raised all-clear answers a
                                      // raised row.
                                      if (isRaised || !(isTrip || isDebt || isTitle))
                                        clearedRaisedTargets.add(target);
                                      clearedIncidentKeys.add(cleared.incidentKey);
                                      // The completion closes this language's rows of the incident.
                                      for (const row of activeDeliveries) {
                                        if (
                                          row.incidentKey === cleared.incidentKey &&
                                          normalizeLocale(row.locale) === subscriptionLocale
                                        )
                                          forget(row);
                                      }
                                      // A trip-only or rule-raised all-clear pays no debt, and no
                                      // debt's pays it.
                                      if (!isTrip && !isRaised) payNewDebts(target);
                                    }
                                    // The history still reads active_sent until the
                                    // owner-checked outcome lands, so competing
                                    // evaluations cannot infer a recovery from a
                                    // pending claim.
                                    settled = true;
                                    yield* isGroup
                                      ? mutation.completeAllClears(claim, now)
                                      : mutation.completeDeliveryClaim(claim, {
                                          id: `del_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
                                          agencyId: snapshot.agencyId,
                                          alertId: lead.row.alertId,
                                          incidentKey: lead.row.incidentKey,
                                          subscriptionId: sub.id,
                                          lineId: lead.row.lineId,
                                          routeId: lead.row.routeId,
                                          status: "cleared_sent",
                                          deliveredAt: now,
                                          locale: subscriptionLocale,
                                        });
                                    const waitingIn = (
                                      waiting: ReadonlyMap<string, readonly AlertDeliveryRecord[]>,
                                    ) =>
                                      clears.flatMap(({ row, target }) =>
                                        (waiting.get(target) ?? []).filter(
                                          ({ incidentKey }) => incidentKey !== row.incidentKey,
                                        ),
                                      );
                                    if (!isTrip && !isRaised)
                                      for (const row of waitingIn(awaitingTitleClear))
                                        saveLater({ ...row, status: "cleared_silent" });
                                    // Only a trip-only or ordinary all-clear answers queued trip rows,
                                    // and only a rule-raised one answers queued rule-raised rows.
                                    const answered = (
                                      isRaised
                                        ? waitingIn(awaitingRaisedClear)
                                        : isDebt || isTitle
                                          ? []
                                          : waitingIn(awaitingQueuedClear)
                                    ).map((row) => ({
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
                                  } else if (isTitle && result.retryAfterAt === undefined) {
                                    yield* mutation.holdStationSends(
                                      claim,
                                      now + TITLE_SEND_HOLD_MS,
                                    );
                                    settled = true;
                                    yield* release;
                                    isRecipientBackedOff = true;
                                  } else {
                                    yield* recordRejection(
                                      mutation,
                                      claim,
                                      result,
                                      isTitle || lead.row.lapsedSince !== undefined,
                                      () => {
                                        settled = true;
                                      },
                                    );
                                    yield* release;
                                  }
                                }),
                              () => (settled ? Effect.void : release),
                            );
                          }),
                        ),
                      );
                    });
                  const hasStopped = () =>
                    recipientStorageFailed ||
                    isSubPruned ||
                    isRecipientDeferred ||
                    isRecipientBackedOff;
                  // All-clears of this pass that may share a push: ordinary ones, sent before any
                  // other kind of row is weighed, and rule-raised ones, queued after the pass.
                  const ordinaryClears: AllClear[] = [];
                  const groupedRaisedClears: AllClear[] = [];
                  // Other ordinary rows of those targets, settled once their all-clear is.
                  const awaitingOrdinaryClear: AlertDeliveryRecord[] = [];
                  const inSameWords = (clears: readonly AllClear[]) => {
                    const groups = new Map<string, AllClear[]>();
                    for (const clear of clears) {
                      const { row, title, body, date } = clear;
                      const key = JSON.stringify([title, body, date, !row.lineId && !row.routeId]);
                      groups.set(key, [...(groups.get(key) ?? []), clear]);
                    }
                    return groups.values();
                  };
                  const sendOrdinaryClears = Effect.gen(function* () {
                    for (const clears of inSameWords(ordinaryClears.splice(0))) {
                      yield* sendAllClears(clears);
                      if (hasStopped()) break;
                    }
                    for (const row of awaitingOrdinaryClear.splice(0)) {
                      if (clearedTargets.has(deliveryTargetKey(row))) {
                        closeSilently(row);
                        closeWithAllClear(row);
                      } else if (!hasStopped()) keepLapsed(row);
                    }
                  });

                  // A row with no target may stand for any of the rider's favourites.
                  const isUntargeted = (row: AlertDeliveryRecord) => !row.lineId && !row.routeId;
                  const isDisruptionLeft = (row: AlertDeliveryRecord) => {
                    const evidence = evidenceFor(row);
                    return (
                      evidence.isNetworkSuspended ||
                      (isUntargeted(row) &&
                        ((isRaisedRow(row) ? isNetworkDisrupted : isStatedNetworkDisrupted) ||
                          evidence.severeAlerts.some(reachesRider))) ||
                      isStillReached(row)
                    );
                  };
                  const isStationOrRaiseLeft = (row: AlertDeliveryRecord) =>
                    isStationClosed(row) ||
                    isCardClosed(row) ||
                    isStationRouteClosed(row) ||
                    isAwaitingRaise(row);
                  const isQualified = (row: AlertDeliveryRecord, anyLineAtStation: boolean) =>
                    snapshot.alerts.some((alert) =>
                      mayStillDisrupt(
                        alert,
                        row,
                        sub,
                        snapshot.agencyId,
                        evaluationOptions.routeIdNormalization,
                        evaluationOptions.routeNaming,
                        anyLineAtStation,
                        (candidate) => matchRider(candidate, sub),
                      ),
                    );

                  for (const prevDelivery of activeDeliveries) {
                    if (rank(prevDelivery) > 0 && ordinaryClears.length > 0) {
                      yield* sendOrdinaryClears;
                      if (hasStopped()) break;
                    }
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
                    const isFavourite = isStillFollowed(prevDelivery, sub);
                    const isClosure = isEndedClosure(prevDelivery);
                    if (isFavourite && (isClosure ? isClosureHeld() : isHeld(prevDelivery))) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    if (!isFavourite) {
                      closeSilently(prevDelivery);
                      continue;
                    }
                    const target = deliveryTargetKey(prevDelivery);
                    // A closed day's own holds are checked above, so only its wording waits on delays.
                    if (!isClosure && isDisruptionLeft(prevDelivery)) {
                      (isCarried(prevDelivery) ? closeSilently : keepLapsed)(prevDelivery);
                      continue;
                    }
                    // Never closed here, even beside another row: only a delay is safe.
                    if (!isClosure && isStationOrRaiseLeft(prevDelivery)) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    // The rows it replaced are gone, so a debt only ever reports a clear target.
                    if (isTargetDebt(prevDelivery) && isQualified(prevDelivery, false)) {
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    if (
                      (isRaisedRow(prevDelivery) ? clearedRaisedTargets : clearedTargets).has(
                        target,
                      )
                    ) {
                      closeSilently(prevDelivery);
                      // A row closed by a sent all-clear takes the held query, even a trip
                      // row: saved later, a spent budget could repeat the all-clear.
                      closeWithAllClear(prevDelivery);
                      continue;
                    }
                    // A debt's all-clear pays no rule-raised row, so none waits on it.
                    const awaiting = isRaisedRow(prevDelivery)
                      ? undefined
                      : debtsAwaiting.get(target);
                    if (awaiting) {
                      // Open until that send is accepted, so its notice still holds if refused.
                      awaiting.push(afterOwnWrite(prevDelivery));
                      keepLapsed(prevDelivery);
                      continue;
                    }
                    if (
                      (isTargetDebt(prevDelivery) || isTitleRow(prevDelivery)
                        ? attemptedOtherTargets
                        : isRaisedRow(prevDelivery)
                          ? attemptedRaisedTargets
                          : attemptedRecoveryTargets
                      ).has(target)
                    ) {
                      if (ordinaryClears.length > 0) {
                        awaitingOrdinaryClear.push(prevDelivery);
                        continue;
                      }
                      keepLapsed(prevDelivery);
                      if (isTitleRow(prevDelivery))
                        awaitingTitleClear.get(target)?.push(prevDelivery);
                      if (isTripRow(prevDelivery))
                        awaitingQueuedClear.get(target)?.push(prevDelivery);
                      if (isRaisedRow(prevDelivery))
                        awaitingRaisedClear.get(target)?.push(prevDelivery);
                      continue;
                    }
                    let closureOver: string | undefined;
                    if (isClosure || markedClosedDay(prevDelivery)) {
                      const closed = closedDateFor(target);
                      const days = yield* loadRouteDays;
                      const end = closureEnd(
                        closed,
                        evaluationOptions.closedDayToday ??
                          evaluationOptions.localDate ??
                          dayAfter(closed),
                        typeof days === "string" ? days : runsOnFor(prevDelivery, sub, days),
                      );
                      if (end === "wait") {
                        keepLapsed(prevDelivery);
                        continue;
                      }
                      if (end === "over") closureOver = closed;
                    }
                    // A debt is paid by its own send alone, so it takes no other row's turn.
                    // A rule-raised row takes none either, and waits on none but its own kind.
                    if (isRaisedRow(prevDelivery)) attemptedRaisedTargets.add(target);
                    else if (!isTargetDebt(prevDelivery)) attemptedRecoveryTargets.add(target);
                    if (
                      !isTargetDebt(prevDelivery) &&
                      !isTripRow(prevDelivery) &&
                      !isRaisedRow(prevDelivery)
                    )
                      attemptedOtherTargets.add(target);
                    attemptedRecoveryIncidentKeys.add(prevDelivery.incidentKey);
                    // No transit reads here: they would fall outside the query budget.
                    const { routeNaming, drawnLineNames, seededShortName } = evaluationOptions;
                    const targetLabel = prevDelivery.lineId
                      ? (drawnLineNames?.get(prevDelivery.lineId) ??
                        formatLocaleMessage(notificationCopy.recovery.lineTarget, {
                          id: stationBadgeName(prevDelivery.lineId, routeNaming, seededShortName),
                        }))
                      : prevDelivery.routeId
                        ? (drawnLineNames?.get(
                            canonicalAlertRouteId(prevDelivery.routeId, routeNaming),
                          ) ??
                          formatLocaleMessage(notificationCopy.recovery.routeTarget, {
                            id: pushRouteName(prevDelivery.routeId, routeNaming, seededShortName),
                          }))
                        : notificationCopy.recovery.genericTarget;

                    const { title, body, qualifiedTitle, delaysRemainBody, ...over } =
                      notificationCopy.recovery;
                    // A debt replaces its earlier alert's notification, never a live one.
                    const originKey = isTargetDebt(prevDelivery) ? debtOriginKey(prevDelivery) : "";
                    const tagKey =
                      originKey &&
                      !acceptedIncidentKeys.has(originKey) &&
                      !currentSevereIncidentKeys.has(originKey) &&
                      !activeDeliveries.some((row) => row.incidentKey === originKey)
                        ? (sentKeyOf({ ...prevDelivery, incidentKey: originKey }) ?? originKey)
                        : (sentKeyOf(prevDelivery) ?? prevDelivery.incidentKey);
                    // The day is over, but an incomplete read can't say service is normal.
                    const isGuarded =
                      (isClosure && isPartialRead) || isQualified(prevDelivery, true);
                    const [titleCopy, bodyCopy] = closureOver
                      ? [
                          over.closureOverTitle,
                          isUntargeted(prevDelivery)
                            ? over.closureOverGenericBody
                            : over.closureOverBody,
                        ]
                      : isGuarded
                        ? [qualifiedTitle, delaysRemainBody]
                        : [title, body];
                    const clear: AllClear = {
                      row: prevDelivery,
                      target,
                      label: targetLabel,
                      title: titleCopy,
                      body: bodyCopy,
                      date: closureOver ? closedDayName(closureOver, subscriptionLocale) : "",
                      tagKey,
                    };
                    const sendAllClear = sendAllClears([clear]);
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
                    if (isRaisedRow(prevDelivery)) {
                      // Until sent, it must not suppress the notice's return.
                      keepLapsed(prevDelivery);
                      awaitingRaisedClear.set(target, []);
                      if (evaluationOptions.repeatsPerRoute) {
                        groupedRaisedClears.push(clear);
                        continue;
                      }
                      raisedClears.push(
                        Effect.suspend(() => (canSendRaised() ? sendAllClear : Effect.void)),
                      );
                      continue;
                    }
                    if (evaluationOptions.repeatsPerRoute) {
                      ordinaryClears.push(clear);
                      continue;
                    }
                    yield* sendAllClear;
                    if (hasStopped()) break;
                  }
                  if (ordinaryClears.length > 0) yield* sendOrdinaryClears;
                  // A target's all-clear also answers its ended rows in the rider's previous
                  // language, or the next read would say it again.
                  for (const row of endedInOldLanguage) {
                    if (
                      isHeld(row) ||
                      isDisruptionLeft(row) ||
                      isStationOrRaiseLeft(row) ||
                      (isTargetDebt(row) && isQualified(row, false))
                    )
                      continue;
                    const target = deliveryTargetKey(row);
                    if ((isRaisedRow(row) ? clearedRaisedTargets : clearedTargets).has(target)) {
                      closeSilently(row);
                      closeWithAllClear(row);
                    } else if (isTripRow(row)) awaitingQueuedClear.get(target)?.push(row);
                    else if (isRaisedRow(row)) awaitingRaisedClear.get(target)?.push(row);
                    else if (isTitleRow(row)) awaitingTitleClear.get(target)?.push(row);
                  }
                  for (const clears of inSameWords(groupedRaisedClears))
                    raisedClears.push(
                      Effect.suspend(() => (canSendRaised() ? sendAllClears(clears) : Effect.void)),
                    );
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
                      matchRider(alert, sub).matches
                    )
                      continue;
                    const incidentKey = titleIncidentKey(keyOf(alert));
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
            });
            // Late pushes and all-clears, after every agency's current alerts when a caller shares
            // one run across agencies.
            const runFollowUps = Effect.gen(function* () {
              isLatePhase = true;
              for (const followUp of followUps) {
                if (isRunDeferred) break;
                hasStartedFollowUps = true;
                yield* followUp;
              }
            });
            // Every agency's reads come before any late pass, so without this a late send never fits
            // when they spend all but a few queries, tick after tick.
            const holdLateSend = (shared: LatePasses) =>
              Effect.suspend(() => {
                const hold = shared.sendHold;
                if (
                  hold === undefined ||
                  hold.isHeld ||
                  repository.reserveMutation === undefined ||
                  !batchMayLoseWork()
                )
                  return Effect.void;
                hold.isHeld = true;
                return repository.reserveMutation().pipe(
                  Effect.map((reservation) => {
                    hold.release = () => {
                      hold.release = undefined;
                      reservation.release();
                    };
                    // A current push of another agency comes first, so it may take it.
                    shared.lendableWrites.add(() => {
                      if (hold.release === undefined) return false;
                      hold.release();
                      return true;
                    });
                  }),
                  Effect.catchTag("SubscriptionStorageError", () =>
                    Effect.sync(() => {
                      hold.isHeld = false;
                    }),
                  ),
                );
              });
            let isLateDeferred = false;
            yield* Effect.gen(function* () {
              yield* dispatch;
              if (latePasses !== undefined && !isRunDeferred && followUps.length > 0) {
                isLateDeferred = true;
                yield* holdLateSend(latePasses);
                return;
              }
              yield* runFollowUps;
            }).pipe(
              // The deferred pass saves after its own sends, so a failed one still does.
              Effect.ensuring(
                Effect.suspend(() => (isLateDeferred ? Effect.void : saveBookkeeping)),
              ),
            );

            // After this agency's pushes; a deferring caller also waits for every other agency's.
            const titleRows = deliveryRows.filter(isTitleRow);
            yield* settleAbsence(
              observeAbsence(
                deliveryRows.filter(
                  (row) =>
                    !isTitleRow(row) && !isTripRow(row) && !isTargetDebt(row) && !isRaisedRow(row),
                ),
              ),
            );
            const debtRows = deliveryRows.filter(isTargetDebt);
            if (debtRows.length > 0) yield* settleDebt(observeAbsence(debtRows), "write");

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
            const tripRows = deliveryRows.filter(isTripRow);
            const raisedRows = deliveryRows.filter(isRaisedRow);

            // One send for each recipient in turn, so no recipient's list starves another.
            const sendInTurn = (
              queues: Effect.Effect<void, SubscriptionStorageError>[][],
              recipients: readonly string[],
              run: TripRun | undefined,
              isRunOver: () => boolean,
            ) =>
              Effect.gen(function* () {
                const longest = Math.max(0, ...queues.map((queue) => queue.length));
                for (let turn = 0; turn < longest; turn += 1) {
                  for (const [index, queue] of queues.entries()) {
                    const send = queue[turn];
                    if (send === undefined || isRunOver() || run?.isOver?.() === true) continue;
                    if (run?.failedRecipients.has(recipients[index]!)) continue;
                    yield* send;
                  }
                }
              });
            const tripDispatch: TripDispatch = (run) =>
              Effect.gen(function* () {
                tripRun = run;
                isTripPhase = true;
                const isRunOver = () => isTripRunOver;
                yield* sendInTurn(tripAlertSends, tripRecipients, run, isRunOver).pipe(
                  Effect.andThen(sendInTurn(tripClearSends, tripRecipients, run, isRunOver)),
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

            const raisedDispatch: RaisedDispatch = (run) =>
              Effect.gen(function* () {
                raisedRun = run;
                isRaisedPhase = true;
                yield* sendInTurn(
                  raisedAlertSends,
                  raisedRecipients,
                  run,
                  () => isRaisedRunOver,
                ).pipe(
                  Effect.andThen(
                    sendInTurn(raisedClearSends, raisedRecipients, run, () => isRaisedRunOver),
                  ),
                  Effect.catchTag("SubscriptionStorageError", () =>
                    // A spent query budget ends the sends; a later read repeats them.
                    Effect.sync(() => {
                      isRaisedRunOver = true;
                    }),
                  ),
                );
                const rows = [...raisedBookkeeping.values()];
                if (rows.length > 0)
                  yield* repository.recordDeliveries(rows, now).pipe(
                    Effect.catchTag("SubscriptionStorageError", () =>
                      Effect.sync(() =>
                        logger.warn("AlertEvaluator: raised delivery bookkeeping not saved", {
                          agencyId: snapshot.agencyId,
                        }),
                      ),
                    ),
                  );
                if (raisedRows.length > 0) yield* observeAbsence(raisedRows);
              });

            // Read when asked for, so a late pass that runs after this returns still counts.
            const summary: EvaluationSummary = {
              get activeAlertsEvaluated() {
                return severeAlerts.length;
              },
              get subscriptionsChecked() {
                return subscriptionsChecked;
              },
              get activePushesSent() {
                return activePushesSent;
              },
              get clearedPushesSent() {
                return clearedPushesSent;
              },
              get expiredSubscriptionsPruned() {
                return expiredSubscriptionsPruned;
              },
              get rejectedSubscriptionsPruned() {
                return rejectedSubscriptionsPruned;
              },
            };
            // Everything the late pass can add to, so a deferred pass runs it afterwards.
            const finish = Effect.gen(function* () {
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
              if (
                observesStationRows ||
                titlePushes.length > 0 ||
                titleClears.length > 0 ||
                titleBookkeeping.size > 0 ||
                titleRows.length > 0
              )
                yield* settleTitles(titleDispatch);
              const hasTripWork =
                tripRows.length > 0 ||
                tripBookkeeping.size > 0 ||
                tripAlertSends.some((queue) => queue.length > 0);
              const deferTrips = evaluationOptions.deferTripDispatch;
              if (hasTripWork) {
                if (deferTrips) deferTrips(tripDispatch);
                else yield* tripDispatch({ failedRecipients: new Set() });
              }
              // Last of all, after trips-only sends.
              const hasRaisedWork =
                raisedRows.length > 0 ||
                raisedBookkeeping.size > 0 ||
                raisedAlertSends.some((queue) => queue.length > 0);
              const deferRaised = evaluationOptions.deferRaisedDispatch;
              if (hasRaisedWork) {
                if (deferRaised) deferRaised(raisedDispatch);
                else yield* raisedDispatch({ failedRecipients: new Set() });
              }
              emit({
                stage: "complete",
                summary: { ...summary },
                elapsedMs: Date.now() - startedAt,
              });
            });
            if (isLateDeferred && latePasses !== undefined) {
              latePasses.defer(
                runFollowUps.pipe(
                  Effect.ensuring(saveBookkeeping),
                  Effect.andThen(finish),
                  Effect.tapError(() => Effect.sync(() => reportFailure(options, snapshot, now))),
                ),
              );
              return summary;
            }
            yield* finish;
            return summary;
          }).pipe(Effect.tapError(() => Effect.sync(() => reportFailure(options, snapshot, now))));
        },
      });
    }),
  );
}
