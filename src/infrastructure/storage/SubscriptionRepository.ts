import { currentLineRefs, currentRouteRefs } from "~/domain/preferences/renamedRoutes";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  MERGED_ALERT_ID_LIMIT,
  UNSENDABLE_DELIVERY_RETENTION_MS,
  type AlertDeliveryRecord,
  type AlertDeliveryStatus,
  type PushRegistrationPolicy,
  type PushSubscriptionRecord,
} from "~/domain/notifications/types";
import {
  PUSH_HARD_FAILURE_LIMIT,
  PUSH_RETRY_COUNT_LIMIT,
  PUSH_RETRY_MAX_DELAY_MS,
  PUSH_RETRY_BASE_DELAY_MS,
  pushRetryDelayMs,
} from "~/domain/notifications/pushRetryPolicy";
import {
  isRaisedIncidentKey,
  RAISED_HOLD_CLAIM_KEY,
  RAISED_INCIDENT_SUFFIX,
} from "~/domain/notifications/raisedIncident";
import { isTargetDebtKey } from "~/domain/notifications/targetDebt";
import { normalizeLocale } from "~/domain/locale";
import {
  isTitleIncidentKey,
  TITLE_HOLD_CLAIM_KEY,
  TITLE_KEY_SUFFIX,
  TITLE_ROW_RANGE,
} from "~/domain/notifications/titleIncident";
import {
  isTripIncidentKey,
  TRIP_HOLD_CLAIM_KEY,
  TRIP_INCIDENT_SUFFIX,
} from "~/domain/notifications/tripIncident";
import {
  CommuteScheduleSchema,
  FavouriteLineRefSchema,
  FavouriteStationRefSchema,
  FavouriteSurfaceRouteRefSchema,
} from "~/domain/preferences/UserPreferences";
import {
  type D1DatabaseBinding,
  type D1PreparedStatement,
  NOTIFICATIONS_BINDING_NAME,
  resolveRuntimeBinding,
} from "./RuntimeBindings";
import { ENSURE_SUBSCRIPTION_SCHEMA_SQL, SUBSCRIPTION_SCHEMA_VERSION } from "./subscriptionSchema";
import { getActiveAgency } from "~/agencies";
import { logger } from "~/infrastructure/logging/logger";
import { getPushRegistrationPolicy } from "~/infrastructure/env/ServerEnv";
import { clientNetworkKey } from "~/infrastructure/http/clientIp";
import type { InvocationBudget } from "~/infrastructure/http/InvocationIo";

export class SubscriptionStorageError extends Data.TaggedError("SubscriptionStorageError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface OutstandingDeliveryTarget {
  readonly agencyId: string;
  readonly subscriptionId: string;
  /** Set when every outstanding row there is an earlier-target debt. */
  readonly isDebtOnly?: boolean;
  /** Set when every outstanding row is for a trips-only notice: the oldest one's delivery. */
  readonly tripOnlySince?: number;
  /** Set when every outstanding row there is a rule-raised notice's or an earlier-target debt. */
  readonly raisedOnly?: boolean;
  /** An entry of its own for station-title rows, which need polling but select no recipient. */
  readonly isStationRows?: boolean;
}

export interface AlertDeliveryClaim {
  readonly agencyId: string;
  readonly alertId: string;
  readonly incidentKey: string;
  readonly subscriptionId: string;
  /** `*` shares a claim across locales for declared v2 incident identities. */
  readonly localeScope: string;
  readonly locale: string;
  readonly phase: "active" | "recovery";
  readonly ownerToken: string;
  readonly claimedAt: number;
  readonly expiresAt: number;
  /** For a late push: a delivery of this incident since then, lapsed or not, refuses it. */
  readonly deliveredSince?: number;
  /** For an all-clear: a row written since it was read refuses it. */
  readonly expectedRevision?: number;
}

export type AlertDeliveryClaimOutcome = Omit<AlertDeliveryRecord, "status"> & {
  readonly status: "active_sent" | "cleared_sent";
};

export interface DeliveryAbsenceUpdate {
  /** The row as read; a row changed since then is left alone. */
  readonly delivery: AlertDeliveryRecord;
  readonly change: "missing" | "present" | "retire";
}

export interface PushFailureUpdate {
  readonly attemptedAt: number;
  readonly hardFailure: boolean;
  readonly retryAfterAt?: number;
  /** Lets a first consecutive failure retry on the next read; later ones still back off. */
  readonly firstRetryAtOnce?: boolean;
}

export interface PushFailureUpdateResult {
  readonly retryAt: number;
  readonly hardFailureCount: number;
}

export interface SubscriptionMutationReservation {
  readonly claimDelivery: SubscriptionRepositoryService["claimDelivery"];
  readonly completeDeliveryClaim: SubscriptionRepositoryService["completeDeliveryClaim"];
  readonly releaseDeliveryClaim: SubscriptionRepositoryService["releaseDeliveryClaim"];
  readonly claimAllClears: SubscriptionRepositoryService["claimAllClears"];
  readonly completeAllClears: SubscriptionRepositoryService["completeAllClears"];
  readonly releaseAllClears: SubscriptionRepositoryService["releaseAllClears"];
  readonly holdTripSends: SubscriptionRepositoryService["holdTripSends"];
  readonly holdPushes: SubscriptionRepositoryService["holdPushes"];
  readonly holdRaisedSends: SubscriptionRepositoryService["holdRaisedSends"];
  readonly deleteSubscriptionByEndpoint: SubscriptionRepositoryService["deleteSubscriptionByEndpoint"];
  readonly recordPushFailure: SubscriptionRepositoryService["recordPushFailure"];
  readonly holdStationSends: SubscriptionRepositoryService["holdStationSends"];
  /** Moves one query this mutation did not spend to a later bookkeeping write. */
  readonly keepDeliveryWrite?: () => DeliveryWriteReservation | undefined;
  readonly release: () => void;
}

export interface DeliveryWriteReservation {
  readonly recordDeliveries: SubscriptionRepositoryService["recordDeliveries"];
  readonly release: () => void;
}

export interface EvaluationLease {
  /** The cadence's recipient cursor, read as the lease was taken. */
  readonly recipientCursor: number;
  /**
   * Frees the lease if this run still owns it and, in the same query, moves the
   * cursor past the recipients the run reached unless another run has moved it.
   */
  readonly release: (processedCount?: number) => Effect.Effect<void, SubscriptionStorageError>;
}

/**
 * `existing` endpoints are re-syncs and never limited; `admitted` consumed one
 * of the client's registrations for the current window.
 */
export type RegistrationAdmission = "existing" | "admitted" | "client_limited" | "instance_full";

export interface SubscriptionRepositoryService {
  /** Reserve the accepted or expired push outcome before contacting its transport. */
  readonly reserveMutation?: () => Effect.Effect<
    SubscriptionMutationReservation,
    SubscriptionStorageError
  >;
  readonly upsertSubscription: (
    sub: PushSubscriptionRecord,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /** Decide whether an endpoint may be stored; the client IP itself is never persisted. */
  readonly admitRegistration: (
    endpoint: string,
    clientIp: string | null,
    policy: PushRegistrationPolicy,
    now: number,
  ) => Effect.Effect<RegistrationAdmission, SubscriptionStorageError>;

  readonly deleteSubscriptionByEndpoint: (
    endpoint: string,
    beforeRevision?: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  readonly deleteSubscriptionById: (id: string) => Effect.Effect<void, SubscriptionStorageError>;

  readonly getActiveSubscriptions: () => Effect.Effect<
    readonly PushSubscriptionRecord[],
    SubscriptionStorageError
  >;

  /**
   * Distinct accepted incident targets belonging to existing subscribers, then one
   * `isStationRows` entry per recipient and agency with an outstanding station-title row.
   */
  readonly getOutstandingDeliveryTargets: () => Effect.Effect<
    readonly OutstandingDeliveryTarget[],
    SubscriptionStorageError
  >;

  readonly recordDelivery: (
    delivery: AlertDeliveryRecord,
    terminalAt?: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Record bookkeeping rows in as few queries as their size allows. A row for a newer
   * delivery, or one already closed, is left alone, and so is a missing subscription.
   * A row written since the given one was read keeps its state: it is not closed but
   * held instead, stays held if either copy is, and keeps the merged IDs of both.
   */
  readonly recordDeliveries: (
    deliveries: readonly AlertDeliveryRecord[],
    terminalAt: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /** Hold back one query so rows collected during dispatch can still be saved. */
  readonly reserveDeliveryWrite?: () => Effect.Effect<
    DeliveryWriteReservation,
    SubscriptionStorageError
  >;

  /** Atomically owns a recipient/incident claim until it is completed or released. */
  readonly claimDelivery: (
    claim: AlertDeliveryClaim,
  ) => Effect.Effect<boolean, SubscriptionStorageError>;

  /** Record an accepted push only while this owner still holds the claim. */
  readonly completeDeliveryClaim: (
    claim: AlertDeliveryClaim,
    delivery: AlertDeliveryClaimOutcome,
  ) => Effect.Effect<boolean, SubscriptionStorageError>;

  /** Release only this owner's claim; an expired owner cannot clear a successor. */
  readonly releaseDeliveryClaim: (
    claim: AlertDeliveryClaim,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Claims, in one query, the rows one all-clear would name, and returns the incident keys
   * it got. The claims are one rider's at one agency, share an owner and moment, and are
   * all rule-raised or all ordinary; each is refused for what `claimDelivery` refuses it.
   */
  readonly claimAllClears: (
    claims: readonly AlertDeliveryClaim[],
  ) => Effect.Effect<readonly string[], SubscriptionStorageError>;

  /** Records an accepted all-clear on every row its owner still holds, and lets them go. */
  readonly completeAllClears: (
    owner: AlertDeliveryClaim,
    clearedAt: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /** Releases every claim this owner holds on the rider's rows. */
  readonly releaseAllClears: (
    owner: AlertDeliveryClaim,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /** An agency's outstanding station-title rows, whoever holds them. */
  readonly getStationDeliveries: (
    agencyId: string,
  ) => Effect.Effect<readonly AlertDeliveryRecord[], SubscriptionStorageError>;

  /**
   * Closes the station-title rows no evaluation would retire: their rider follows no
   * station of that agency, or can never be notified and has held the row eight days.
   */
  readonly retireStrandedStationDeliveries: (
    now: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Refuse this claim's recipient any station-title claim until then. Their other pushes
   * never wait for it, and a later hold replaces an earlier one.
   */
  readonly holdStationSends: (
    claim: AlertDeliveryClaim,
    until: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Refuse this claim's recipient any trips-only claim until then. Their other
   * pushes never wait for it, and a later hold replaces an earlier one.
   */
  readonly holdTripSends: (
    claim: AlertDeliveryClaim,
    until: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Keep every push from this claim's recipient until then, as a push service asked,
   * without counting a retry or a failure. A later wait already stored stays.
   */
  readonly holdPushes: (
    claim: AlertDeliveryClaim,
    until: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Refuse this claim's recipient any rule-raised claim until then. Their other
   * pushes never wait for it, and a later hold replaces an earlier one.
   */
  readonly holdRaisedSends: (
    claim: AlertDeliveryClaim,
    until: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /** Persist a rejected send while this owner still holds its delivery claim. */
  readonly recordPushFailure: (
    claim: AlertDeliveryClaim,
    failure: PushFailureUpdate,
  ) => Effect.Effect<PushFailureUpdateResult | null, SubscriptionStorageError>;

  readonly getDelivery: (
    agencyId: string,
    alertId: string,
    subscriptionId: string,
  ) => Effect.Effect<AlertDeliveryRecord | null, SubscriptionStorageError>;

  readonly getDeliveriesForAlert: (
    agencyId: string,
    alertId: string,
  ) => Effect.Effect<readonly AlertDeliveryRecord[], SubscriptionStorageError>;

  readonly getDeliveriesForSubscription: (
    agencyId: string,
    subscriptionId: string,
  ) => Effect.Effect<readonly AlertDeliveryRecord[], SubscriptionStorageError>;

  /** Outstanding and owed deliveries for an agency's selected recipients, fetched together. */
  readonly getDeliveriesForSubscriptions: (
    agencyId: string,
    subscriptionIds: readonly string[],
  ) => Effect.Effect<readonly AlertDeliveryRecord[], SubscriptionStorageError>;

  /** Apply partial-read observations to outstanding rows. */
  readonly updateDeliveryAbsence: (
    updates: readonly DeliveryAbsenceUpdate[],
    observedAt: number,
  ) => Effect.Effect<void, SubscriptionStorageError>;

  /**
   * Take the single lease under which one evaluation run at a time reads and writes
   * the ledger, reading a recipient cursor in the same query. Null while another run
   * holds it and it has not expired.
   *
   * A run that passes `waitingUntil` has priority: while it is refused, runs that do
   * not pass it are refused too until that time. Zero withdraws the claim.
   */
  readonly acquireEvaluationLease: (
    cursorId: string,
    now: number,
    ttlMs: number,
    waitingUntil?: number,
  ) => Effect.Effect<EvaluationLease | null, SubscriptionStorageError>;

  readonly getRecipientRotationCursor: (
    cursorId: string,
  ) => Effect.Effect<number, SubscriptionStorageError>;
}

/** The cursor row holding the evaluation lease; its cursor is the expiry time. */
const EVALUATION_LEASE_ROW = "evaluation-lease";
const SUBSCRIPTION_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const SUBSCRIPTION_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DELIVERY_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class SubscriptionRepository extends Context.Service<
  SubscriptionRepository,
  SubscriptionRepositoryService
>()("SubscriptionRepository") {}

/** The stored form of a recipient's wait before their next station-title send. */
function stationHoldClaim(claim: AlertDeliveryClaim, until: number): AlertDeliveryClaim {
  return {
    ...claim,
    agencyId: "*",
    incidentKey: TITLE_HOLD_CLAIM_KEY,
    localeScope: "*",
    expiresAt: until,
  };
}

/** The stored form of a recipient's wait before their next trips-only send. */
function tripHoldClaim(claim: AlertDeliveryClaim, until: number): AlertDeliveryClaim {
  return {
    ...claim,
    agencyId: "*",
    incidentKey: TRIP_HOLD_CLAIM_KEY,
    localeScope: "*",
    expiresAt: until,
  };
}

/** The stored form of a recipient's wait before their next rule-raised send. */
function raisedHoldClaim(claim: AlertDeliveryClaim, until: number): AlertDeliveryClaim {
  return {
    ...claim,
    agencyId: "*",
    incidentKey: RAISED_HOLD_CLAIM_KEY,
    localeScope: "*",
    expiresAt: until,
  };
}

/**
 * In-memory implementation of SubscriptionRepository for tests, local
 * development, and incident replay. `now` dates retention pruning, so a replay
 * of a past incident does not expire the subscription it is replaying.
 */
export function createMemorySubscriptionRepository(
  options: { readonly now?: () => number } = {},
): Layer.Layer<SubscriptionRepository> {
  const clock = options.now ?? Date.now;
  const subscriptions = new Map<string, PushSubscriptionRecord>();
  const tombstones = new Map<string, { policyRevision: number; deletedAt: number }>();
  const deliveries = new Map<string, AlertDeliveryRecord>();
  const deliveryClaims = new Map<string, AlertDeliveryClaim>();
  const recipientCursors = new Map<string, number>();
  let evaluationLease: { owner: string; expiresAt: number } | undefined;
  let leaseWaitingUntil = 0;
  const lastDeliveredAt = new Map<string, number>();
  const registrationSalts = new Map<number, string>();
  const registrationCounts = new Map<string, { windowStart: number; count: number }>();
  const deliveryClaimKey = (claim: AlertDeliveryClaim) =>
    JSON.stringify([claim.agencyId, claim.subscriptionId, claim.incidentKey, claim.localeScope]);
  const ownedClaims = (owner: AlertDeliveryClaim) =>
    [...deliveryClaims.values()].filter(
      (claim) =>
        claim.agencyId === owner.agencyId &&
        claim.subscriptionId === owner.subscriptionId &&
        claim.ownerToken === owner.ownerToken,
    );
  // Same row identity as the SQL adapter (ADR-0009): one row per
  // (agency, upstream alert id, subscription). Incident identity lives
  // in the row's incidentKey, resolved by the evaluator — never here.
  const storeDelivery = (delivery: AlertDeliveryRecord) => {
    const key = `${delivery.agencyId}:${delivery.alertId}:${delivery.subscriptionId}`;
    const stored = deliveries.get(key);
    deliveries.set(key, {
      ...delivery,
      locale: normalizeLocale(delivery.locale),
      revision: stored ? (stored.revision ?? 0) + 1 : delivery.revision,
    });
    if (delivery.status === "active_sent")
      lastDeliveredAt.set(delivery.subscriptionId, delivery.deliveredAt);
  };

  return Layer.succeed(
    SubscriptionRepository,
    SubscriptionRepository.of({
      upsertSubscription: (sub) =>
        Effect.sync(() => {
          if ((sub.policyRevision ?? 0) <= (tombstones.get(sub.endpoint)?.policyRevision ?? -1))
            return;
          const existing = subscriptions.get(sub.endpoint);
          const revision = sub.policyRevision ?? 0;
          const current = existing?.policyRevision ?? 0;
          if (!existing || (revision === 0 && current === 0) || revision > current) {
            subscriptions.set(sub.endpoint, {
              ...sub,
              locale: normalizeLocale(sub.locale),
              id: existing?.id ?? sub.id,
              createdAt: existing?.createdAt ?? sub.createdAt,
              pushRetryCount: existing?.pushRetryCount ?? sub.pushRetryCount ?? 0,
              pushHardFailureCount: existing?.pushHardFailureCount ?? sub.pushHardFailureCount ?? 0,
              pushRetryAt: existing?.pushRetryAt ?? sub.pushRetryAt ?? 0,
            });
          }
        }),

      admitRegistration: (endpoint, clientIp, policy, now) =>
        Effect.tryPromise({
          try: async (): Promise<RegistrationAdmission> => {
            if (subscriptions.has(endpoint)) return "existing";
            const windowStart = registrationWindowStart(now, policy);
            for (const start of registrationSalts.keys())
              if (start < windowStart) registrationSalts.delete(start);
            for (const [key, entry] of registrationCounts)
              if (entry.windowStart < windowStart) registrationCounts.delete(key);
            const salt = registrationSalts.get(windowStart) ?? newRegistrationSalt();
            registrationSalts.set(windowStart, salt);
            const key = await registrationClientKey(salt, clientIp);
            const count = registrationCounts.get(key)?.count ?? 0;
            if (count >= policy.perClientLimit) return "client_limited";
            registrationCounts.set(key, { windowStart, count: count + 1 });
            return subscriptions.size >= policy.maxSubscriptions ? "instance_full" : "admitted";
          },
          catch: (cause) =>
            new SubscriptionStorageError({
              message: "Failed to admit push subscription registration",
              cause,
            }),
        }),

      deleteSubscriptionByEndpoint: (endpoint, beforeRevision) =>
        Effect.sync(() => {
          const current = subscriptions.get(endpoint)?.policyRevision ?? 0;
          const revision = beforeRevision ?? current;
          tombstones.set(endpoint, {
            policyRevision: Math.max(tombstones.get(endpoint)?.policyRevision ?? 0, revision),
            deletedAt: Date.now(),
          });
          if (current > revision) return;
          const removed = subscriptions.get(endpoint);
          if (removed) lastDeliveredAt.delete(removed.id);
          subscriptions.delete(endpoint);
        }),

      deleteSubscriptionById: (id) =>
        Effect.sync(() => {
          for (const [endpoint, sub] of subscriptions.entries()) {
            if (sub.id === id) {
              subscriptions.delete(endpoint);
              lastDeliveredAt.delete(id);
              break;
            }
          }
        }),

      getActiveSubscriptions: () =>
        Effect.sync(() => {
          const now = clock();
          const cutoff = now - SUBSCRIPTION_RETENTION_MS;
          const undeliveredCutoff = now - getPushRegistrationPolicy().undeliveredRetentionMs;
          for (const [endpoint, sub] of subscriptions) {
            const delivered = lastDeliveredAt.has(sub.id);
            if (sub.updatedAt < cutoff || (!delivered && sub.createdAt < undeliveredCutoff)) {
              subscriptions.delete(endpoint);
              lastDeliveredAt.delete(sub.id);
            }
          }
          for (const [key, delivery] of deliveries) {
            if (
              delivery.status === "push_owed" &&
              delivery.deliveredAt < now - UNSENDABLE_DELIVERY_RETENTION_MS
            )
              deliveries.set(key, { ...delivery, status: "cleared_silent" });
          }
          for (const [endpoint, tombstone] of tombstones) {
            if (tombstone.deletedAt < cutoff) tombstones.delete(endpoint);
          }
          for (const [key, claim] of deliveryClaims) {
            if (claim.expiresAt <= Date.now()) deliveryClaims.delete(key);
          }
          return Array.from(subscriptions.values());
        }),

      getOutstandingDeliveryTargets: () =>
        Effect.sync(() => {
          const subscriberIds = new Set(Array.from(subscriptions.values(), (sub) => sub.id));
          // Per recipient: whether every row is an earlier-target debt or a rule-raised
          // notice's, which of the two are there, and the oldest trips-only delivery, or null
          // once any other row is outstanding.
          interface Seen {
            leftoverOnly: boolean;
            hasDebt: boolean;
            hasRaised: boolean;
            tripSince: number | null;
          }
          const targets = new Map<string, Map<string, Seen>>();
          for (const delivery of deliveries.values()) {
            if (
              delivery.status !== "active_sent" ||
              isTitleIncidentKey(delivery.incidentKey) ||
              !subscriberIds.has(delivery.subscriptionId)
            )
              continue;
            const ids = targets.get(delivery.agencyId) ?? new Map<string, Seen>();
            const seen = ids.get(delivery.subscriptionId);
            const isTrip = isTripIncidentKey(delivery.incidentKey);
            const isDebt = isTargetDebtKey(delivery.incidentKey);
            const isRaised = isRaisedIncidentKey(delivery.incidentKey);
            ids.set(delivery.subscriptionId, {
              leftoverOnly: (isDebt || isRaised) && (seen?.leftoverOnly ?? true),
              hasDebt: isDebt || (seen?.hasDebt ?? false),
              hasRaised: isRaised || (seen?.hasRaised ?? false),
              tripSince:
                isTrip && (seen === undefined || seen.tripSince !== null)
                  ? Math.min(seen?.tripSince ?? delivery.deliveredAt, delivery.deliveredAt)
                  : null,
            });
            targets.set(delivery.agencyId, ids);
          }
          const stationRows = new Map<string, OutstandingDeliveryTarget>();
          for (const { status, incidentKey, agencyId, subscriptionId } of deliveries.values())
            if (status === "active_sent" && isTitleIncidentKey(incidentKey))
              stationRows.set(JSON.stringify([agencyId, subscriptionId]), {
                agencyId,
                subscriptionId,
                isStationRows: true,
              });
          return [
            ...Array.from(targets, ([agencyId, ids]) =>
              Array.from(ids, ([subscriptionId, seen]) => ({
                agencyId,
                subscriptionId,
                isDebtOnly: (seen.leftoverOnly && seen.hasDebt) || undefined,
                tripOnlySince: seen.tripSince ?? undefined,
                raisedOnly: (seen.leftoverOnly && seen.hasRaised) || undefined,
              })),
            ).flat(),
            ...stationRows.values(),
          ];
        }),

      updateDeliveryAbsence: (updates, observedAt) =>
        Effect.sync(() => {
          for (const { delivery, change } of updates) {
            const key = `${delivery.agencyId}:${delivery.alertId}:${delivery.subscriptionId}`;
            const row = deliveries.get(key);
            if (
              row?.status !== "active_sent" ||
              row.incidentKey !== delivery.incidentKey ||
              row.absentSince !== delivery.absentSince
            )
              continue;
            deliveries.set(key, {
              ...row,
              status: change === "retire" ? "cleared_silent" : row.status,
              absentSince: change === "missing" ? observedAt : undefined,
            });
          }
        }),

      recordDelivery: (delivery) => Effect.sync(() => storeDelivery(delivery)),

      recordDeliveries: (rows, terminalAt) =>
        Effect.sync(() => {
          const subscriberIds = new Set(Array.from(subscriptions.values(), (sub) => sub.id));
          for (const row of rows) {
            if (!subscriberIds.has(row.subscriptionId)) continue;
            const key = `${row.agencyId}:${row.alertId}:${row.subscriptionId}`;
            const stored = deliveries.get(key);
            if (!stored) storeDelivery(row);
            else if (batchMayReplace(row, stored))
              storeDelivery(mergeBatched(row, stored, terminalAt));
          }
        }),

      claimDelivery: (claim) =>
        Effect.sync(() => {
          const subscription = Array.from(subscriptions.values()).find(
            (candidate) => candidate.id === claim.subscriptionId,
          );
          if ((subscription?.pushRetryAt ?? 0) > claim.claimedAt) {
            return false;
          }
          const key = deliveryClaimKey(claim);
          const current = deliveryClaims.get(key);
          if (current !== undefined && current.expiresAt > claim.claimedAt) return false;
          const stationHold = deliveryClaims.get(deliveryClaimKey(stationHoldClaim(claim, 0)));
          if (
            isTitleIncidentKey(claim.incidentKey) &&
            (stationHold?.expiresAt ?? 0) > claim.claimedAt
          )
            return false;
          const tripHold = deliveryClaims.get(deliveryClaimKey(tripHoldClaim(claim, 0)));
          if (isTripIncidentKey(claim.incidentKey) && (tripHold?.expiresAt ?? 0) > claim.claimedAt)
            return false;
          const raisedHold = deliveryClaims.get(deliveryClaimKey(raisedHoldClaim(claim, 0)));
          if (
            isRaisedIncidentKey(claim.incidentKey) &&
            (raisedHold?.expiresAt ?? 0) > claim.claimedAt
          )
            return false;

          const existing = Array.from(deliveries.values()).filter(
            (delivery) =>
              delivery.agencyId === claim.agencyId &&
              delivery.subscriptionId === claim.subscriptionId &&
              delivery.incidentKey === claim.incidentKey &&
              delivery.status === "active_sent",
          );
          if (claim.phase === "active") {
            if (
              existing.some(
                (delivery) =>
                  (delivery.lapsedSince === undefined ||
                    delivery.deliveredAt >= (claim.deliveredSince ?? Infinity)) &&
                  (claim.localeScope === "*" || normalizeLocale(delivery.locale) === claim.locale),
              )
            )
              return false;
          } else if (
            !existing.some(
              (delivery) =>
                delivery.alertId === claim.alertId &&
                normalizeLocale(delivery.locale) === claim.locale &&
                (claim.expectedRevision === undefined ||
                  (delivery.revision ?? 0) === claim.expectedRevision),
            )
          ) {
            return false;
          }

          deliveryClaims.set(key, claim);
          return true;
        }),

      completeDeliveryClaim: (claim, delivery) =>
        Effect.sync(() => {
          const key = deliveryClaimKey(claim);
          const current = deliveryClaims.get(key);
          if (current?.ownerToken !== claim.ownerToken) return false;

          let recorded = false;
          if (delivery.status === "active_sent") {
            const rowKey = `${delivery.agencyId}:${delivery.alertId}:${delivery.subscriptionId}`;
            const stored = deliveries.get(rowKey);
            const outstanding = stored?.status === "active_sent" ? stored : undefined;
            // A trips-only push never takes over the notice's row of another kind.
            if (
              outstanding !== undefined &&
              isTripIncidentKey(delivery.incidentKey) &&
              !isTripIncidentKey(outstanding.incidentKey)
            ) {
              deliveryClaims.delete(key);
              return false;
            }
            deliveries.set(rowKey, {
              ...delivery,
              locale: normalizeLocale(delivery.locale),
              // A newer read may have held or widened the row while this push was in flight.
              lapsedSince:
                (outstanding?.lapsedSince ?? 0) > delivery.deliveredAt
                  ? outstanding!.lapsedSince
                  : delivery.lapsedSince,
              mergedAlertIds: unionAlertIds(delivery.mergedAlertIds, outstanding?.mergedAlertIds),
              revision: stored ? (stored.revision ?? 0) + 1 : undefined,
            });
            recorded = true;
          } else if (delivery.status === "cleared_sent") {
            for (const [rowKey, currentDelivery] of deliveries) {
              if (
                currentDelivery.agencyId === delivery.agencyId &&
                currentDelivery.subscriptionId === delivery.subscriptionId &&
                currentDelivery.incidentKey === delivery.incidentKey &&
                currentDelivery.status === "active_sent" &&
                normalizeLocale(currentDelivery.locale) === normalizeLocale(delivery.locale)
              ) {
                deliveries.set(rowKey, {
                  ...currentDelivery,
                  status: "cleared_sent",
                  deliveredAt: delivery.deliveredAt,
                  revision: (currentDelivery.revision ?? 0) + 1,
                });
                recorded = true;
              }
            }
          }

          if (recorded) {
            const subscription = Array.from(subscriptions.values()).find(
              (currentSubscription) => currentSubscription.id === claim.subscriptionId,
            );
            if (subscription) {
              // A station-title or rule-raised send is extra, so it never ends another
              // push's backoff.
              if (!isTitleIncidentKey(claim.incidentKey) && !isRaisedIncidentKey(claim.incidentKey))
                subscriptions.set(subscription.endpoint, {
                  ...subscription,
                  pushRetryCount: 0,
                  pushHardFailureCount: 0,
                  pushRetryAt: 0,
                });
              lastDeliveredAt.set(subscription.id, delivery.deliveredAt);
            }
          }

          deliveryClaims.delete(key);
          return recorded;
        }),

      holdStationSends: (claim, until) =>
        Effect.sync(() => {
          const hold = stationHoldClaim(claim, until);
          deliveryClaims.set(deliveryClaimKey(hold), hold);
        }),

      holdTripSends: (claim, until) =>
        Effect.sync(() => {
          const hold = tripHoldClaim(claim, until);
          deliveryClaims.set(deliveryClaimKey(hold), hold);
        }),

      holdPushes: (claim, until) =>
        Effect.sync(() => {
          const key = deliveryClaimKey(claim);
          if (deliveryClaims.get(key)?.ownerToken !== claim.ownerToken) return;
          for (const [endpoint, subscription] of subscriptions) {
            if (subscription.id !== claim.subscriptionId) continue;
            subscriptions.set(endpoint, {
              ...subscription,
              pushRetryAt: Math.max(subscription.pushRetryAt ?? 0, until),
            });
          }
        }),

      holdRaisedSends: (claim, until) =>
        Effect.sync(() => {
          const hold = raisedHoldClaim(claim, until);
          deliveryClaims.set(deliveryClaimKey(hold), hold);
        }),

      claimAllClears(claims) {
        return Effect.filter(claims, (claim) => this.claimDelivery(claim)).pipe(
          Effect.map((claimed) => claimed.map(({ incidentKey }) => incidentKey)),
        );
      },

      completeAllClears(owner, clearedAt) {
        return Effect.forEach(
          ownedClaims(owner),
          (claim) =>
            this.completeDeliveryClaim(claim, {
              id: claim.alertId,
              agencyId: claim.agencyId,
              alertId: claim.alertId,
              incidentKey: claim.incidentKey,
              subscriptionId: claim.subscriptionId,
              locale: normalizeLocale(claim.locale),
              status: "cleared_sent",
              deliveredAt: clearedAt,
            }),
          { discard: true },
        );
      },

      releaseAllClears(owner) {
        return Effect.forEach(ownedClaims(owner), (claim) => this.releaseDeliveryClaim(claim), {
          discard: true,
        });
      },

      releaseDeliveryClaim: (claim) =>
        Effect.sync(() => {
          const key = deliveryClaimKey(claim);
          if (deliveryClaims.get(key)?.ownerToken === claim.ownerToken) deliveryClaims.delete(key);
        }),

      recordPushFailure: (claim, failure) =>
        Effect.sync(() => {
          const key = deliveryClaimKey(claim);
          if (deliveryClaims.get(key)?.ownerToken !== claim.ownerToken) return null;
          const existing = Array.from(subscriptions.values()).find(
            (subscription) => subscription.id === claim.subscriptionId,
          );
          if (!existing) return null;
          const retryCount = Math.min((existing.pushRetryCount ?? 0) + 1, PUSH_RETRY_COUNT_LIMIT);
          const hardFailureCount = failure.hardFailure
            ? Math.min((existing.pushHardFailureCount ?? 0) + 1, PUSH_HARD_FAILURE_LIMIT)
            : 0;
          const delay =
            failure.firstRetryAtOnce && retryCount === 1 ? 0 : pushRetryDelayMs(retryCount);
          // A wait stored while this send was in flight is never shortened.
          const retryAt = Math.max(
            failure.attemptedAt + delay,
            failure.retryAfterAt ?? 0,
            existing.pushRetryAt ?? 0,
          );
          subscriptions.set(existing.endpoint, {
            ...existing,
            pushRetryCount: retryCount,
            pushHardFailureCount: hardFailureCount,
            pushRetryAt: retryAt,
          });
          return { retryAt, hardFailureCount };
        }),

      getDelivery: (agencyId, alertId, subscriptionId) =>
        Effect.sync(() => {
          const key = `${agencyId}:${alertId}:${subscriptionId}`;
          return deliveries.get(key) ?? null;
        }),

      getDeliveriesForAlert: (agencyId, alertId) =>
        Effect.sync(() =>
          Array.from(deliveries.values()).filter(
            (d) => d.agencyId === agencyId && d.alertId === alertId,
          ),
        ),

      getDeliveriesForSubscription: (agencyId, subId) =>
        Effect.sync(() =>
          Array.from(deliveries.values()).filter(
            (d) => d.agencyId === agencyId && d.subscriptionId === subId,
          ),
        ),

      getStationDeliveries: (agencyId) =>
        Effect.sync(() =>
          Array.from(deliveries.values()).filter(
            (delivery) =>
              delivery.agencyId === agencyId &&
              delivery.status === "active_sent" &&
              isTitleIncidentKey(delivery.incidentKey),
          ),
        ),

      retireStrandedStationDeliveries: (now) =>
        Effect.sync(() => {
          const riders = new Map(Array.from(subscriptions.values(), (sub) => [sub.id, sub]));
          for (const [key, delivery] of deliveries) {
            const rider = riders.get(delivery.subscriptionId);
            if (
              rider === undefined ||
              delivery.status !== "active_sent" ||
              !isTitleIncidentKey(delivery.incidentKey)
            )
              continue;
            const followsThere = rider.favouriteStations.some(
              (favourite) => favourite.agencyId === delivery.agencyId,
            );
            const canNeverNotify = !rider.commuteSchedules.some(
              (schedule) => schedule.enabled && schedule.days.length > 0,
            );
            const heldSince = delivery.lapsedSince ?? delivery.deliveredAt;
            if (
              !followsThere ||
              (canNeverNotify && now - heldSince >= UNSENDABLE_DELIVERY_RETENTION_MS)
            )
              deliveries.set(key, {
                ...delivery,
                status: "cleared_silent",
                revision: (delivery.revision ?? 0) + 1,
              });
          }
        }),

      getDeliveriesForSubscriptions: (agencyId, subscriptionIds) =>
        Effect.sync(() => {
          const selected = new Set(subscriptionIds);
          return Array.from(deliveries.values()).filter(
            (delivery) =>
              delivery.agencyId === agencyId &&
              selected.has(delivery.subscriptionId) &&
              (delivery.status === "active_sent" || delivery.status === "push_owed"),
          );
        }),

      acquireEvaluationLease: (cursorId, now, ttlMs, waitingUntil) =>
        Effect.sync(() => {
          if (evaluationLease !== undefined && evaluationLease.expiresAt > now) {
            if (waitingUntil !== undefined) leaseWaitingUntil = waitingUntil;
            return null;
          }
          if (waitingUntil === undefined && leaseWaitingUntil > now) return null;
          leaseWaitingUntil = 0;
          const owner = crypto.randomUUID();
          evaluationLease = { owner, expiresAt: now + ttlMs };
          const recipientCursor = recipientCursors.get(cursorId) ?? 0;
          return {
            recipientCursor,
            release: (processedCount) =>
              Effect.sync(() => {
                if (evaluationLease?.owner === owner) evaluationLease = undefined;
                if (
                  processedCount !== undefined &&
                  (recipientCursors.get(cursorId) ?? 0) === recipientCursor
                )
                  recipientCursors.set(cursorId, recipientCursor + Math.max(1, processedCount));
              }),
          };
        }),

      getRecipientRotationCursor: (cursorId) =>
        Effect.sync(() => recipientCursors.get(cursorId) ?? 0),
    }),
  );
}

const isTerminalStatus = (status: AlertDeliveryStatus) =>
  status === "cleared_sent" || status === "cleared_silent";

const isCurrentRead = (row: AlertDeliveryRecord, stored: AlertDeliveryRecord) =>
  row.deliveredAt > stored.deliveredAt || (row.revision ?? 0) === (stored.revision ?? 0);

/** A batched write never replaces a later delivery or reopens a closed row. */
function batchMayReplace(row: AlertDeliveryRecord, stored: AlertDeliveryRecord): boolean {
  if (row.deliveredAt !== stored.deliveredAt) return row.deliveredAt > stored.deliveredAt;
  return isTerminalStatus(row.status) || !isTerminalStatus(stored.status);
}

/**
 * What a permitted batched write leaves. After another write it keeps the held state of
 * both, and a close it cannot apply holds the row so the incident can push again.
 */
function mergeBatched(
  row: AlertDeliveryRecord,
  stored: AlertDeliveryRecord,
  terminalAt: number,
): AlertDeliveryRecord {
  const absentSince = row.deliveredAt > stored.deliveredAt ? row.absentSince : stored.absentSince;
  if (isCurrentRead(row, stored)) return { ...row, absentSince };
  return {
    ...stored,
    lapsedSince:
      stored.lapsedSince ??
      (isTerminalStatus(row.status) && stored.status === "active_sent"
        ? terminalAt
        : row.lapsedSince),
    mergedAlertIds: unionAlertIds(stored.mergedAlertIds, row.mergedAlertIds),
  };
}

function unionAlertIds(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined,
): readonly string[] | undefined {
  const ids = [...new Set([...(first ?? []), ...(second ?? [])])].slice(0, MERGED_ALERT_ID_LIMIT);
  return ids.length > 0 ? ids : undefined;
}

/** SQL for the ordered union of two stored ID lists, capped like `unionAlertIds`. */
const sqlUnionAlertIds = (first: string, second: string) => `
  (SELECT CASE WHEN COUNT(*) = 0 THEN '' ELSE json_group_array(id) END FROM (
    SELECT value AS id FROM (
      SELECT value, key AS position FROM json_each(NULLIF(${first}, ''))
      UNION ALL
      SELECT value, ${MERGED_ALERT_ID_LIMIT} + key FROM json_each(NULLIF(${second}, ''))
    )
    GROUP BY value ORDER BY MIN(position) LIMIT ${MERGED_ALERT_ID_LIMIT}
  ))`;

const encodeAlertIds = (ids: readonly string[] | undefined) =>
  ids?.length ? JSON.stringify(ids) : "";

const encodeAbsentSince = (since: AlertDeliveryRecord["mergedAbsentSince"]) =>
  since && Object.keys(since).length > 0 ? JSON.stringify(since) : "";

function decodeAbsentSince(raw: string | undefined): AlertDeliveryRecord["mergedAbsentSince"] {
  return raw
    ? decodeStoredJson(raw, StoredAbsentSinceSchema, {}, "merged_absent_since")
    : undefined;
}

function decodeAlertIds(raw: string | undefined): readonly string[] | undefined {
  return raw ? decodeStoredJson(raw, StoredAlertIdsSchema, [], "merged_alert_ids") : undefined;
}

function registrationWindowStart(now: number, policy: PushRegistrationPolicy): number {
  return Math.floor(now / policy.windowMs) * policy.windowMs;
}

function newRegistrationSalt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** D1 refuses a bound string over 2,000,000 bytes, so a large batch is split well below it. */
const STATEMENT_PAYLOAD_LIMIT = 500_000;

function statementChunks(rows: readonly (readonly unknown[])[]): string[] {
  const encoder = new TextEncoder();
  const chunks: string[][] = [[]];
  let size = 0;
  for (const row of rows) {
    const json = JSON.stringify(row);
    const bytes = encoder.encode(json).length + 1;
    if (size + bytes > STATEMENT_PAYLOAD_LIMIT && chunks.at(-1)!.length > 0) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(json);
    size += bytes;
  }
  return chunks.map((chunk) => `[${chunk.join(",")}]`);
}

/** Callers without a parseable IP share the empty-network key, which no real address produces. */
async function registrationClientKey(salt: string, clientIp: string | null): Promise<string> {
  const network = (clientIp ? clientNetworkKey(clientIp) : null) ?? "";
  return endpointHash(`${salt}|${network}`);
}

async function endpointHash(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const MemorySubscriptionRepositoryLive = createMemorySubscriptionRepository();

interface RawSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  favourite_lines_json: string | null;
  favourite_stations_json: string | null;
  favourite_routes_json: string | null;
  commute_schedules_json: string;
  timezone: string;
  created_at: number;
  updated_at: number;
  policy_revision?: number;
  locale?: string;
  push_retry_count?: number;
  push_hard_failure_count?: number;
  push_retry_at?: number;
}

function toDeliveryRecord(row: RawDeliveryRow): AlertDeliveryRecord {
  return {
    id: row.id,
    agencyId: row.agency_id,
    alertId: row.alert_id,
    incidentKey: row.incident_key,
    subscriptionId: row.subscription_id,
    lineId: row.line_id ?? undefined,
    routeId: row.route_id ?? undefined,
    status: row.status,
    deliveredAt: row.delivered_at,
    locale: normalizeLocale(row.locale),
    absentSince: row.absent_since || undefined,
    lapsedSince: row.lapsed_since || undefined,
    mergedAlertIds: decodeAlertIds(row.merged_alert_ids),
    mergedAbsentSince: decodeAbsentSince(row.merged_absent_since),
    revision: row.revision || undefined,
  };
}

interface RawDeliveryRow {
  id: string;
  agency_id: string;
  alert_id: string;
  incident_key: string;
  subscription_id: string;
  line_id: string | null;
  route_id: string | null;
  status: AlertDeliveryStatus;
  delivered_at: number;
  locale?: string;
  absent_since?: number;
  lapsed_since?: number;
  merged_alert_ids?: string;
  merged_absent_since?: string;
  revision?: number;
}

const StoredFavouriteLineRefsSchema = Schema.Array(FavouriteLineRefSchema);
const StoredFavouriteStationRefsSchema = Schema.Array(FavouriteStationRefSchema);
const StoredFavouriteSurfaceRoutesSchema = Schema.Array(FavouriteSurfaceRouteRefSchema);
const StoredCommuteSchedulesSchema = Schema.Array(CommuteScheduleSchema);
const StoredAlertIdsSchema = Schema.Array(Schema.String);
const StoredAbsentSinceSchema = Schema.Record(Schema.String, Schema.Number);

function decodeStoredJson<S extends Schema.ConstraintDecoder<unknown>>(
  raw: string | null | undefined,
  schema: S,
  fallback: S["Type"],
  field: string,
): S["Type"] {
  if (!raw) return fallback;
  try {
    return Schema.decodeUnknownSync(schema)(JSON.parse(raw));
  } catch (cause) {
    throw new Error(`Invalid ${field} JSON in push subscription`, { cause });
  }
}

// Share only schema initialization. Policies and fallback timezones remain
// local to each freshly resolved adapter, and bindings can be garbage-collected.
const schemaBootstraps = new WeakMap<D1DatabaseBinding, Promise<void>>();
const subscriptionPrunedAt = new WeakMap<D1DatabaseBinding, number>();

function ensureSubscriptionSchema(binding: D1DatabaseBinding, db = binding): Promise<void> {
  const existing = schemaBootstraps.get(binding);
  if (existing !== undefined) return existing;
  const initialization = (async () => {
    // One read lets a cold isolate skip the bootstrap; a missing table or row predates the marker.
    let meta: { schema_version: number; pruned_at: number } | null = null;
    try {
      meta = await db
        .prepare("SELECT schema_version, pruned_at FROM subscription_meta WHERE id = 1")
        .first<{ schema_version: number; pruned_at: number }>();
    } catch (cause) {
      if (!/no such table/i.test(String(cause))) throw cause;
    }
    // >= tolerates a rolled-back deploy because migrations are additive.
    if (meta !== null && meta.schema_version >= SUBSCRIPTION_SCHEMA_VERSION) {
      subscriptionPrunedAt.set(binding, meta.pruned_at);
      return;
    }
    const previousVersion = meta?.schema_version ?? 0;
    await db.exec(ENSURE_SUBSCRIPTION_SCHEMA_SQL);
    // Inspect all tables in one query. The scheduler shares a bounded query
    // budget with this bootstrap, so each migration column must not add a
    // separate metadata round-trip on a cold invocation.
    const inspectColumns = () =>
      db
        .prepare(
          `SELECT 'push_subscriptions' AS table_name, name FROM pragma_table_info('push_subscriptions')
           UNION ALL
           SELECT 'alert_deliveries' AS table_name, name FROM pragma_table_info('alert_deliveries')
           UNION ALL
           SELECT 'push_subscription_tombstones' AS table_name, name FROM pragma_table_info('push_subscription_tombstones')
           UNION ALL
           SELECT 'worker_recipient_cursors' AS table_name, name FROM pragma_table_info('worker_recipient_cursors')`,
        )
        .all<{ table_name: string; name: string }>();
    const columns = new Map<string, Set<string>>([
      ["push_subscriptions", new Set()],
      ["alert_deliveries", new Set()],
      ["push_subscription_tombstones", new Set()],
      ["worker_recipient_cursors", new Set()],
    ]);
    for (const column of (await inspectColumns()).results ?? []) {
      columns.get(column.table_name)?.add(column.name);
    }
    const columnsToEnsure = [
      ["push_subscriptions", "policy_revision", "INTEGER NOT NULL DEFAULT 0"],
      ["push_subscriptions", "locale", "TEXT NOT NULL DEFAULT 'en-CA'"],
      ["push_subscriptions", "last_delivered_at", "INTEGER NOT NULL DEFAULT 0"],
      ["alert_deliveries", "locale", "TEXT NOT NULL DEFAULT 'en-CA'"],
      ["alert_deliveries", "terminal_at", "INTEGER NOT NULL DEFAULT 0"],
      ["alert_deliveries", "absent_since", "INTEGER NOT NULL DEFAULT 0"],
      ["alert_deliveries", "lapsed_since", "INTEGER NOT NULL DEFAULT 0"],
      ["alert_deliveries", "merged_alert_ids", "TEXT NOT NULL DEFAULT ''"],
      ["alert_deliveries", "merged_absent_since", "TEXT NOT NULL DEFAULT ''"],
      ["alert_deliveries", "revision", "INTEGER NOT NULL DEFAULT 0"],
      ["push_subscription_tombstones", "deleted_at", "INTEGER NOT NULL DEFAULT 0"],
      ["worker_recipient_cursors", "owner_token", "TEXT NOT NULL DEFAULT ''"],
      ["worker_recipient_cursors", "waiting_until", "INTEGER NOT NULL DEFAULT 0"],
    ] as const;
    for (const [table, columnName, definition] of columnsToEnsure) {
      const tableColumns = columns.get(table)!;
      if (tableColumns.has(columnName)) continue;
      let added = false;
      try {
        await db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnName} ${definition}`);
        tableColumns.add(columnName);
        added = true;
      } catch (error) {
        // Another adapter can migrate the same binding concurrently.
        const latest = await inspectColumns();
        const migrated = (latest.results ?? []).some(
          (column) => column.table_name === table && column.name === columnName,
        );
        if (!migrated) throw error;
        tableColumns.add(columnName);
      }
      if (added && table === "push_subscription_tombstones" && columnName === "deleted_at") {
        await db
          .prepare("UPDATE push_subscription_tombstones SET deleted_at = ? WHERE deleted_at = 0")
          .bind(Date.now())
          .run();
      }
    }
    // Rows predating delivery tracking are trusted rather than expired as never
    // delivered. Keyed on the version marker, not the ALTER, so an interrupted
    // migration re-runs the backfill before any adapter can prune.
    if (previousVersion < 2) {
      await db
        .prepare(
          "UPDATE push_subscriptions SET last_delivered_at = updated_at WHERE last_delivered_at = 0",
        )
        .run();
    }
    // The earlier update trigger rewrote the subscriber on every row update.
    if (previousVersion > 0 && previousVersion < 4)
      await db.prepare("DROP TRIGGER IF EXISTS trg_alert_deliveries_update_delivered").run();
    // A trigger records successful pushes so delivery adds no budgeted query.
    for (const [name, event] of [
      ["insert_delivered", "INSERT"],
      ["update_newer", "UPDATE OF status"],
    ] as const) {
      await db
        .prepare(
          `CREATE TRIGGER IF NOT EXISTS trg_alert_deliveries_${name} AFTER ${event} ON alert_deliveries WHEN NEW.status = 'active_sent' BEGIN UPDATE push_subscriptions SET last_delivered_at = NEW.delivered_at WHERE id = NEW.subscription_id AND last_delivered_at < NEW.delivered_at; END`,
        )
        .run();
    }
    // Keep daily retention work scoped to terminal history. Creating this
    // after the lazy column migration lets existing ledgers bootstrap safely.
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_alert_deliveries_terminal ON alert_deliveries(terminal_at, delivered_at) WHERE status IN ('cleared_sent', 'cleared_silent')",
    );
    // Written last so no adapter sees the version before the migrations finish; MAX stops an older deploy lowering it.
    const marked = await db
      .prepare(
        "UPDATE subscription_meta SET schema_version = MAX(schema_version, ?) WHERE id = 1 RETURNING pruned_at",
      )
      .bind(SUBSCRIPTION_SCHEMA_VERSION)
      .first<{ pruned_at: number }>();
    subscriptionPrunedAt.set(binding, marked?.pruned_at ?? 0);
  })().catch((cause) => {
    schemaBootstraps.delete(binding);
    throw cause;
  });
  schemaBootstraps.set(binding, initialization);
  return initialization;
}

async function pruneAgedSubscriptions(binding: D1DatabaseBinding, db: D1DatabaseBinding) {
  const now = Date.now();
  const lastPrune = subscriptionPrunedAt.get(binding);
  if (
    lastPrune !== undefined &&
    now >= lastPrune &&
    now - lastPrune < SUBSCRIPTION_PRUNE_INTERVAL_MS
  )
    return;

  const cutoff = now - SUBSCRIPTION_RETENTION_MS;
  const deliveryCutoff = now - DELIVERY_HISTORY_RETENTION_MS;
  const policy = getPushRegistrationPolicy();
  const currentWindow = registrationWindowStart(now, policy);
  // One batch commits the prune time only with the deletes, so later cold isolates skip the window.
  await db.batch([
    db.prepare("DELETE FROM push_subscriptions WHERE updated_at < ?").bind(cutoff),
    db
      .prepare("DELETE FROM push_subscriptions WHERE last_delivered_at = 0 AND created_at < ?")
      .bind(now - policy.undeliveredRetentionMs),
    db.prepare("DELETE FROM push_registration_counts WHERE window_start < ?").bind(currentWindow),
    db.prepare("DELETE FROM push_registration_windows WHERE window_start < ?").bind(currentWindow),
    db
      .prepare("DELETE FROM push_subscription_tombstones WHERE deleted_at > 0 AND deleted_at < ?")
      .bind(cutoff),
    db.prepare("DELETE FROM alert_delivery_claims WHERE expires_at <= ?").bind(now),
    db
      .prepare(`
      DELETE FROM alert_deliveries
      WHERE status IN ('cleared_sent', 'cleared_silent')
        AND (
          (terminal_at > 0 AND terminal_at < ?)
          OR (terminal_at = 0 AND delivered_at < ?)
        )
    `)
      .bind(deliveryCutoff, deliveryCutoff),
    // The status list matches the partial index, so cleared history is not scanned.
    db
      .prepare(`
      UPDATE alert_deliveries SET status = 'cleared_silent', terminal_at = ?
      WHERE status IN ('active_sent', 'push_owed') AND status = 'push_owed' AND delivered_at < ?
    `)
      .bind(now, now - UNSENDABLE_DELIVERY_RETENTION_MS),
    db.prepare("UPDATE subscription_meta SET pruned_at = ? WHERE id = 1").bind(now),
  ]);
  subscriptionPrunedAt.set(binding, now);
}

/** Count SQL executions, including individual statements inside D1 exec/batch. */
function accountQueries(binding: D1DatabaseBinding, beforeQuery: () => void): D1DatabaseBinding {
  const underlying = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  return {
    prepare: (query) => {
      let statement = binding.prepare(query);
      const accounted: D1PreparedStatement = {
        bind: (...values) => {
          statement = statement.bind(...values);
          underlying.set(accounted, statement);
          return accounted;
        },
        first: (column) => {
          beforeQuery();
          return statement.first(column);
        },
        all: () => {
          beforeQuery();
          return statement.all();
        },
        run: () => {
          beforeQuery();
          return statement.run();
        },
      };
      underlying.set(accounted, statement);
      return accounted;
    },
    exec: (query) => {
      // This repository executes canonical DDL or a single-statement migration.
      const count =
        query === ENSURE_SUBSCRIPTION_SCHEMA_SQL
          ? ENSURE_SUBSCRIPTION_SCHEMA_SQL.split(";\n").filter((sql) => sql.trim()).length
          : 1;
      for (let index = 0; index < count; index += 1) beforeQuery();
      return binding.exec(query);
    },
    batch: (statements) => {
      for (const _ of statements) beforeQuery();
      return binding.batch(statements.map((statement) => underlying.get(statement) ?? statement));
    },
  };
}

/**
 * SQL-backed repository with lazy schema bootstrap shared per binding identity.
 * Concurrent adapters share initialization; rejected initialization is retried
 * on the next operation. Bootstrap errors use each operation's error channel.
 */
export function makeD1SubscriptionRepositoryService(
  binding: D1DatabaseBinding,
  opts: { fallbackTimezone: string | (() => string); readonly queryBudget?: InvocationBudget },
): SubscriptionRepositoryService {
  return makeSqlSubscriptionRepositoryService(binding, {
    fallbackTimezone: opts.fallbackTimezone,
    beforeQuery: opts.queryBudget?.consume,
    mutationBudget: opts.queryBudget,
  });
}

function makeSqlSubscriptionRepositoryService(
  binding: D1DatabaseBinding,
  opts: {
    fallbackTimezone: string | (() => string);
    readonly beforeQuery?: () => void;
    readonly mutationBudget?: InvocationBudget;
  },
): SubscriptionRepositoryService {
  const db = opts.beforeQuery ? accountQueries(binding, opts.beforeQuery) : binding;
  const ensureSchema = () => ensureSubscriptionSchema(binding, db);

  const { fallbackTimezone } = opts;
  const blankTimezone = () =>
    typeof fallbackTimezone === "string" ? fallbackTimezone : fallbackTimezone();
  const mutationBudget = opts.mutationBudget;

  const deliveryWriteReservation = (
    permit: ReturnType<InvocationBudget["reserve"]>,
  ): DeliveryWriteReservation => {
    let used = false;
    return {
      recordDeliveries: makeSqlSubscriptionRepositoryService(binding, {
        fallbackTimezone,
        // A batch too large for one statement spends free queries on the rest.
        beforeQuery: () => {
          if (used) return mutationBudget!.consume();
          used = true;
          permit.consume();
        },
      }).recordDeliveries,
      release: permit.release,
    };
  };

  const releaseOwned = (owner: AlertDeliveryClaim) =>
    db
      .prepare(`
        DELETE FROM alert_delivery_claims
        WHERE agency_id = ? AND subscription_id = ? AND owner_token = ?
      `)
      .bind(owner.agencyId, owner.subscriptionId, owner.ownerToken)
      .run();

  return SubscriptionRepository.of({
    reserveMutation:
      mutationBudget === undefined
        ? undefined
        : () =>
            Effect.tryPromise({
              try: async () => {
                await ensureSchema();
                const budget = mutationBudget;
                const permits: ReturnType<InvocationBudget["reserve"]>[] = [];
                try {
                  // One query claims the incident. Four more cover the largest
                  // outcome: record failure, tombstone, delete the subscriber,
                  // and release its owner claim.
                  for (let index = 0; index < 5; index += 1) permits.push(budget.reserve());
                } catch (cause) {
                  for (const permit of permits) permit.release();
                  throw cause;
                }
                let next = 0;
                const reserved = makeSqlSubscriptionRepositoryService(binding, {
                  fallbackTimezone: opts.fallbackTimezone,
                  beforeQuery: () => {
                    const permit = permits[next++];
                    if (permit === undefined)
                      throw new Error("Notification mutation exceeded its reservation");
                    permit.consume();
                  },
                });
                return {
                  keepDeliveryWrite: () =>
                    permits.length > next ? deliveryWriteReservation(permits.pop()!) : undefined,
                  claimDelivery: reserved.claimDelivery,
                  completeDeliveryClaim: reserved.completeDeliveryClaim,
                  releaseDeliveryClaim: reserved.releaseDeliveryClaim,
                  claimAllClears: reserved.claimAllClears,
                  completeAllClears: reserved.completeAllClears,
                  releaseAllClears: reserved.releaseAllClears,
                  holdTripSends: reserved.holdTripSends,
                  holdPushes: reserved.holdPushes,
                  holdRaisedSends: reserved.holdRaisedSends,
                  recordPushFailure: reserved.recordPushFailure,
                  holdStationSends: reserved.holdStationSends,
                  deleteSubscriptionByEndpoint: reserved.deleteSubscriptionByEndpoint,
                  release: () => {
                    for (const permit of permits) permit.release();
                  },
                };
              },
              catch: (cause) =>
                new SubscriptionStorageError({
                  message: "Failed to reserve notification mutation capacity before push",
                  cause,
                }),
            }),
    reserveDeliveryWrite:
      mutationBudget === undefined
        ? undefined
        : () =>
            Effect.tryPromise({
              try: async () => {
                await ensureSchema();
                return deliveryWriteReservation(mutationBudget.reserve());
              },
              catch: (cause) =>
                new SubscriptionStorageError({
                  message: "Failed to reserve capacity for delivery bookkeeping",
                  cause,
                }),
            }),
    upsertSubscription: (sub) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const query = `
              INSERT INTO push_subscriptions (
                id, endpoint, p256dh, auth, favourite_lines_json, favourite_stations_json,
                favourite_routes_json, commute_schedules_json, timezone, locale, created_at, updated_at, policy_revision
              ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE ? > COALESCE((SELECT policy_revision FROM push_subscription_tombstones WHERE endpoint_hash = ?), -1)
              ON CONFLICT(endpoint) DO UPDATE SET
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                favourite_lines_json = excluded.favourite_lines_json,
                favourite_stations_json = excluded.favourite_stations_json,
                favourite_routes_json = excluded.favourite_routes_json,
                commute_schedules_json = excluded.commute_schedules_json,
                timezone = excluded.timezone,
                locale = excluded.locale,
                updated_at = excluded.updated_at,
                policy_revision = excluded.policy_revision
              WHERE (excluded.policy_revision = 0 AND push_subscriptions.policy_revision = 0)
                 OR excluded.policy_revision > push_subscriptions.policy_revision
            `;

          await db
            .prepare(query)
            .bind(
              sub.id,
              sub.endpoint,
              sub.p256dh,
              sub.auth,
              JSON.stringify(sub.favouriteLines),
              JSON.stringify(sub.favouriteStations),
              JSON.stringify(sub.favouriteSurfaceRoutes),
              JSON.stringify(sub.commuteSchedules),
              sub.timezone,
              normalizeLocale(sub.locale),
              sub.createdAt,
              sub.updatedAt,
              sub.policyRevision ?? 0,
              sub.policyRevision ?? 0,
              await endpointHash(sub.endpoint),
            )
            .run();
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to upsert push subscription",
            cause: err,
          }),
      }),

    admitRegistration: (endpoint, clientIp, policy, now) =>
      Effect.tryPromise({
        try: async (): Promise<RegistrationAdmission> => {
          await ensureSchema();
          const stored = await db
            .prepare("SELECT 1 AS found FROM push_subscriptions WHERE endpoint = ?")
            .bind(endpoint)
            .first<{ found: number }>();
          if (stored) return "existing";

          const windowStart = registrationWindowStart(now, policy);
          // Ended windows go first so their salts cannot link a stored key to an address.
          await db.batch([
            db
              .prepare("DELETE FROM push_registration_counts WHERE window_start < ?")
              .bind(windowStart),
            db
              .prepare("DELETE FROM push_registration_windows WHERE window_start < ?")
              .bind(windowStart),
          ]);
          const window = await db
            .prepare(
              `INSERT INTO push_registration_windows (window_start, salt) VALUES (?, ?)
               ON CONFLICT(window_start) DO UPDATE SET salt = push_registration_windows.salt
               RETURNING salt`,
            )
            .bind(windowStart, newRegistrationSalt())
            .first<{ salt: string }>();
          if (!window) throw new Error("Registration window salt was not stored");
          const counted = await db
            .prepare(
              `INSERT INTO push_registration_counts (client_key, window_start, count) VALUES (?, ?, 1)
               ON CONFLICT(client_key) DO UPDATE SET count = push_registration_counts.count + 1
               WHERE push_registration_counts.count < ?
               RETURNING count`,
            )
            .bind(
              await registrationClientKey(window.salt, clientIp),
              windowStart,
              policy.perClientLimit,
            )
            .first<{ count: number }>();
          if (!counted) return "client_limited";
          // Counted only after the client limit so a limited caller cannot force table scans.
          // Concurrent admissions can overshoot the ceiling by at most their number.
          const total = await db
            .prepare("SELECT COUNT(*) AS total FROM push_subscriptions")
            .first<{ total: number }>();
          return (total?.total ?? 0) >= policy.maxSubscriptions ? "instance_full" : "admitted";
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to admit push subscription registration",
            cause: err,
          }),
      }),

    deleteSubscriptionByEndpoint: (endpoint, beforeRevision) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          // Tombstone and delete commit together. A late INSERT cannot resurrect
          // an older policy after removal; retain only a hash, never credentials.
          await db.batch([
            db
              .prepare(`INSERT INTO push_subscription_tombstones (endpoint_hash, policy_revision, deleted_at)
              VALUES (?, COALESCE(?, (SELECT policy_revision FROM push_subscriptions WHERE endpoint = ?), 0), ?)
              ON CONFLICT(endpoint_hash) DO UPDATE SET policy_revision = MAX(policy_revision, excluded.policy_revision), deleted_at = excluded.deleted_at`)
              .bind(await endpointHash(endpoint), beforeRevision ?? null, endpoint, Date.now()),
            db
              .prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND policy_revision <= ?")
              .bind(endpoint, beforeRevision ?? Number.MAX_SAFE_INTEGER),
          ]);
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to delete push subscription by endpoint",
            cause: err,
          }),
      }),

    deleteSubscriptionById: (id) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(id).run();
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to delete push subscription by id",
            cause: err,
          }),
      }),

    getActiveSubscriptions: () =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          await pruneAgedSubscriptions(binding, db);
          const query = `
              SELECT subscription.id, subscription.endpoint, subscription.p256dh, subscription.auth,
                     subscription.favourite_lines_json, subscription.favourite_stations_json,
                     subscription.favourite_routes_json, subscription.commute_schedules_json,
                     subscription.timezone, subscription.locale, subscription.created_at,
                     subscription.updated_at, subscription.policy_revision,
                     COALESCE(retry.retry_count, 0) AS push_retry_count,
                     COALESCE(retry.hard_failure_count, 0) AS push_hard_failure_count,
                     COALESCE(retry.retry_at, 0) AS push_retry_at
              FROM push_subscriptions AS subscription
              LEFT JOIN push_subscription_retry_state AS retry
                ON retry.subscription_id = subscription.id
            `;
          const result = await db.prepare(query).all<RawSubscriptionRow>();
          const rows = result.results ?? [];

          const subscriptions: PushSubscriptionRecord[] = [];
          let invalidPolicies = 0;
          for (const row of rows) {
            try {
              subscriptions.push({
                id: row.id,
                endpoint: row.endpoint,
                p256dh: row.p256dh,
                auth: row.auth,
                favouriteLines: currentLineRefs(
                  decodeStoredJson(
                    row.favourite_lines_json,
                    StoredFavouriteLineRefsSchema,
                    [],
                    "favourite_lines",
                  ),
                ),
                favouriteStations: decodeStoredJson(
                  row.favourite_stations_json,
                  StoredFavouriteStationRefsSchema,
                  [],
                  "favourite_stations",
                ),
                favouriteSurfaceRoutes: currentRouteRefs(
                  decodeStoredJson(
                    row.favourite_routes_json,
                    StoredFavouriteSurfaceRoutesSchema,
                    [],
                    "favourite_routes",
                  ),
                ),
                commuteSchedules: decodeStoredJson(
                  row.commute_schedules_json,
                  StoredCommuteSchedulesSchema,
                  [],
                  "commute_schedules",
                ),
                timezone: row.timezone || blankTimezone(),
                locale: normalizeLocale(row.locale),
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                policyRevision: row.policy_revision ?? 0,
                pushRetryCount: row.push_retry_count ?? 0,
                pushHardFailureCount: row.push_hard_failure_count ?? 0,
                pushRetryAt: row.push_retry_at ?? 0,
              });
            } catch {
              // Quarantine malformed policy, not the entire subscriber batch.
              // Neither repair nor delete private data without a fresh client sync.
              invalidPolicies++;
            }
          }
          if (invalidPolicies > 0) {
            logger.warn("SubscriptionRepository: invalid subscription policies skipped", {
              count: invalidPolicies,
            });
          }
          return subscriptions;
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to fetch active push subscriptions",
            cause: err,
          }),
      }),

    getOutstandingDeliveryTargets: () =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const result = await db
            .prepare(`
          SELECT delivery.agency_id, delivery.subscription_id,
            MIN(substr(delivery.incident_key, 1, 1) = char(31)
              OR delivery.incident_key LIKE 'v_-%${RAISED_INCIDENT_SUFFIX}%') AS leftover_only,
            MAX(substr(delivery.incident_key, 1, 1) = char(31)) AS has_debt,
            MAX(delivery.incident_key LIKE 'v_-%${RAISED_INCIDENT_SUFFIX}%') AS has_raised,
            CASE WHEN MIN(delivery.incident_key LIKE '%${TRIP_INCIDENT_SUFFIX}'
                AND substr(delivery.incident_key, 1, 1) <> char(31)) = 1
              THEN MIN(delivery.delivered_at) END AS trip_only_since,
            0 AS station_rows
          FROM alert_deliveries AS delivery
          JOIN push_subscriptions AS subscription ON subscription.id = delivery.subscription_id
          WHERE delivery.status = 'active_sent'
            AND delivery.incident_key NOT LIKE '%${TITLE_KEY_SUFFIX}'
          GROUP BY delivery.agency_id, delivery.subscription_id
          UNION ALL
          SELECT DISTINCT agency_id, subscription_id, 0, 0, 0, NULL, 1
          FROM alert_deliveries
          WHERE alert_id >= ? AND alert_id < ? AND status = 'active_sent'
            AND incident_key LIKE '%${TITLE_KEY_SUFFIX}'
        `)
            .bind(...TITLE_ROW_RANGE)
            .all<{
              agency_id: string;
              subscription_id: string;
              leftover_only: number;
              has_debt: number;
              has_raised: number;
              trip_only_since: number | null;
              station_rows: number;
            }>();
          return (result.results ?? []).map((row) => ({
            agencyId: row.agency_id,
            subscriptionId: row.subscription_id,
            isStationRows: row.station_rows === 1 || undefined,
            isDebtOnly: (row.leftover_only === 1 && row.has_debt === 1) || undefined,
            raisedOnly: (row.leftover_only === 1 && row.has_raised === 1) || undefined,
            tripOnlySince: row.trip_only_since ?? undefined,
          }));
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to fetch outstanding notification agencies",
            cause,
          }),
      }),

    acquireEvaluationLease: (cursorId, now, ttlMs, waitingUntil) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          // Held back first, so a run that spends the rest of its budget can still release.
          const permit = mutationBudget?.reserve();
          const owner = crypto.randomUUID();
          const returning = `RETURNING owner_token, (
            SELECT cursor FROM worker_recipient_cursors WHERE cursor_id = ?
          ) AS recipient_cursor`;
          // A refused run with priority writes its claim; any other writes nothing.
          const statement =
            waitingUntil === undefined
              ? db
                  .prepare(`
                    UPDATE worker_recipient_cursors SET owner_token = ?, cursor = ?
                    WHERE cursor_id = '${EVALUATION_LEASE_ROW}'
                      AND cursor <= ? AND waiting_until <= ?
                    ${returning}
                  `)
                  .bind(owner, now + ttlMs, now, now, cursorId)
              : db
                  .prepare(`
                    UPDATE worker_recipient_cursors SET
                      owner_token = CASE WHEN cursor <= ?1 THEN ?2 ELSE owner_token END,
                      waiting_until = CASE WHEN cursor <= ?1 THEN 0 ELSE ?4 END,
                      cursor = CASE WHEN cursor <= ?1 THEN ?3 ELSE cursor END
                    WHERE cursor_id = '${EVALUATION_LEASE_ROW}'
                    ${returning.replace("?", "?5")}
                  `)
                  .bind(now, owner, now + ttlMs, waitingUntil, cursorId);
          let taken: { owner_token: string; recipient_cursor: number | null } | null = null;
          try {
            const row = await statement.first<{
              owner_token: string;
              recipient_cursor: number | null;
            }>();
            if (row?.owner_token === owner) taken = row;
          } finally {
            if (taken === null) permit?.release();
          }
          if (taken === null) return null;
          const recipientCursor = taken.recipient_cursor ?? 0;
          const releaseDb =
            permit === undefined ? db : accountQueries(binding, () => permit.consume());
          return {
            recipientCursor,
            release: (processedCount) =>
              Effect.tryPromise({
                try: async () => {
                  // Without a count no row matches the cadence, so only the lease is freed.
                  await releaseDb
                    .prepare(`
                      UPDATE worker_recipient_cursors
                      SET cursor = CASE WHEN cursor_id = '${EVALUATION_LEASE_ROW}'
                            THEN 0 ELSE cursor + ? END,
                          owner_token = ''
                      WHERE (cursor_id = '${EVALUATION_LEASE_ROW}' AND owner_token = ?)
                        OR (cursor_id = ? AND cursor = ?)
                    `)
                    .bind(
                      Math.max(1, processedCount ?? 0),
                      owner,
                      processedCount === undefined ? null : cursorId,
                      recipientCursor,
                    )
                    .run();
                },
                catch: (cause) =>
                  new SubscriptionStorageError({
                    message: "Failed to release the evaluation lease",
                    cause,
                  }),
              }),
          } satisfies EvaluationLease;
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to acquire the evaluation lease",
            cause,
          }),
      }),

    getRecipientRotationCursor: (cursorId) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const row = await db
            .prepare("SELECT cursor FROM worker_recipient_cursors WHERE cursor_id = ?")
            .bind(cursorId)
            .first<{ cursor: number }>();
          return row?.cursor ?? 0;
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to read Workers recipient rotation",
            cause,
          }),
      }),

    recordDelivery: (delivery, terminalAt) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const query = `
              INSERT INTO alert_deliveries (
                id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id,
                status, delivered_at, locale, terminal_at, absent_since, lapsed_since,
                merged_alert_ids, merged_absent_since, revision
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(agency_id, alert_id, subscription_id) DO UPDATE SET
                incident_key = excluded.incident_key,
                line_id = excluded.line_id,
                route_id = excluded.route_id,
                status = excluded.status,
                delivered_at = excluded.delivered_at,
                locale = excluded.locale,
                terminal_at = excluded.terminal_at,
                absent_since = excluded.absent_since,
                lapsed_since = excluded.lapsed_since,
                merged_alert_ids = excluded.merged_alert_ids,
                merged_absent_since = excluded.merged_absent_since,
                revision = alert_deliveries.revision + 1
            `;
          await db
            .prepare(query)
            .bind(
              delivery.id,
              delivery.agencyId,
              delivery.alertId,
              delivery.incidentKey,
              delivery.subscriptionId,
              delivery.lineId ?? null,
              delivery.routeId ?? null,
              delivery.status,
              delivery.deliveredAt,
              normalizeLocale(delivery.locale),
              isTerminalStatus(delivery.status) ? (terminalAt ?? delivery.deliveredAt) : 0,
              delivery.status === "active_sent" ? (delivery.absentSince ?? 0) : 0,
              delivery.status === "active_sent" ? (delivery.lapsedSince ?? 0) : 0,
              encodeAlertIds(delivery.mergedAlertIds),
              encodeAbsentSince(delivery.mergedAbsentSince),
              delivery.revision ?? 0,
            )
            .run();
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to record alert delivery",
            cause: err,
          }),
      }),

    recordDeliveries: (rows, terminalAt) =>
      rows.length === 0
        ? Effect.void
        : Effect.tryPromise({
            try: async () => {
              await ensureSchema();
              const values = rows.map((delivery) => [
                delivery.id,
                delivery.agencyId,
                delivery.alertId,
                delivery.incidentKey,
                delivery.subscriptionId,
                delivery.lineId ?? null,
                delivery.routeId ?? null,
                delivery.status,
                delivery.deliveredAt,
                normalizeLocale(delivery.locale),
                isTerminalStatus(delivery.status) ? terminalAt : 0,
                delivery.status === "active_sent" ? (delivery.absentSince ?? 0) : 0,
                delivery.status === "active_sent" ? (delivery.lapsedSince ?? 0) : 0,
                encodeAlertIds(delivery.mergedAlertIds),
                encodeAbsentSince(delivery.mergedAbsentSince),
                delivery.revision ?? 0,
              ]);
              // Whether the row is unchanged since it was read, or a newer delivery.
              const current = `(excluded.delivered_at > alert_deliveries.delivered_at
                OR excluded.revision = alert_deliveries.revision)`;
              const replaced = [
                "incident_key",
                "line_id",
                "route_id",
                "status",
                "delivered_at",
                "locale",
                "terminal_at",
                "merged_absent_since",
              ].map(
                (column) =>
                  `${column} = CASE WHEN ${current} THEN excluded.${column} ELSE alert_deliveries.${column} END`,
              );
              // One missing subscription must not fail the foreign key for the whole batch.
              const query = `
                INSERT INTO alert_deliveries (
                  id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id,
                  status, delivered_at, locale, terminal_at, absent_since, lapsed_since,
                  merged_alert_ids, merged_absent_since, revision
                )
                SELECT ${values[0]!.map((_, index) => `json_extract(value, '$[${index}]')`).join(", ")}
                FROM json_each(?)
                WHERE EXISTS (
                  SELECT 1 FROM push_subscriptions
                  WHERE id = json_extract(value, '$[4]')
                )
                ON CONFLICT(agency_id, alert_id, subscription_id) DO UPDATE SET
                  ${replaced.join(",\n                  ")},
                  absent_since = CASE
                    WHEN excluded.delivered_at > alert_deliveries.delivered_at
                    THEN excluded.absent_since ELSE alert_deliveries.absent_since END,
                  lapsed_since = CASE
                    WHEN ${current} THEN excluded.lapsed_since
                    WHEN alert_deliveries.lapsed_since != 0 THEN alert_deliveries.lapsed_since
                    WHEN excluded.status IN ('cleared_sent', 'cleared_silent')
                      AND alert_deliveries.status = 'active_sent' THEN excluded.terminal_at
                    ELSE excluded.lapsed_since END,
                  merged_alert_ids = CASE WHEN ${current} THEN excluded.merged_alert_ids
                    ELSE ${sqlUnionAlertIds("alert_deliveries.merged_alert_ids", "excluded.merged_alert_ids")} END,
                  revision = alert_deliveries.revision + 1
                WHERE excluded.delivered_at > alert_deliveries.delivered_at
                  OR (
                    excluded.delivered_at = alert_deliveries.delivered_at
                    AND (
                      excluded.status IN ('cleared_sent', 'cleared_silent')
                      OR alert_deliveries.status NOT IN ('cleared_sent', 'cleared_silent')
                    )
                  )
              `;
              for (const chunk of statementChunks(values))
                await db.prepare(query).bind(chunk).run();
            },
            catch: (cause) =>
              new SubscriptionStorageError({
                message: "Failed to record alert deliveries",
                cause,
              }),
          }),

    updateDeliveryAbsence: (updates, observedAt) =>
      updates.length === 0
        ? Effect.void
        : Effect.tryPromise({
            try: async () => {
              await ensureSchema();
              const apply = async (
                retire: boolean,
                assignments: string,
                values: readonly number[],
              ) => {
                const rows = updates
                  .filter(({ change }) => (change === "retire") === retire)
                  .map(({ delivery, change }) => [
                    delivery.agencyId,
                    delivery.alertId,
                    delivery.subscriptionId,
                    delivery.incidentKey,
                    delivery.absentSince ?? 0,
                    change === "missing" ? observedAt : 0,
                  ]);
                if (rows.length === 0) return;
                await db
                  .prepare(`
                    UPDATE alert_deliveries
                    SET ${assignments}
                    FROM (
                      SELECT json_extract(value, '$[0]') AS agency_id,
                        json_extract(value, '$[1]') AS alert_id,
                        json_extract(value, '$[2]') AS subscription_id,
                        json_extract(value, '$[3]') AS incident_key,
                        json_extract(value, '$[4]') AS expected_since,
                        json_extract(value, '$[5]') AS next_since
                      FROM json_each(?)
                    ) AS observed
                    WHERE alert_deliveries.agency_id = observed.agency_id
                      AND alert_deliveries.alert_id = observed.alert_id
                      AND alert_deliveries.subscription_id = observed.subscription_id
                      AND alert_deliveries.incident_key = observed.incident_key
                      AND alert_deliveries.absent_since = observed.expected_since
                      AND alert_deliveries.status = 'active_sent'
                  `)
                  .bind(...values, JSON.stringify(rows))
                  .run();
              };
              // Naming status in a marking update would fire its trigger and double the row writes.
              await apply(false, "absent_since = observed.next_since", []);
              await apply(
                true,
                "absent_since = observed.next_since, status = 'cleared_silent', terminal_at = ?",
                [observedAt],
              );
            },
            catch: (cause) =>
              new SubscriptionStorageError({
                message: "Failed to update alert delivery absence",
                cause,
              }),
          }),

    claimDelivery: (claim) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const claimColumns = `
            agency_id, subscription_id, incident_key, locale_scope, alert_id,
            phase, owner_token, claimed_at, expires_at
          `;
          const claimValues = `
            ?, ?, ?, ?, ?, ?, ?, ?, ?
          `;
          const conflict = `
            ON CONFLICT(agency_id, subscription_id, incident_key, locale_scope) DO UPDATE SET
              alert_id = excluded.alert_id,
              phase = excluded.phase,
              owner_token = excluded.owner_token,
              claimed_at = excluded.claimed_at,
              expires_at = excluded.expires_at
            WHERE alert_delivery_claims.expires_at <= excluded.claimed_at
            RETURNING owner_token
          `;

          const baseline =
            claim.phase === "active"
              ? `NOT EXISTS (
                  SELECT 1 FROM alert_deliveries
                  WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                    AND status = 'active_sent' AND (lapsed_since = 0 OR delivered_at >= ?)
                    AND (? = '*' OR locale = ?)
                )`
              : `EXISTS (
                  SELECT 1 FROM alert_deliveries
                  WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                    AND alert_id = ? AND status = 'active_sent' AND locale = ?
                    AND (? < 0 OR revision = ?)
                )`;
          const values =
            claim.phase === "active"
              ? [
                  claim.agencyId,
                  claim.subscriptionId,
                  claim.incidentKey,
                  claim.localeScope,
                  claim.alertId,
                  claim.phase,
                  claim.ownerToken,
                  claim.claimedAt,
                  claim.expiresAt,
                  claim.agencyId,
                  claim.subscriptionId,
                  claim.incidentKey,
                  claim.deliveredSince ?? Number.MAX_SAFE_INTEGER,
                  claim.localeScope,
                  claim.locale,
                ]
              : [
                  claim.agencyId,
                  claim.subscriptionId,
                  claim.incidentKey,
                  claim.localeScope,
                  claim.alertId,
                  claim.phase,
                  claim.ownerToken,
                  claim.claimedAt,
                  claim.expiresAt,
                  claim.agencyId,
                  claim.subscriptionId,
                  claim.incidentKey,
                  claim.alertId,
                  claim.locale,
                  claim.expectedRevision ?? -1,
                  claim.expectedRevision ?? -1,
                ];
          // Only a station-title, trips-only or rule-raised claim waits out its own hold.
          const held = isTitleIncidentKey(claim.incidentKey)
            ? stationHoldClaim(claim, 0)
            : isTripIncidentKey(claim.incidentKey)
              ? tripHoldClaim(claim, 0)
              : isRaisedIncidentKey(claim.incidentKey)
                ? raisedHoldClaim(claim, 0)
                : undefined;
          const sendHold = held
            ? ` AND NOT EXISTS (
                SELECT 1 FROM alert_delivery_claims
                WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                  AND locale_scope = ? AND expires_at > ?
              )`
            : "";
          const sendHoldValues = held
            ? [
                held.agencyId,
                held.subscriptionId,
                held.incidentKey,
                held.localeScope,
                claim.claimedAt,
              ]
            : [];
          const row = await db
            .prepare(`
              INSERT INTO alert_delivery_claims (${claimColumns})
              SELECT ${claimValues}
              WHERE (${baseline}) AND NOT EXISTS (
                SELECT 1 FROM push_subscription_retry_state
                WHERE subscription_id = ? AND retry_at > ?
              )${sendHold}
              ${conflict}
            `)
            .bind(...values, claim.subscriptionId, claim.claimedAt, ...sendHoldValues)
            .first<{ owner_token: string }>();
          return row?.owner_token === claim.ownerToken;
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to claim alert delivery",
            cause,
          }),
      }),

    completeDeliveryClaim: (claim, delivery) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          // A newer read may have held or widened the row while this push was in flight.
          const result =
            delivery.status === "active_sent"
              ? await db
                  .prepare(`
                    INSERT INTO alert_deliveries (
                      id, agency_id, alert_id, incident_key, subscription_id,
                      line_id, route_id, status, delivered_at, locale, terminal_at, lapsed_since,
                      merged_alert_ids
                    )
                    SELECT ?, ?, ?, ?, ?, ?, ?, 'active_sent', ?, ?, 0, ?, ?
                    WHERE EXISTS (
                      SELECT 1 FROM alert_delivery_claims
                      WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                        AND locale_scope = ? AND owner_token = ? AND phase = 'active'
                    )
                    ON CONFLICT(agency_id, alert_id, subscription_id) DO UPDATE SET
                      incident_key = excluded.incident_key,
                      line_id = excluded.line_id,
                      route_id = excluded.route_id,
                      status = excluded.status,
                      delivered_at = excluded.delivered_at,
                      locale = excluded.locale,
                      terminal_at = 0,
                      absent_since = 0,
                      lapsed_since = CASE
                        WHEN alert_deliveries.status = 'active_sent'
                          AND alert_deliveries.lapsed_since > excluded.delivered_at
                        THEN alert_deliveries.lapsed_since ELSE excluded.lapsed_since END,
                      merged_alert_ids = CASE
                        WHEN alert_deliveries.status = 'active_sent' THEN ${sqlUnionAlertIds("excluded.merged_alert_ids", "alert_deliveries.merged_alert_ids")}
                        ELSE excluded.merged_alert_ids END,
                      merged_absent_since = '',
                      revision = alert_deliveries.revision + 1
                    -- A trips-only push never takes over the notice's row of another kind.
                    WHERE NOT (
                      excluded.incident_key LIKE '%${TRIP_INCIDENT_SUFFIX}'
                      AND alert_deliveries.status = 'active_sent'
                      AND alert_deliveries.incident_key NOT LIKE '%${TRIP_INCIDENT_SUFFIX}'
                    )
                    RETURNING id
                  `)
                  .bind(
                    delivery.id,
                    delivery.agencyId,
                    delivery.alertId,
                    delivery.incidentKey,
                    delivery.subscriptionId,
                    delivery.lineId ?? null,
                    delivery.routeId ?? null,
                    delivery.deliveredAt,
                    normalizeLocale(delivery.locale),
                    delivery.lapsedSince ?? 0,
                    encodeAlertIds(delivery.mergedAlertIds),
                    claim.agencyId,
                    claim.subscriptionId,
                    claim.incidentKey,
                    claim.localeScope,
                    claim.ownerToken,
                  )
                  .first<{ id: string }>()
              : await db
                  .prepare(`
                    UPDATE alert_deliveries
                    SET status = 'cleared_sent', delivered_at = ?, locale = ?, terminal_at = ?,
                      revision = revision + 1
                    WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                      AND status = 'active_sent' AND locale = ?
                      AND EXISTS (
                        SELECT 1 FROM alert_delivery_claims
                        WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                          AND locale_scope = ? AND owner_token = ? AND phase = 'recovery'
                      )
                    RETURNING alert_id
                  `)
                  .bind(
                    delivery.deliveredAt,
                    normalizeLocale(delivery.locale),
                    delivery.deliveredAt,
                    delivery.agencyId,
                    delivery.subscriptionId,
                    delivery.incidentKey,
                    normalizeLocale(delivery.locale),
                    claim.agencyId,
                    claim.subscriptionId,
                    claim.incidentKey,
                    claim.localeScope,
                    claim.ownerToken,
                  )
                  .first<{ alert_id: string }>();

          // Record the accepted outcome and clear retry state before releasing
          // the owner claim. If the process stops between them, the ledger
          // suppresses duplicate work after expiry.
          // An expired owner cannot mutate or remove a successor's claim.
          // A station-title or rule-raised send is extra, so it never ends another push's backoff.
          if (
            result !== null &&
            !isTitleIncidentKey(claim.incidentKey) &&
            !isRaisedIncidentKey(claim.incidentKey)
          ) {
            await db
              .prepare("DELETE FROM push_subscription_retry_state WHERE subscription_id = ?")
              .bind(claim.subscriptionId)
              .run();
          }
          await db
            .prepare(`
              DELETE FROM alert_delivery_claims
              WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                AND locale_scope = ? AND owner_token = ?
            `)
            .bind(
              claim.agencyId,
              claim.subscriptionId,
              claim.incidentKey,
              claim.localeScope,
              claim.ownerToken,
            )
            .run();
          return result !== null;
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to complete alert delivery claim",
            cause,
          }),
      }),

    holdStationSends: (claim, until) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const hold = stationHoldClaim(claim, until);
          await db
            .prepare(`
              INSERT INTO alert_delivery_claims (
                agency_id, subscription_id, incident_key, locale_scope, alert_id,
                phase, owner_token, claimed_at, expires_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(agency_id, subscription_id, incident_key, locale_scope)
              DO UPDATE SET expires_at = excluded.expires_at
            `)
            .bind(
              hold.agencyId,
              hold.subscriptionId,
              hold.incidentKey,
              hold.localeScope,
              hold.alertId,
              hold.phase,
              hold.ownerToken,
              hold.claimedAt,
              hold.expiresAt,
            )
            .run();
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to hold station sends",
            cause,
          }),
      }),

    holdTripSends: (claim, until) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const hold = tripHoldClaim(claim, until);
          await db
            .prepare(`
              INSERT INTO alert_delivery_claims (
                agency_id, subscription_id, incident_key, locale_scope, alert_id,
                phase, owner_token, claimed_at, expires_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(agency_id, subscription_id, incident_key, locale_scope)
              DO UPDATE SET expires_at = excluded.expires_at
            `)
            .bind(
              hold.agencyId,
              hold.subscriptionId,
              hold.incidentKey,
              hold.localeScope,
              hold.alertId,
              hold.phase,
              hold.ownerToken,
              hold.claimedAt,
              hold.expiresAt,
            )
            .run();
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to hold trips-only sends",
            cause,
          }),
      }),

    holdPushes: (claim, until) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          await db
            .prepare(`
              INSERT INTO push_subscription_retry_state (
                subscription_id, retry_count, hard_failure_count, retry_at
              )
              SELECT ?, 0, 0, ?
              FROM push_subscriptions AS subscription
              WHERE subscription.id = ?
                AND EXISTS (
                  SELECT 1 FROM alert_delivery_claims
                  WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                    AND locale_scope = ? AND owner_token = ?
                )
              ON CONFLICT(subscription_id) DO UPDATE SET
                retry_at = MAX(push_subscription_retry_state.retry_at, excluded.retry_at)
            `)
            .bind(
              claim.subscriptionId,
              until,
              claim.subscriptionId,
              claim.agencyId,
              claim.subscriptionId,
              claim.incidentKey,
              claim.localeScope,
              claim.ownerToken,
            )
            .run();
        },
        catch: (cause) => new SubscriptionStorageError({ message: "Failed to hold pushes", cause }),
      }),

    holdRaisedSends: (claim, until) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const hold = raisedHoldClaim(claim, until);
          await db
            .prepare(`
              INSERT INTO alert_delivery_claims (
                agency_id, subscription_id, incident_key, locale_scope, alert_id,
                phase, owner_token, claimed_at, expires_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(agency_id, subscription_id, incident_key, locale_scope)
              DO UPDATE SET expires_at = excluded.expires_at
            `)
            .bind(
              hold.agencyId,
              hold.subscriptionId,
              hold.incidentKey,
              hold.localeScope,
              hold.alertId,
              hold.phase,
              hold.ownerToken,
              hold.claimedAt,
              hold.expiresAt,
            )
            .run();
        },
        catch: (cause) =>
          new SubscriptionStorageError({ message: "Failed to hold rule-raised sends", cause }),
      }),

    releaseDeliveryClaim: (claim) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          await db
            .prepare(`
              DELETE FROM alert_delivery_claims
              WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                AND locale_scope = ? AND owner_token = ?
            `)
            .bind(
              claim.agencyId,
              claim.subscriptionId,
              claim.incidentKey,
              claim.localeScope,
              claim.ownerToken,
            )
            .run();
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to release alert delivery claim",
            cause,
          }),
      }),

    claimAllClears: (claims) =>
      Effect.tryPromise({
        try: async () => {
          const owner = claims[0];
          if (!owner) return [];
          await ensureSchema();
          const hold = isRaisedIncidentKey(owner.incidentKey)
            ? raisedHoldClaim(owner, 0)
            : undefined;
          const { results } = await db
            .prepare(`
              INSERT INTO alert_delivery_claims (
                agency_id, subscription_id, incident_key, locale_scope, alert_id,
                phase, owner_token, claimed_at, expires_at
              )
              SELECT ?1, ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                json_extract(value, '$[2]'), 'recovery', ?3, ?4, ?5
              FROM json_each(?6)
              WHERE EXISTS (
                SELECT 1 FROM alert_deliveries
                WHERE agency_id = ?1 AND subscription_id = ?2
                  AND incident_key = json_extract(value, '$[0]')
                  AND alert_id = json_extract(value, '$[2]')
                  AND status = 'active_sent' AND locale = ?7
                  AND (json_extract(value, '$[3]') < 0 OR revision = json_extract(value, '$[3]'))
              ) AND NOT EXISTS (
                SELECT 1 FROM push_subscription_retry_state
                WHERE subscription_id = ?2 AND retry_at > ?4
              ) AND NOT EXISTS (
                SELECT 1 FROM alert_delivery_claims
                WHERE agency_id = ?8 AND subscription_id = ?2 AND incident_key = ?9
                  AND locale_scope = ?10 AND expires_at > ?4
              )
              ON CONFLICT(agency_id, subscription_id, incident_key, locale_scope) DO UPDATE SET
                alert_id = excluded.alert_id,
                phase = excluded.phase,
                owner_token = excluded.owner_token,
                claimed_at = excluded.claimed_at,
                expires_at = excluded.expires_at
              WHERE alert_delivery_claims.expires_at <= excluded.claimed_at
              RETURNING incident_key
            `)
            .bind(
              owner.agencyId,
              owner.subscriptionId,
              owner.ownerToken,
              owner.claimedAt,
              owner.expiresAt,
              JSON.stringify(
                claims.map((claim) => [
                  claim.incidentKey,
                  claim.localeScope,
                  claim.alertId,
                  claim.expectedRevision ?? -1,
                ]),
              ),
              owner.locale,
              // An ordinary all-clear has no hold of its own to wait out.
              hold?.agencyId ?? "",
              hold?.incidentKey ?? "",
              hold?.localeScope ?? "",
            )
            .all<{ incident_key: string }>();
          return results.map((row) => row.incident_key);
        },
        catch: (cause) =>
          new SubscriptionStorageError({ message: "Failed to claim all-clears", cause }),
      }),

    completeAllClears: (owner, clearedAt) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const recorded = await db
            .prepare(`
              UPDATE alert_deliveries
              SET status = 'cleared_sent', delivered_at = ?, terminal_at = ?,
                revision = revision + 1
              WHERE agency_id = ? AND subscription_id = ? AND status = 'active_sent'
                AND locale = ? AND incident_key IN (
                  SELECT incident_key FROM alert_delivery_claims
                  WHERE agency_id = ? AND subscription_id = ? AND owner_token = ?
                    AND phase = 'recovery'
                )
              RETURNING alert_id
            `)
            .bind(
              clearedAt,
              clearedAt,
              owner.agencyId,
              owner.subscriptionId,
              owner.locale,
              owner.agencyId,
              owner.subscriptionId,
              owner.ownerToken,
            )
            .first<{ alert_id: string }>();
          // The outcome comes before the release, as for a single all-clear.
          if (recorded !== null && !isRaisedIncidentKey(owner.incidentKey))
            await db
              .prepare("DELETE FROM push_subscription_retry_state WHERE subscription_id = ?")
              .bind(owner.subscriptionId)
              .run();
          await releaseOwned(owner);
        },
        catch: (cause) =>
          new SubscriptionStorageError({ message: "Failed to complete all-clears", cause }),
      }),

    releaseAllClears: (owner) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          await releaseOwned(owner);
        },
        catch: (cause) =>
          new SubscriptionStorageError({ message: "Failed to release all-clears", cause }),
      }),

    recordPushFailure: (claim, failure) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const retryAfterAt = failure.retryAfterAt ?? 0;
          const row = await db
            .prepare(`
              INSERT INTO push_subscription_retry_state (
                subscription_id, retry_count, hard_failure_count, retry_at
              )
              SELECT ?, 1, ?, MAX(? + ?, ?)
              FROM push_subscriptions AS subscription
              WHERE subscription.id = ?
                AND EXISTS (
                  SELECT 1 FROM alert_delivery_claims
                  WHERE agency_id = ? AND subscription_id = ? AND incident_key = ?
                    AND locale_scope = ? AND owner_token = ?
                )
              ON CONFLICT(subscription_id) DO UPDATE SET
                retry_count = MIN(push_subscription_retry_state.retry_count + 1, ?),
                hard_failure_count = CASE WHEN excluded.hard_failure_count > 0
                  THEN MIN(push_subscription_retry_state.hard_failure_count + 1, ?)
                  ELSE 0 END,
                -- A row that only holds a wait has counted nothing, so this is the first.
                -- A wait stored while this send was in flight is never shortened.
                retry_at = MAX(
                  push_subscription_retry_state.retry_at,
                  CASE WHEN push_subscription_retry_state.retry_count = 0
                    THEN excluded.retry_at
                    ELSE MAX(
                      ? + MIN(?, ? * (1 << MIN(push_subscription_retry_state.retry_count + 1, 6))),
                      ?
                    ) END
                )
              RETURNING retry_at, hard_failure_count
            `)
            .bind(
              claim.subscriptionId,
              failure.hardFailure ? 1 : 0,
              failure.attemptedAt,
              failure.firstRetryAtOnce ? 0 : pushRetryDelayMs(1),
              retryAfterAt,
              claim.subscriptionId,
              claim.agencyId,
              claim.subscriptionId,
              claim.incidentKey,
              claim.localeScope,
              claim.ownerToken,
              PUSH_RETRY_COUNT_LIMIT,
              PUSH_HARD_FAILURE_LIMIT,
              failure.attemptedAt,
              PUSH_RETRY_MAX_DELAY_MS,
              PUSH_RETRY_BASE_DELAY_MS,
              retryAfterAt,
            )
            .first<{ retry_at: number; hard_failure_count: number }>();
          return row ? { retryAt: row.retry_at, hardFailureCount: row.hard_failure_count } : null;
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to record rejected push attempt",
            cause,
          }),
      }),

    getDelivery: (agencyId, alertId, subscriptionId) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const query = `
              SELECT id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id, status, delivered_at, locale, absent_since, lapsed_since, merged_alert_ids, merged_absent_since, revision
              FROM alert_deliveries
              WHERE agency_id = ? AND alert_id = ? AND subscription_id = ?
              LIMIT 1
            `;
          const row = await db
            .prepare(query)
            .bind(agencyId, alertId, subscriptionId)
            .first<RawDeliveryRow>();

          if (!row) return null;

          return {
            id: row.id,
            agencyId: row.agency_id,
            alertId: row.alert_id,
            incidentKey: row.incident_key,
            subscriptionId: row.subscription_id,
            lineId: row.line_id ?? undefined,
            routeId: row.route_id ?? undefined,
            status: row.status,
            deliveredAt: row.delivered_at,
            locale: normalizeLocale(row.locale),
            absentSince: row.absent_since || undefined,
            lapsedSince: row.lapsed_since || undefined,
            mergedAlertIds: decodeAlertIds(row.merged_alert_ids),
            mergedAbsentSince: decodeAbsentSince(row.merged_absent_since),
            revision: row.revision || undefined,
          };
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to get alert delivery",
            cause: err,
          }),
      }),

    getDeliveriesForAlert: (agencyId, alertId) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const query = `
              SELECT id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id, status, delivered_at, locale, absent_since, lapsed_since, merged_alert_ids, merged_absent_since, revision
              FROM alert_deliveries
              WHERE agency_id = ? AND alert_id = ?
            `;
          const result = await db.prepare(query).bind(agencyId, alertId).all<RawDeliveryRow>();
          const rows = result.results ?? [];

          return rows.map((row) => ({
            id: row.id,
            agencyId: row.agency_id,
            alertId: row.alert_id,
            incidentKey: row.incident_key,
            subscriptionId: row.subscription_id,
            lineId: row.line_id ?? undefined,
            routeId: row.route_id ?? undefined,
            status: row.status,
            deliveredAt: row.delivered_at,
            locale: normalizeLocale(row.locale),
            absentSince: row.absent_since || undefined,
            lapsedSince: row.lapsed_since || undefined,
            mergedAlertIds: decodeAlertIds(row.merged_alert_ids),
            mergedAbsentSince: decodeAbsentSince(row.merged_absent_since),
            revision: row.revision || undefined,
          }));
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to get deliveries for alert",
            cause: err,
          }),
      }),

    getDeliveriesForSubscription: (agencyId, subId) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const query = `
              SELECT id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id, status, delivered_at, locale, absent_since, lapsed_since, merged_alert_ids, merged_absent_since, revision
              FROM alert_deliveries
              WHERE agency_id = ? AND subscription_id = ?
            `;
          const result = await db.prepare(query).bind(agencyId, subId).all<RawDeliveryRow>();
          const rows = result.results ?? [];

          return rows.map((row) => ({
            id: row.id,
            agencyId: row.agency_id,
            alertId: row.alert_id,
            incidentKey: row.incident_key,
            subscriptionId: row.subscription_id,
            lineId: row.line_id ?? undefined,
            routeId: row.route_id ?? undefined,
            status: row.status,
            deliveredAt: row.delivered_at,
            locale: normalizeLocale(row.locale),
            absentSince: row.absent_since || undefined,
            lapsedSince: row.lapsed_since || undefined,
            mergedAlertIds: decodeAlertIds(row.merged_alert_ids),
            mergedAbsentSince: decodeAbsentSince(row.merged_absent_since),
            revision: row.revision || undefined,
          }));
        },
        catch: (err) =>
          new SubscriptionStorageError({
            message: "Failed to get deliveries for subscription",
            cause: err,
          }),
      }),

    getStationDeliveries: (agencyId) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          const result = await db
            .prepare(`
              SELECT id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id, status, delivered_at, locale, absent_since, lapsed_since, merged_alert_ids, merged_absent_since, revision
              FROM alert_deliveries
              WHERE alert_id >= ? AND alert_id < ? AND agency_id = ? AND status = 'active_sent'
                AND incident_key LIKE '%${TITLE_KEY_SUFFIX}'
            `)
            .bind(...TITLE_ROW_RANGE, agencyId)
            .all<RawDeliveryRow>();
          return (result.results ?? []).map(toDeliveryRecord);
        },
        catch: (cause) =>
          new SubscriptionStorageError({ message: "Failed to get station deliveries", cause }),
      }),

    retireStrandedStationDeliveries: (now) =>
      Effect.tryPromise({
        try: async () => {
          await ensureSchema();
          // Unreadable preferences close nothing: those rows wait to be reconciled.
          await db
            .prepare(`
              UPDATE alert_deliveries
              SET status = 'cleared_silent', terminal_at = ?, revision = revision + 1
              WHERE alert_id >= ? AND alert_id < ?
                AND status = 'active_sent' AND incident_key LIKE '%${TITLE_KEY_SUFFIX}'
                AND EXISTS (
                  SELECT 1 FROM push_subscriptions AS rider
                  WHERE rider.id = alert_deliveries.subscription_id AND (
                    (json_valid(COALESCE(rider.favourite_stations_json, '[]')) AND NOT EXISTS (
                      SELECT 1 FROM json_each(
                        CASE WHEN json_valid(rider.favourite_stations_json)
                          THEN rider.favourite_stations_json ELSE '[]' END
                      ) AS station
                      WHERE json_extract(station.value, '$.agencyId') = alert_deliveries.agency_id
                    ))
                    OR (
                      COALESCE(NULLIF(alert_deliveries.lapsed_since, 0), alert_deliveries.delivered_at) <= ?
                      AND json_valid(rider.commute_schedules_json) AND NOT EXISTS (
                        SELECT 1 FROM json_each(
                          CASE WHEN json_valid(rider.commute_schedules_json)
                            THEN rider.commute_schedules_json ELSE '[]' END
                        ) AS schedule
                        WHERE json_extract(schedule.value, '$.enabled')
                          AND json_array_length(schedule.value, '$.days') > 0
                      )
                    )
                  )
                )
            `)
            .bind(now, ...TITLE_ROW_RANGE, now - UNSENDABLE_DELIVERY_RETENTION_MS)
            .run();
        },
        catch: (cause) =>
          new SubscriptionStorageError({
            message: "Failed to retire stranded station deliveries",
            cause,
          }),
      }),

    getDeliveriesForSubscriptions: (agencyId, subscriptionIds) =>
      subscriptionIds.length === 0
        ? Effect.succeed([])
        : Effect.tryPromise({
            try: async () => {
              await ensureSchema();
              const result = await db
                .prepare(`
                  SELECT id, agency_id, alert_id, incident_key, subscription_id, line_id, route_id, status, delivered_at, locale, absent_since, lapsed_since, merged_alert_ids, merged_absent_since, revision
                  FROM alert_deliveries
                  WHERE agency_id = ? AND status IN ('active_sent', 'push_owed') AND subscription_id IN (
                    SELECT value FROM json_each(?)
                  )
                `)
                .bind(agencyId, JSON.stringify(subscriptionIds))
                .all<RawDeliveryRow>();
              return (result.results ?? []).map(toDeliveryRecord);
            },
            catch: (err) =>
              new SubscriptionStorageError({
                message: "Failed to get deliveries for selected subscriptions",
                cause: err,
              }),
          }),
  });
}

/**
 * Creates a D1/SQLite-backed SubscriptionRepository layer. Explicit
 * construction only, tests and explicit compositions; production callers use
 * {@link createLiveNotificationsRepositoryLayer}. The caller names the
 * timezone fallback for blank stored `timezone` values, core never invents
 * one.
 */
export function createD1SubscriptionRepository(
  db: D1DatabaseBinding,
  opts: { fallbackTimezone: string },
): Layer.Layer<SubscriptionRepository> {
  return Layer.succeed(SubscriptionRepository, makeD1SubscriptionRepositoryService(db, opts));
}

/**
 * Dedicated notifications DB layer: push subscriptions are global and
 * must not be colocated with an agency's GTFS topology. Uses `DB_NOTIFICATIONS`
 * (`push-notifications-db`) with per-agency fallback handling in RuntimeBindings
 * (`DATA_DIR/push-notifications.db`).
 */
export function createLiveNotificationsRepositoryLayer(
  options: { readonly queryBudget?: InvocationBudget } = {},
): Layer.Layer<SubscriptionRepository> {
  return Layer.effect(
    SubscriptionRepository,
    Effect.gen(function* () {
      // Use the dedicated notifications binding directly, not an agency binding.
      const db = yield* Effect.promise(() => resolveRuntimeBinding(NOTIFICATIONS_BINDING_NAME));
      // Fallback timezone for blank stored values, derived from the active agency on first use:
      // building that agency is most of a new isolate's push run with nobody subscribed.
      const fallbackTimezone = () => getActiveAgency().manifest.timezone ?? "America/Toronto";
      return makeD1SubscriptionRepositoryService(db, {
        fallbackTimezone,
        queryBudget: options.queryBudget,
      });
    }),
  );
}

/**
 * Production SQL-backed SubscriptionRepository layer for TTC. The background
 * evaluation cycle now constructs agency-scoped layers directly;
 * this TTC-named export remains for request-path consumers until pilot
 * agency routing lands.
 *
 * Now points to the dedicated notifications DB, not DB_TTC, so GTFS and push
 * are isolated per user request, agency DBs remain topology-only.
 *
 * The binding election happens lazily INSIDE the layer build
 * via the RuntimeBindings seam, never at module load, so static layer
 * compositions stay alive. There is NO in-memory fallback: a refused election
 * rejects the build loudly and the next attempt retries the ladder
 * (evict-on-failure in the seam). In-memory repositories remain explicit
 * test-tier constructions only.
 */
export const LiveSubscriptionRepositoryLayer: Layer.Layer<SubscriptionRepository> =
  createLiveNotificationsRepositoryLayer();
