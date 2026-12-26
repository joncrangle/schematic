import * as Cause from "effect/Cause";
import { upstreamFetch } from "~/infrastructure/http/upstreamFetch";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { allAgencyIds, getAgencyById, isRegisteredAgency } from "~/agencies";
import {
  createCloudflareInvocationIo,
  createInvocationBudget,
  type InvocationBudget,
} from "~/infrastructure/http/InvocationIo";
import {
  ALERT_EVALUATION_CRON,
  ALERT_TICK_MS,
  EVALUATION_LEASE_MS,
  EVALUATION_RUN_DEADLINE_MS,
  isSlowTick,
  SLOW_ALERT_EVALUATION_CRON,
  TITLE_WORK_START_LIMIT_MS,
  TARGET_DEBT_START_LIMIT_MS,
} from "~/domain/notifications/cron";
import { createHostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";
import { isAlertSourceActive } from "~/infrastructure/realtime/alertSourceActivity";
import { getFeedSecret, getVapidConfig } from "~/infrastructure/env/ServerEnv";
import { logger } from "~/infrastructure/logging/logger";
import { createServerAgencyRuntime } from "~/services/AgencyRuntimeServer";
import {
  agencyTaskRunner,
  type AgencyJobAggregatePolicy,
  type AgencyJobDescriptor,
} from "~/services/AgencyTaskRunner";
import {
  causedByInvocationBudgetExceeded,
  isScheduleActive,
  type EvaluationOptions,
  type RaisedDispatch,
  type LatePasses,
  type TripDispatch,
} from "~/services/notifications/AlertEvaluatorService";
import type { AgencySnapshot } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { TRIP_ONLY_DEFERRAL_MS } from "~/domain/notifications/tripIncident";
import { DEFAULT_UI_LOCALE, normalizeLocale } from "~/domain/locale";
import {
  SubscriptionRepository,
  type EvaluationLease,
  type OutstandingDeliveryTarget,
  type SubscriptionStorageError,
  type SubscriptionRepositoryService,
  createLiveNotificationsRepositoryLayer,
} from "~/infrastructure/storage/SubscriptionRepository";

/** The only cron expressions owned by application code. Keep wrangler.jsonc as the deployment mirror. */
export { ALERT_EVALUATION_CRON, SLOW_ALERT_EVALUATION_CRON } from "~/domain/notifications/cron";

export type CronJob = "evaluate-alerts" | "evaluate-slow-alerts";

// Cadence sets and budget arithmetic live in cycleBudget so scripts and tests
// share them without importing the scheduler's Effect machinery.
import {
  FAST_ALERT_SOURCE_TYPES,
  SLOW_ALERT_SOURCE_TYPES,
  type AlertCadence,
  type AlertSourceType,
} from "./cycleBudget";
export {
  FAST_ALERT_SOURCE_TYPES,
  SLOW_ALERT_SOURCE_TYPES,
  type AlertCadence,
  type AlertSourceType,
};

import {
  type HostingTarget,
  detectHostingTarget,
  resetHostingTargetProbeForTesting,
} from "~/infrastructure/env/hostingTarget";
import { recordedClosureSnapshot } from "./recordedClosures";
export { type HostingTarget, detectHostingTarget };

/** Keeps per-locale failure detail in the log without dumping whole schema causes. */
function summarizeCause(cause: unknown, maxLength = 400): string {
  const text = String(cause).replace(/\s+/g, " ").trim();
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

/** One or more subscription-locale snapshots failed for an agency this cycle. */
export class LocaleEvaluationError extends Data.TaggedError("LocaleEvaluationError")<{
  readonly agencyId: string;
  readonly failedLocales: readonly string[];
  /** One `locale: cause` summary per failed locale so the aggregate log is diagnosable. */
  readonly failures: readonly string[];
}> {
  get message(): string {
    const details = this.failures.length > 0 ? ` (${this.failures.join("; ")})` : "";
    return `ProductionScheduler: snapshot evaluation failed for ${this.agencyId} locales: ${this.failedLocales.join(", ")}${details}`;
  }
}

export interface ScheduledEvent {
  readonly cron: string;
  readonly scheduledTime: number;
}

export interface ScheduledEventContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ScheduledDispatchOperations {
  readonly runEvaluationCycle: typeof runEvaluationCycle;
}

export interface SchedulerStartResult {
  readonly hosting: HostingTarget;
  readonly started: boolean;
}

export function resolveCronJob(cron: string): CronJob | null {
  if (cron === ALERT_EVALUATION_CRON) return "evaluate-alerts";
  if (cron === SLOW_ALERT_EVALUATION_CRON) return "evaluate-slow-alerts";
  return null;
}

/**
 * Bound concurrent agency starts. Each agency separately bounds its source and
 * page fanouts; Workers queues connections while waiting for response headers.
 */
const EVALUATION_CONCURRENCY = 6;
/** Per-host alert requests per job, so a shared vendor host isn't hit all at once. */
const ALERT_HOST_CONCURRENCY = 4;
/**
 * A run that finds the lease held tries again before giving up its tick, so runs that
 * start together take turns. The fast waits end before the next minute's tick. A slow
 * tick would otherwise wait another fifteen minutes, so it claims priority over fast
 * runs and waits longer than a lease can last. Each attempt spends one query.
 */
const FAST_LEASE_WAITS_MS: readonly number[] = [5_000, 10_000, 20_000];
const SLOW_LEASE_WAITS_MS: readonly number[] = [
  5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000,
];
/** A waiting claim lasts this long past its next attempt, then lapses with its run. */
const LEASE_CLAIM_GRACE_MS = 10_000;
/**
 * How long before a commute window opens its agencies are polled again, so the first run
 * inside it finds recent pages. A slow page is read only on its own tick, one of which
 * falls within a full slow interval.
 */
const FAST_POLL_LEAD_MS = 5 * 60_000;
const SLOW_POLL_LEAD_MS = 15 * 60_000;
/** Bound one cursor page while reserving room for ledger and outcome queries. */
const WORKER_RECIPIENT_PAGE_SIZE = 50;

interface NotificationWork {
  readonly subscriptionsByAgency: ReadonlyMap<string, readonly PushSubscriptionRecord[]>;
  readonly outstandingSubscriptionIdsByAgency: ReadonlyMap<string, readonly string[]>;
  readonly providerOffset: number;
  readonly recipientOrder: ReadonlyMap<string, number>;
  readonly processedRecipientIndexes: Set<number>;
  /** How many of the first recipients the cursor rotates through. */
  readonly rotationSize: number;
  readonly repository: SubscriptionRepositoryService;
  /** Recipients whose only outstanding rows in an agency are earlier-target debts. */
  readonly debtOnly: readonly {
    readonly agencyId: string;
    readonly subscription: PushSubscriptionRecord;
  }[];
  /** Recipients whose only outstanding rows in an agency are rule-raised notices or debts. */
  readonly raisedOnly: readonly {
    readonly agencyId: string;
    readonly subscription: PushSubscriptionRecord;
  }[];
}

/** What one invocation's jobs share: its subrequest budget and snapshots worth reading again. */
interface InvocationReads {
  readonly io: ReturnType<typeof invocationIo>;
  /** Successes and failures alike, so no feed is fetched twice. */
  readonly snapshots: Map<string, Promise<AgencySnapshot>>;
  readonly transitQueryBudget?: InvocationBudget;
}

function invocationIo() {
  const cache =
    typeof caches === "undefined"
      ? undefined
      : (caches as CacheStorage & { default?: Cache }).default;
  return detectHostingTarget() === "cloudflare"
    ? createCloudflareInvocationIo({
        fetch: upstreamFetch,
        cache,
        limit: 49,
      })
    : undefined;
}

function recipientKey(agencyId: string, subscriptionId: string): string {
  return JSON.stringify([agencyId, subscriptionId]);
}

function evaluationJob(
  selection: {
    /**
     * Agencies without a runtime-active source of these types are skipped
     * without fetching. Runtime-active means passing isAlertSourceActive
     * (runtimes gating plus base-URL provisioning), not merely declared:
     * an agency whose web board is self-hosted-only counts as fast-only on Workers.
     */
    readonly presenceTypes?: readonly AlertSourceType[];
    /** Cron expression attributed in aggregate logging. */
    readonly cron?: string;
    /** The invocation's stable cadence ordinal shared with recipient selection. */
    readonly cadenceOrdinal?: number;
    readonly notificationWork?: NotificationWork;
    readonly deferAbsenceObservation?: (observation: Effect.Effect<void>) => void;
    readonly deferTitleDispatch?: (dispatch: Effect.Effect<void>) => void;
    readonly titleWorkCutoff?: number;
    readonly deferDebtWork?: EvaluationOptions["deferDebtWork"];
    readonly deferLatePass?: LatePasses;
    readonly reads?: InvocationReads;
    /** Wall-clock time after which no earlier-target send starts. */
    readonly debtStartDeadline?: number;
    /** This job reads only recipients held for an earlier target, and ends by that time. */
    readonly onlyTargetDebts?: boolean;
    readonly deferTripDispatch?: (dispatch: TripDispatch) => void;
    readonly deferRaisedDispatch?: (dispatch: RaisedDispatch) => void;
    /** This job reads only the rule-raised rows of recipients nothing else made due. */
    readonly onlyRaisedRows?: boolean;
    /** When the run's evaluation lease stops covering new work. */
    readonly deadline?: number;
    /** When this tick fired, before any wait for the lease. */
    readonly tickedAt?: number;
  } = {},
  generation?: number,
): AgencyJobDescriptor {
  const hostingTarget = detectHostingTarget();
  const io = selection.reads ? selection.reads.io : invocationIo();
  // Job-scoped so no promise crosses a Workers invocation.
  const alertHostLimiter = createHostConcurrencyLimiter(ALERT_HOST_CONCURRENCY);
  const presenceTypes = selection.presenceTypes;
  const jobCron = selection.cron ?? ALERT_EVALUATION_CRON;
  const jobName =
    jobCron === SLOW_ALERT_EVALUATION_CRON ? "evaluate-slow-alerts" : "evaluate-alerts";
  const cadenceOrdinal =
    selection.cadenceOrdinal ??
    Math.floor(Date.now() / (jobCron === SLOW_ALERT_EVALUATION_CRON ? 900_000 : 60_000));
  const workerRotation = hostingTarget === "cloudflare" ? cadenceOrdinal : undefined;
  return {
    name: jobName,
    cron: jobCron,
    onAggregate: "propagate",
    // Bound agency starts; source and crawl fanouts remain separately bounded.
    // Each selected Workers page costs at most a cache lookup, one upstream
    // request and one cache write. Mixed sources reuse their opposite cadence's
    // recent observation, fetching on a miss. Actual polling and dispatch share
    // a 49-operation budget; exhausted work remains stale or undelivered.
    concurrency: EVALUATION_CONCURRENCY,
    providerOffset: selection.notificationWork?.providerOffset ?? workerRotation ?? 0,
    agencyIds:
      selection.notificationWork &&
      new Set(selection.notificationWork.subscriptionsByAgency.keys()),
    runFirstProviderAlone:
      selection.notificationWork !== undefined &&
      selection.notificationWork.recipientOrder.size > 0,
    run: (provider) => {
      if (generation !== undefined && generation !== schedulerGeneration) {
        return Effect.succeed(undefined);
      }
      if (
        presenceTypes !== undefined &&
        provider.alerts !== undefined &&
        !provider.alerts.some(
          (source) =>
            presenceTypes.includes(source.type) &&
            isAlertSourceActive(source, hostingTarget, getFeedSecret),
        )
      ) {
        logger.debug(
          "ProductionScheduler: agency has no active sources on this cadence, skipping",
          {
            agencyId: provider.manifest.id,
            cron: jobCron,
          },
        );
        return Effect.succeed(undefined);
      }

      const runtime = createServerAgencyRuntime(provider, {
        fetch: io?.fetch ?? upstreamFetch,
        alertSourceTypes: hostingTarget === "cloudflare" ? presenceTypes : undefined,
        alertConditionalCache: io?.cache,
        alertHostLimiter,
      });
      if (!runtime.hasSnapshot) {
        logger.debug("ProductionScheduler: agency exposes no snapshot port, skipping evaluation", {
          agencyId: provider.manifest.id,
        });
        return Effect.succeed(undefined);
      }
      return agencyTaskRunner.getEvaluationStackEffect(provider).pipe(
        Effect.flatMap(({ evaluator }) => {
          const selectedSubscriptions = selection.notificationWork?.subscriptionsByAgency.get(
            provider.manifest.id,
          );
          // Workers already loaded the invocation's validated recipient set.
          // Derive locales from that same snapshot to avoid an unbudgeted
          // repository read and keep feeds aligned with recipients.
          return selectedSubscriptions === undefined
            ? evaluator.getRequiredLocales(provider.manifest.id)
            : Effect.succeed(
                selectedSubscriptions.length === 0
                  ? [DEFAULT_UI_LOCALE]
                  : [
                      ...new Set(
                        selectedSubscriptions.map((subscription) =>
                          normalizeLocale(subscription.locale),
                        ),
                      ),
                    ],
              );
        }),
        Effect.flatMap((locales) =>
          // One locale at a time preserves the six-provider connection ceiling.
          Effect.forEach(
            locales,
            (locale) => {
              const localeRun = Effect.suspend(() => {
                if (generation !== undefined && generation !== schedulerGeneration) {
                  return Effect.succeed(undefined);
                }
                const fetchStartedAt = Date.now();
                const startsBy =
                  selection.onlyTargetDebts || selection.onlyRaisedRows
                    ? selection.debtStartDeadline
                    : undefined;
                if (startsBy !== undefined && fetchStartedAt >= startsBy)
                  return Effect.succeed(undefined);
                logger.debug("ProductionScheduler: snapshot fetch started", {
                  agencyId: provider.manifest.id,
                  locale,
                  fetchStartedAt,
                });
                const fetched = Effect.tryPromise({
                  try: () => {
                    const key = JSON.stringify([provider.manifest.id, locale]);
                    const snapshot =
                      selection.reads?.snapshots.get(key) ?? runtime.getSnapshot(locale);
                    // Kept only where a later pass reads it, to spare memory and subrequests.
                    if (
                      selection.notificationWork?.debtOnly.some(
                        ({ agencyId }) => agencyId === provider.manifest.id,
                      ) ||
                      selection.notificationWork?.raisedOnly.some(
                        ({ agencyId }) => agencyId === provider.manifest.id,
                      )
                    )
                      selection.reads?.snapshots.set(key, snapshot);
                    return snapshot;
                  },
                  catch: (cause) => cause,
                });
                // A slow feed read only for a debt must not hold the run past its start limit.
                const limited =
                  startsBy === undefined
                    ? fetched
                    : Effect.timeout(fetched, startsBy - fetchStartedAt);
                return limited.pipe(
                  Effect.tap((snapshot) =>
                    Effect.sync(() =>
                      logger.info("ProductionScheduler: snapshot received", {
                        agencyId: provider.manifest.id,
                        locale,
                        fetchStartedAt,
                        observedAt: Date.now(),
                        elapsedMs: Date.now() - fetchStartedAt,
                        generatedAt: snapshot.generatedAt,
                        sourceUpdatedAt: snapshot.sourceUpdatedAt,
                        freshness: snapshot.freshness,
                        alertCount: snapshot.alerts.length,
                      }),
                    ),
                  ),
                  Effect.tapError((cause) =>
                    Effect.sync(() =>
                      logger.warn("ProductionScheduler: snapshot fetch failed", {
                        agencyId: provider.manifest.id,
                        locale,
                        fetchStartedAt,
                        observedAt: Date.now(),
                        elapsedMs: Date.now() - fetchStartedAt,
                        err: summarizeCause(cause),
                      }),
                    ),
                  ),
                  // A closed day ends by the clock, and a recorded one starts by it, whatever the sources do.
                  Effect.catch((cause) => {
                    const recorded = recordedClosureSnapshot(
                      provider.manifest,
                      undefined,
                      Date.now(),
                      provider.alerts,
                      locale,
                    );
                    return recorded ? Effect.succeed(recorded) : Effect.fail(cause);
                  }),
                  Effect.flatMap((snapshot) =>
                    Effect.suspend(() =>
                      (generation !== undefined && generation !== schedulerGeneration) ||
                      // A read that came back too late is not evaluated.
                      (selection.onlyRaisedRows &&
                        selection.debtStartDeadline !== undefined &&
                        Date.now() >= selection.debtStartDeadline)
                        ? Effect.succeed(undefined)
                        : Effect.tryPromise({
                            try: () =>
                              agencyTaskRunner.evaluateSnapshot(provider, snapshot, {
                                locale,
                                sendOptions: io?.sendOptions,
                                transitQueryBudget: selection.reads?.transitQueryBudget,
                                subscriptions:
                                  selection.notificationWork?.subscriptionsByAgency.get(
                                    provider.manifest.id,
                                  ),
                                outstandingSubscriptionIds:
                                  selection.notificationWork?.outstandingSubscriptionIdsByAgency.get(
                                    provider.manifest.id,
                                  ),
                                onRecipientProcessed: (agencyId, subscriptionId) => {
                                  const index = selection.notificationWork?.recipientOrder.get(
                                    recipientKey(agencyId, subscriptionId),
                                  );
                                  if (index !== undefined)
                                    selection.notificationWork?.processedRecipientIndexes.add(
                                      index,
                                    );
                                },
                                repository: selection.notificationWork?.repository,
                                deferAbsenceObservation: selection.deferAbsenceObservation,
                                deferTitleDispatch: selection.deferTitleDispatch,
                                titleWorkCutoff: selection.titleWorkCutoff,
                                deferDebtWork: selection.deferDebtWork,
                                deferLatePass: selection.deferLatePass,
                                deferTripDispatch: selection.deferTripDispatch,
                                deferRaisedDispatch: selection.deferRaisedDispatch,
                                onlyRaisedRows: selection.onlyRaisedRows,
                                deadline: selection.deadline,
                                debtStartDeadline: selection.debtStartDeadline,
                                onlyTargetDebts: selection.onlyTargetDebts,
                                tickedAt: selection.tickedAt,
                              }),
                            catch: (cause) => cause,
                          }),
                    ),
                  ),
                );
              });
              return Effect.exit(localeRun).pipe(Effect.map((exit) => ({ locale, exit })));
            },
            { concurrency: 1 },
          ).pipe(
            Effect.flatMap((outcomes) => {
              const failedLocales: string[] = [];
              const failures: string[] = [];
              for (const outcome of outcomes) {
                const exit = outcome.exit;
                if (Exit.isSuccess(exit)) continue;
                failedLocales.push(outcome.locale);
                failures.push(`${outcome.locale}: ${summarizeCause(exit.cause)}`);
              }
              if (failedLocales.length === 0) return Effect.void;
              return Effect.fail(
                new LocaleEvaluationError({
                  agencyId: provider.manifest.id,
                  failedLocales,
                  failures,
                }),
              );
            }),
          ),
        ),
      );
    },
  };
}

/** Ticks this isolate has given up, so a log line shows how often it happens. */
let skippedEvaluationTicks = 0;

/**
 * Runs notification evaluation under the single lease. A tick that cannot take it is
 * skipped: it reads and writes no ledger state, so a later tick finds the same work.
 * `run` fills `reached` once it has picked recipients, and the release rotates past them.
 */
function withEvaluationLease<E>(
  repository: SubscriptionRepositoryService,
  cursorId: string,
  cron: string | undefined,
  run: (
    lease: EvaluationLease,
    deadline: number,
    reached: { count?: () => number },
  ) => Effect.Effect<void, E>,
): Effect.Effect<void, E | SubscriptionStorageError> {
  const isSlow = cron === SLOW_ALERT_EVALUATION_CRON;
  const firstAttemptAt = Date.now();
  const attempt = (waits: readonly number[]): Effect.Effect<void, E | SubscriptionStorageError> =>
    Effect.suspend(() => {
      const startedAt = Date.now();
      const reached: { count?: () => number } = {};
      // Fast runs stand aside until a waiting slow run's next attempt; its last claims nothing.
      const waitingUntil = !isSlow
        ? undefined
        : waits[0] === undefined
          ? 0
          : startedAt + waits[0] + LEASE_CLAIM_GRACE_MS;
      // A slow tick has no near successor, so a failed attempt spends one try, not the run.
      const acquire = repository
        .acquireEvaluationLease(cursorId, startedAt, EVALUATION_LEASE_MS, waitingUntil)
        .pipe(
          Effect.catchTag("SubscriptionStorageError", (error) => {
            if (!isSlow || waits.length === 0) return Effect.fail(error);
            return Effect.sync(() => {
              logger.warn("ProductionScheduler: evaluation lease attempt failed, retrying", {
                cron,
                cause: String(error),
              });
              return null;
            });
          }),
        );
      return Effect.acquireUseRelease(
        acquire,
        (lease) => {
          if (lease !== null) return run(lease, startedAt + EVALUATION_RUN_DEADLINE_MS, reached);
          const [wait, ...later] = waits;
          if (wait !== undefined) return Effect.sleep(wait).pipe(Effect.andThen(attempt(later)));
          return Effect.sync(() => {
            skippedEvaluationTicks += 1;
            logger.warn("ProductionScheduler: evaluation skipped, another run holds the lease", {
              cron,
              waitedMs: Date.now() - firstAttemptAt,
              skippedTicks: skippedEvaluationTicks,
            });
          });
        },
        (lease) =>
          lease === null
            ? Effect.void
            : lease.release(reached.count?.()).pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() =>
                    // The lease expires on its own if this write is lost.
                    logger.warn("ProductionScheduler: evaluation lease not released", {
                      cause: String(cause),
                    }),
                  ),
                ),
              ),
      );
    });
  return attempt(isSlow ? SLOW_LEASE_WAITS_MS : FAST_LEASE_WAITS_MS);
}

/** Closes station-title rows nothing else would, from whatever query budget and time is left. */
function retireStrandedStationRows(now: number, generation: number | undefined) {
  return Effect.gen(function* () {
    if (generation !== undefined && generation !== schedulerGeneration) return;
    if (Date.now() >= now + TITLE_WORK_START_LIMIT_MS) return;
    const repository = yield* SubscriptionRepository;
    yield* repository.retireStrandedStationDeliveries(now);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        logger.warn("ProductionScheduler: stranded station rows not retired", {
          cause: String(cause),
        }),
      ),
    ),
  );
}

/** Counts self-hosted cycles, so a newer one ends an older one's trip-only sends. */
let selfHostedCycle = 0;
const tripSendFibers = new Set<Fiber.Fiber<void>>();

/**
 * Every agency's trip-only or rule-raised sends in turn, none starting once the run is over.
 * A recipient one kind of send failed for is tried no further, and never for another kind.
 */
function sendTrips(
  dispatches: readonly (TripDispatch | RaisedDispatch)[],
  isOver: () => boolean,
  failedRecipients = new Set<string>(),
): Effect.Effect<void> {
  return Effect.forEach(dispatches, (dispatch) => dispatch({ failedRecipients, isOver }), {
    discard: true,
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        logger.warn("ProductionScheduler: trip-only dispatch failed", { cause: String(cause) }),
      ),
    ),
  );
}

/** Runs outside the cycle that queued it, until it ends or the scheduler stops. */
function runApart(sends: Effect.Effect<void>): void {
  const fiber = Effect.runFork(sends);
  tripSendFibers.add(fiber);
  fiber.addObserver(() => tripSendFibers.delete(fiber));
}

function runEvaluationCycleEffect(
  options: {
    readonly onAggregate?: AgencyJobAggregatePolicy;
    readonly presenceTypes?: readonly AlertSourceType[];
    readonly cron?: string;
    readonly scheduledTime?: number;
  } = {},
  generation?: number,
): Effect.Effect<void, unknown> {
  return Effect.suspend(() => {
    if (generation !== undefined && generation !== schedulerGeneration) {
      return Effect.succeed(undefined);
    }
    if (!getVapidConfig()) {
      return Effect.sync(() => {
        logger.warn("ProductionScheduler: VAPID keys not configured, skipping alert evaluation");
      });
    }
    const hostingTarget = detectHostingTarget();
    // Claimed before any feed is read, so an older cycle's trip-only sends stop first.
    const cycle = hostingTarget === "cloudflare" ? selfHostedCycle : ++selfHostedCycle;
    const now = Date.now();
    // A tick the slow cadence shares has a run waiting on the lease, so a fast run that
    // held it for debts would make the slow run claim priority over the next fast tick.
    // Counted from the tick the cron was scheduled for, so a run that starts late cannot push
    // its debt work into the next minute. A clock a little early still names its own tick.
    const sharesSlowTick =
      hostingTarget === "cloudflare" && isSlowTick(options.scheduledTime ?? now);
    const tickedFor = Math.min(options.scheduledTime ?? now, now);
    const debtStartDeadline = tickedFor + (sharesSlowTick ? 0 : TARGET_DEBT_START_LIMIT_MS);
    const cadenceOrdinal = Math.floor(
      now / (options.cron === SLOW_ALERT_EVALUATION_CRON ? 900_000 : 60_000),
    );
    const recipientCursorId =
      options.cron === SLOW_ALERT_EVALUATION_CRON ? "evaluate-slow-alerts" : "evaluate-alerts";
    const selectNotificationWork = (
      repository: SubscriptionRepositoryService,
      recipientCursor: number,
    ) =>
      Effect.gen(function* () {
        const subscriptions = yield* repository.getActiveSubscriptions();
        const targetIds = new Map<string, Set<string>>();
        const outstandingIdsByAgency = new Map<string, Set<string>>();
        // Agencies whose rows a poll may change though it selects no recipient.
        const heldAgencies = new Set<string>();
        const debtOnlyTargets: OutstandingDeliveryTarget[] = [];
        const raisedOnlyTargets: OutstandingDeliveryTarget[] = [];
        // Recipients held only by trips-only rows young enough to wait for a spare place.
        const deferredTargets = new Set<string>();
        const addTarget = (agencyId: string, subscriptionId: string) => {
          const ids = targetIds.get(agencyId) ?? new Set<string>();
          ids.add(subscriptionId);
          targetIds.set(agencyId, ids);
        };
        if (subscriptions.length > 0) {
          for (const target of yield* repository.getOutstandingDeliveryTargets()) {
            heldAgencies.add(target.agencyId);
            if (target.isStationRows) continue;
            // A debt alone takes no poll, page place or ledger read before other work is done.
            // The same goes for a rule-raised notice's row, and the two may share a recipient.
            if (target.raisedOnly) raisedOnlyTargets.push(target);
            if (target.isDebtOnly) debtOnlyTargets.push(target);
            if (target.isDebtOnly || target.raisedOnly) continue;
            addTarget(target.agencyId, target.subscriptionId);
            const ids = outstandingIdsByAgency.get(target.agencyId) ?? new Set<string>();
            ids.add(target.subscriptionId);
            outstandingIdsByAgency.set(target.agencyId, ids);
            if (
              target.tripOnlySince !== undefined &&
              now - target.tripOnlySince < TRIP_ONLY_DEFERRAL_MS
            )
              deferredTargets.add(recipientKey(target.agencyId, target.subscriptionId));
          }
          for (const subscription of subscriptions) {
            for (const favourite of [
              ...subscription.favouriteLines,
              ...subscription.favouriteStations,
              ...subscription.favouriteSurfaceRoutes,
            ])
              addTarget(favourite.agencyId, subscription.id);
          }
        }
        const agencyIds = allAgencyIds();
        const candidates = [...targetIds]
          .flatMap(([agencyId, ids]) => {
            const provider = getAgencyById(agencyId);
            if (provider === undefined) return [];
            if (
              options.presenceTypes !== undefined &&
              provider.alerts !== undefined &&
              !provider.alerts.some(
                (source) =>
                  options.presenceTypes!.includes(source.type) &&
                  isAlertSourceActive(source, hostingTarget, getFeedSecret),
              )
            )
              return [];
            const outstanding = outstandingIdsByAgency.get(agencyId) ?? new Set<string>();
            return subscriptions.flatMap((subscription) => {
              if (!ids.has(subscription.id)) return [];
              const isOutstanding = outstanding.has(subscription.id);
              const isDeferred = deferredTargets.has(recipientKey(agencyId, subscription.id));
              const hasFavourite = [
                ...subscription.favouriteLines,
                ...subscription.favouriteStations,
                ...subscription.favouriteSurfaceRoutes,
              ].some((favourite) => favourite.agencyId === agencyId);
              const isDue =
                (isOutstanding && !isDeferred) ||
                (hasFavourite &&
                  subscription.commuteSchedules.some((schedule) =>
                    isScheduleActive(schedule, subscription.timezone, now),
                  ));
              return isDue || isOutstanding ? [{ agencyId, subscription, isDue }] : [];
            });
          })
          .sort(
            (left, right) =>
              left.agencyId.localeCompare(right.agencyId) ||
              left.subscription.id.localeCompare(right.subscription.id),
          );
        const rotate = <T>(list: readonly T[], count: number) => {
          const start = list.length === 0 ? 0 : recipientCursor % list.length;
          return Array.from(
            { length: Math.min(list.length, count) },
            (_, index) => list[(start + index) % list.length]!,
          );
        };
        // Deferred riders take the places others leave, so they neither delay nor shift
        // another rider's turn.
        const duePage = rotate(
          candidates.filter((candidate) => candidate.isDue),
          WORKER_RECIPIENT_PAGE_SIZE,
        );
        const page = [
          ...duePage,
          ...rotate(
            candidates.filter((candidate) => !candidate.isDue),
            WORKER_RECIPIENT_PAGE_SIZE - duePage.length,
          ),
        ];
        const recipientOrder = new Map(
          page.map(({ agencyId, subscription }, index) => [
            recipientKey(agencyId, subscription.id),
            index,
          ]),
        );
        const processedRecipientIndexes = new Set<number>();
        const firstRecipientAgency = page[0]?.agencyId;
        const providerOffset =
          firstRecipientAgency === undefined
            ? agencyIds.length === 0
              ? 0
              : cadenceOrdinal % agencyIds.length
            : Math.max(0, agencyIds.indexOf(firstRecipientAgency));
        // With every follower's window closed and no row held, a read could change nothing.
        const leadMs =
          options.cron === SLOW_ALERT_EVALUATION_CRON ? SLOW_POLL_LEAD_MS : FAST_POLL_LEAD_MS;
        const polledAgencies = new Set([
          ...heldAgencies,
          ...candidates.map(({ agencyId }) => agencyId),
          ...subscriptions
            .filter((subscription) =>
              subscription.commuteSchedules.some((schedule) =>
                isScheduleActive(schedule, subscription.timezone, now + leadMs),
              ),
            )
            .flatMap((subscription) =>
              [
                ...subscription.favouriteLines,
                ...subscription.favouriteStations,
                ...subscription.favouriteSurfaceRoutes,
              ].map((favourite) => favourite.agencyId),
            ),
        ]);
        const pollAgencyIds = [...targetIds.keys()].filter(
          (agencyId) => isRegisteredAgency(agencyId) && polledAgencies.has(agencyId),
        );
        const subscriptionsByAgency = new Map<string, readonly PushSubscriptionRecord[]>(
          pollAgencyIds.map((agencyId) => [agencyId, []]),
        );
        const selectedOutstandingIds = new Map<string, Set<string>>(
          pollAgencyIds.map((agencyId) => [agencyId, new Set<string>()]),
        );
        for (const { agencyId, subscription } of page) {
          const selected = [...(subscriptionsByAgency.get(agencyId) ?? []), subscription];
          subscriptionsByAgency.set(agencyId, selected);
          if (outstandingIdsByAgency.get(agencyId)?.has(subscription.id)) {
            const ids = selectedOutstandingIds.get(agencyId)!;
            ids.add(subscription.id);
          }
        }
        const subscriptionsById = new Map(
          subscriptions.map((subscription) => [subscription.id, subscription]),
        );
        const debtOnly = debtOnlyTargets.flatMap(({ agencyId, subscriptionId }) => {
          const subscription = subscriptionsById.get(subscriptionId);
          return subscription && isRegisteredAgency(agencyId) ? [{ agencyId, subscription }] : [];
        });
        const raisedOnly = raisedOnlyTargets.flatMap(({ agencyId, subscriptionId }) => {
          const subscription = subscriptionsById.get(subscriptionId);
          return subscription && isRegisteredAgency(agencyId) ? [{ agencyId, subscription }] : [];
        });
        return {
          debtOnly,
          raisedOnly,
          subscriptionsByAgency,
          outstandingSubscriptionIdsByAgency: new Map(
            [...selectedOutstandingIds].map(([agencyId, ids]) => [agencyId, [...ids]]),
          ),
          providerOffset,
          recipientOrder,
          processedRecipientIndexes,
          rotationSize: duePage.length || page.length,
          repository,
        } satisfies NotificationWork;
      });
    // Filled by the run's agencies and played afterwards, outside any lease.
    const titleDispatches: Effect.Effect<void>[] = [];
    /**
     * Evaluates the recipients no agency's own run reached, with whatever is left: those
     * held only for a debt, or only for a rule-raised notice, which a debt may share.
     */
    const evaluateLeftover = (
      kind: "debt" | "raised",
      work: NotificationWork,
      reads: InvocationReads,
      deadline: number | undefined,
      failedRecipients?: Set<string>,
    ) =>
      Effect.suspend(() => {
        const subscriptionsByAgency = new Map<string, PushSubscriptionRecord[]>();
        for (const { agencyId, subscription } of kind === "debt"
          ? work.debtOnly
          : work.raisedOnly) {
          const index = work.recipientOrder.get(recipientKey(agencyId, subscription.id));
          if (index !== undefined && work.processedRecipientIndexes.has(index)) continue;
          const waiting = subscriptionsByAgency.get(agencyId) ?? [];
          subscriptionsByAgency.set(agencyId, [...waiting, subscription]);
        }
        if (subscriptionsByAgency.size === 0) return Effect.void;
        // A budget that runs out cuts off a different recipient each tick.
        for (const [agencyId, waiting] of subscriptionsByAgency) {
          const start = cadenceOrdinal % waiting.length;
          subscriptionsByAgency.set(agencyId, [
            ...waiting.slice(start),
            ...waiting.slice(0, start),
          ]);
        }
        const leftover: NotificationWork = {
          ...work,
          subscriptionsByAgency,
          outstandingSubscriptionIdsByAgency: new Map(
            [...subscriptionsByAgency].map(([agencyId, waiting]) => [
              agencyId,
              waiting.map((subscription) => subscription.id),
            ]),
          ),
          providerOffset: cadenceOrdinal,
          recipientOrder: new Map(),
          processedRecipientIndexes: new Set(),
        };
        // Rule-raised sends the job queues go out when it is done, on the same terms.
        const raisedDispatches: RaisedDispatch[] = [];
        return Effect.tryPromise({
          try: () =>
            agencyTaskRunner.runJob(
              evaluationJob(
                {
                  presenceTypes: options.presenceTypes,
                  cron: options.cron,
                  cadenceOrdinal,
                  notificationWork: leftover,
                  deadline,
                  debtStartDeadline,
                  ...(kind === "debt"
                    ? { onlyTargetDebts: true }
                    : {
                        onlyRaisedRows: true,
                        deferRaisedDispatch: (dispatch: RaisedDispatch) =>
                          raisedDispatches.push(dispatch),
                      }),
                  tickedAt: now,
                  reads,
                },
                generation,
              ),
              { onAggregate: "swallow+debug" },
            ),
          catch: (cause) => cause,
        }).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              sendTrips(raisedDispatches, () => Date.now() >= debtStartDeadline, failedRecipients),
            ),
          ),
        );
      });
    const dispatchEvaluation = (
      notificationWork: NotificationWork | undefined,
      deadline?: number,
      transitQueryBudget?: InvocationBudget,
    ) =>
      Effect.suspend(() => {
        if (
          notificationWork !== undefined &&
          notificationWork.subscriptionsByAgency.size === 0 &&
          notificationWork.debtOnly.length === 0 &&
          notificationWork.raisedOnly.length === 0
        )
          return Effect.void;
        const reads: InvocationReads = {
          io: invocationIo(),
          snapshots: new Map(),
          transitQueryBudget,
        };
        const absenceObservations: Effect.Effect<void>[] = [];
        // Every agency's late pushes and all-clears, played once all current alerts are sent.
        const latePasses: Effect.Effect<void>[] = [];
        const lateWrites = new Set<() => boolean>();
        const sendHold: { isHeld: boolean; release?: () => void } = { isHeld: false };
        // A recipient with an outstanding row may be owed an all-clear, which every agency's reads
        // would otherwise leave too few queries for. Held before any agency reads.
        const holdOutstandingSend = Effect.suspend(() => {
          const repository = notificationWork?.repository;
          if (
            notificationWork === undefined ||
            repository?.reserveMutation === undefined ||
            ![...notificationWork.outstandingSubscriptionIdsByAgency.values()].some(
              (ids) => ids.length > 0,
            )
          )
            return Effect.void;
          sendHold.isHeld = true;
          return repository.reserveMutation().pipe(
            Effect.map((reservation) => {
              sendHold.release = () => {
                sendHold.release = undefined;
                reservation.release();
              };
              // A current push of any agency comes first, so it may take it.
              lateWrites.add(() => {
                if (sendHold.release === undefined) return false;
                sendHold.release();
                return true;
              });
            }),
            Effect.catchTag("SubscriptionStorageError", () =>
              Effect.sync(() => {
                sendHold.isHeld = false;
              }),
            ),
          );
        });
        const debtWork = { write: [] as Effect.Effect<void>[], send: [] as Effect.Effect<void>[] };
        const tripDispatches: TripDispatch[] = [];
        const raisedDispatches: RaisedDispatch[] = [];
        return holdOutstandingSend
          .pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () =>
                  agencyTaskRunner.runJob(
                    evaluationJob(
                      {
                        presenceTypes: options.presenceTypes,
                        cron: options.cron,
                        cadenceOrdinal,
                        notificationWork,
                        deadline,
                        tickedAt: now,
                        deferAbsenceObservation: (observation) =>
                          absenceObservations.push(observation),
                        deferTitleDispatch: (dispatch) => titleDispatches.push(dispatch),
                        titleWorkCutoff: now + TITLE_WORK_START_LIMIT_MS,
                        deferDebtWork: (work, kind) => debtWork[kind].push(work),
                        deferLatePass: {
                          // One agency's failed pass leaves every other agency's to run.
                          defer: (pass) =>
                            latePasses.push(
                              pass.pipe(
                                Effect.catchCause((cause) =>
                                  Effect.sync(() => {
                                    const details = { cause: String(cause) };
                                    // A spent query budget ends a pass as it ends any other work.
                                    if (causedByInvocationBudgetExceeded(Cause.squash(cause)))
                                      logger.debug(
                                        "ProductionScheduler: late push pass failed",
                                        details,
                                      );
                                    else
                                      logger.warn(
                                        "ProductionScheduler: late push pass failed",
                                        details,
                                      );
                                  }),
                                ),
                              ),
                            ),
                          lendableWrites: lateWrites,
                          sendHold,
                        },
                        debtStartDeadline,
                        reads,
                        deferTripDispatch: (dispatch) => tripDispatches.push(dispatch),
                        deferRaisedDispatch: (dispatch) => raisedDispatches.push(dispatch),
                      },
                      generation,
                    ),
                    options,
                  ),
                catch: (cause) => cause,
              }),
            ),
          )
          .pipe(
            Effect.asVoid,
            // Late pushes come first, once every agency's current alerts are sent. Absence
            // bookkeeping then only spends queries that no agency's push needed, and debts,
            // which only add all-clears, spend what that leaves. Recipients here only for a
            // debt come after all of it.
            Effect.ensuring(
              Effect.suspend(() =>
                generation !== undefined && generation !== schedulerGeneration
                  ? Effect.void
                  : Effect.sync(() => sendHold.release?.()).pipe(
                      Effect.andThen(
                        Effect.forEach(
                          // Each list is read when reached, after earlier work has added to it.
                          [latePasses, absenceObservations, debtWork.write, debtWork.send],
                          (list) =>
                            Effect.suspend(() =>
                              Effect.forEach(list, (work) => work, { discard: true }),
                            ),
                          { discard: true },
                        ),
                      ),
                      Effect.andThen(
                        notificationWork === undefined
                          ? Effect.void
                          : evaluateLeftover("debt", notificationWork, reads, deadline),
                      ),
                    ),
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() =>
                    logger.warn("ProductionScheduler: deferred delivery work failed", {
                      cause: String(cause),
                    }),
                  ),
                ),
              ),
            ),
            // Trip-only sends spend only what every agency's other work left over.
            Effect.ensuring(
              Effect.suspend(() => {
                if (generation !== undefined && generation !== schedulerGeneration)
                  return Effect.void;
                if (deadline === undefined) {
                  // No query budget or lease bounds a self-hosted run, and a later tick must
                  // not wait on these sends, so they run apart until the next cycle starts.
                  const isOver = () => selfHostedCycle !== cycle;
                  return Effect.sync(() => runApart(sendTrips(tripDispatches, isOver)));
                }
                // The same start limit as earlier-target all-clears, counted from the tick and
                // zero where the slow cron shares it, so the phases never add up past it.
                return sendTrips(tripDispatches, () => Date.now() >= debtStartDeadline);
              }),
            ),
            // Rule-raised sends, then the rows of recipients only they held, come after all of
            // it, each kind of send failing a recipient apart from the others.
            Effect.ensuring(
              Effect.suspend(() => {
                if (generation !== undefined && generation !== schedulerGeneration)
                  return Effect.void;
                if (deadline === undefined) {
                  const isOver = () => selfHostedCycle !== cycle;
                  return Effect.sync(() => runApart(sendTrips(raisedDispatches, isOver)));
                }
                const isOver = () => Date.now() >= debtStartDeadline;
                const failedRecipients = new Set<string>();
                return sendTrips(raisedDispatches, isOver, failedRecipients).pipe(
                  Effect.andThen(
                    notificationWork === undefined
                      ? Effect.void
                      : evaluateLeftover(
                          "raised",
                          notificationWork,
                          reads,
                          deadline,
                          failedRecipients,
                        ),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.sync(() =>
                      logger.warn("ProductionScheduler: rule-raised work failed", {
                        cause: String(cause),
                      }),
                    ),
                  ),
                );
              }),
            ),
          );
      });
    // Station-title work spends only what every agency's other work left over.
    const dispatchStationWork = Effect.suspend(() =>
      generation !== undefined && generation !== schedulerGeneration
        ? Effect.void
        : Effect.forEach(titleDispatches, (dispatch) => dispatch, { discard: true }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          logger.warn("ProductionScheduler: station-title dispatch failed", {
            cause: String(cause),
          }),
        ),
      ),
    );
    if (hostingTarget !== "cloudflare")
      return dispatchEvaluation(undefined).pipe(
        Effect.ensuring(dispatchStationWork),
        Effect.ensuring(
          retireStrandedStationRows(now, generation).pipe(
            Effect.provide(createLiveNotificationsRepositoryLayer()),
            // A layer that cannot be built is as harmless as a refused query.
            Effect.catchCause(() => Effect.void),
          ),
        ),
      );
    // Workers cadences and isolates overlap, so one run at a time holds the ledger.
    // A self-hosted process already shares its only cycle in flight.
    const queryBudget = createInvocationBudget(50);
    return Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      let tookLease = false;
      yield* withEvaluationLease(
        repository,
        recipientCursorId,
        options.cron,
        (lease, deadline, reached) => {
          tookLease = true;
          return selectNotificationWork(repository, lease.recipientCursor).pipe(
            Effect.flatMap((notificationWork) => {
              // With no candidate recipients there is no rotation to move.
              if (notificationWork.recipientOrder.size > 0)
                reached.count = () =>
                  [...notificationWork.processedRecipientIndexes].filter(
                    (index) => index < notificationWork.rotationSize,
                  ).length;
              return dispatchEvaluation(notificationWork, deadline, queryBudget);
            }),
          );
        },
      ).pipe(
        // After the lease is released, so it never holds another cron's run back. Its
        // claims go by owner token, its rows by revision and its absence marks by their
        // last value, so it is safe beside another run. The cleanup comes last of all.
        Effect.ensuring(
          Effect.suspend(() =>
            tookLease
              ? dispatchStationWork.pipe(
                  Effect.andThen(
                    retireStrandedStationRows(now, generation).pipe(
                      Effect.provideService(SubscriptionRepository, repository),
                    ),
                  ),
                )
              : Effect.void,
          ),
        ),
      );
    }).pipe(Effect.provide(createLiveNotificationsRepositoryLayer({ queryBudget })));
  });
}

interface InFlightEvaluationCycle {
  readonly fiber: Fiber.Fiber<void, unknown>;
  readonly promise: Promise<void>;
}

const inFlightEvaluationCycles = new Map<string, InFlightEvaluationCycle>();

/**
 * Keys the shared in-flight cycle by what it fetches. The fast and slow
 * cadences do different work (different agencies, different snapshots), so
 * collapsing them into one promise would serve one cadence the other's
 * result. Selections that fetch identically share; `onAggregate` is
 * deliberately excluded since it only changes aggregate-error policy, not
 * the snapshot work, and keeps the pre-existing first-caller-wins behavior.
 */
function evaluationCycleKey(options: {
  readonly presenceTypes?: readonly AlertSourceType[];
  readonly cron?: string;
}): string {
  return JSON.stringify({
    presenceTypes: options.presenceTypes ?? null,
    cron: options.cron ?? null,
  });
}

function startEvaluationCycle(
  options: {
    readonly onAggregate?: AgencyJobAggregatePolicy;
    readonly presenceTypes?: readonly AlertSourceType[];
    readonly cron?: string;
    readonly scheduledTime?: number;
  } = {},
  generation?: number,
): Promise<void> {
  if (generation !== undefined && generation !== schedulerGeneration) {
    return Promise.resolve();
  }
  const key = evaluationCycleKey(options);
  const inFlight = inFlightEvaluationCycles.get(key);
  if (inFlight !== undefined) return inFlight.promise;

  const fiber = Effect.runFork(runEvaluationCycleEffect(options, generation));
  const promise = Effect.runPromise(Fiber.join(fiber));
  inFlightEvaluationCycles.set(key, { fiber, promise });
  const clear = () => {
    if (inFlightEvaluationCycles.get(key)?.promise === promise) {
      inFlightEvaluationCycles.delete(key);
    }
  };
  promise.then(clear, clear);
  return promise;
}

/** Options narrowing one alert evaluation cycle to a source cadence. */
export interface EvaluationCycleOptions {
  readonly onAggregate?: AgencyJobAggregatePolicy;
  /**
   * Agencies without a runtime-active source of these types are skipped
   * without fetching. On Workers, agencies must also have an outstanding row, or a
   * current favourite whose commute window is open or about to open.
   * Selected types are polled and recent cached observations of
   * the other types complete the snapshot. Cache misses fetch normally.
   */
  readonly presenceTypes?: readonly AlertSourceType[];
  /** Cron expression attributed in aggregate logging. */
  readonly cron?: string;
  /** When the cron was scheduled to fire; deferred debt work counts its limit from it. */
  readonly scheduledTime?: number;
}

/**
 * Run one alert evaluation. Concurrent callers with the same selection share
 * the active cycle; different cadences run independently. Without a source
 * selection each eligible agency's full snapshot is fetched. Workers select
 * current favourites and outstanding accepted incidents before polling;
 * self-hosted callers continue evaluating every registered agency.
 */
export function runEvaluationCycle(options: EvaluationCycleOptions = {}): Promise<void> {
  return startEvaluationCycle(options);
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let alertWarmupTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerGeneration = 0;

export function startSelfHostedScheduler(intervalMs = ALERT_TICK_MS): void {
  if (
    typeof window !== "undefined" ||
    detectHostingTarget() === "cloudflare" ||
    schedulerTimer !== null
  ) {
    return;
  }
  schedulerGeneration += 1;
  const generation = schedulerGeneration;
  logger.info(
    `ProductionScheduler: starting self-hosted background alert scheduler (${intervalMs / 1000}s interval)`,
  );

  alertWarmupTimer = setTimeout(() => {
    alertWarmupTimer = null;
    if (generation !== schedulerGeneration) return;
    startEvaluationCycle({ onAggregate: "swallow+debug" }, generation).catch((err) => {
      logger.debug("ProductionScheduler: initial evaluation cycle notice", { err });
    });
  }, 5_000);

  schedulerTimer = setInterval(() => {
    if (generation !== schedulerGeneration) return;
    startEvaluationCycle({ onAggregate: "swallow+debug" }, generation).catch((err) => {
      logger.debug("ProductionScheduler: interval evaluation cycle notice", { err });
    });
  }, intervalMs);
}

export async function stopSelfHostedScheduler(): Promise<void> {
  schedulerGeneration += 1;
  const inFlight = [...inFlightEvaluationCycles.values()];
  inFlightEvaluationCycles.clear();
  if (alertWarmupTimer !== null) {
    clearTimeout(alertWarmupTimer);
    alertWarmupTimer = null;
  }
  if (schedulerTimer !== null) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    logger.info("ProductionScheduler: stopped self-hosted background alert scheduler");
  }
  for (const cycle of inFlight) {
    await Effect.runPromise(Fiber.interrupt(cycle.fiber)).then(() => undefined);
  }
  await Effect.runPromise(Effect.forEach([...tripSendFibers], Fiber.interrupt, { discard: true }));
}

let schedulerInitialized = false;
let driverStarted = false;

function claimSchedulerInitialization(): boolean {
  if (schedulerInitialized) return false;
  schedulerInitialized = true;
  return true;
}

export function startScheduler(): SchedulerStartResult {
  const hosting = detectHostingTarget();
  if (driverStarted) return { hosting, started: false };
  if (!claimSchedulerInitialization()) {
    driverStarted = true;
    return { hosting, started: false };
  }
  driverStarted = true;

  if (hosting === "self-hosted") {
    startSelfHostedScheduler();
    logger.info("ProductionScheduler: self-hosted runtime detected — alert scheduler started");
  } else {
    logger.info("ProductionScheduler: Cloudflare Workers detected — platform cron owns scheduling");
  }
  return { hosting, started: hosting === "self-hosted" };
}

export async function resetSchedulerForTests(): Promise<void> {
  await stopSelfHostedScheduler();
  driverStarted = false;
  resetHostingTargetProbeForTesting();
  schedulerInitialized = false;
}

/** Explicit startup hook for self-hosted deployments; importing this module is inert. */
export function initSchedulers(): void {
  startScheduler();
}

/** Workers adapter: unknown crons warn; known jobs stay attached to waitUntil. */
export function handleScheduledEvent(
  event: ScheduledEvent,
  _env: unknown,
  ctx: ScheduledEventContext,
  operations: ScheduledDispatchOperations = {
    runEvaluationCycle,
  },
): void {
  logger.info("Cloudflare Worker scheduled cron event received", {
    cron: event.cron,
    scheduledTime: event.scheduledTime,
  });

  switch (resolveCronJob(event.cron)) {
    case "evaluate-alerts":
      ctx.waitUntil(
        operations.runEvaluationCycle({
          onAggregate: "swallow+debug",
          presenceTypes: FAST_ALERT_SOURCE_TYPES,
          cron: ALERT_EVALUATION_CRON,
          scheduledTime: event.scheduledTime,
        }),
      );
      return;
    case "evaluate-slow-alerts":
      ctx.waitUntil(
        operations.runEvaluationCycle({
          onAggregate: "swallow+debug",
          presenceTypes: SLOW_ALERT_SOURCE_TYPES,
          cron: SLOW_ALERT_EVALUATION_CRON,
          scheduledTime: event.scheduledTime,
        }),
      );
      return;
    default:
      logger.warn("ProductionScheduler: unrecognized cron expression, dispatching nothing", {
        cron: event.cron,
      });
  }
}
