/**
 * Bundled once per source tree (see trees.ts). It touches only the surface the
 * scheduler and evaluator expose in production, so one entry fits every ref.
 */
import * as Effect from "effect/Effect";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import type { AgencyProvider, AgencySnapshot } from "~/agencies/types";
import { resetHostingTargetProbeForTesting } from "~/infrastructure/env/hostingTarget";
import * as RuntimeBindings from "~/infrastructure/storage/RuntimeBindings";
import { makeD1SubscriptionRepositoryService } from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  ALERT_EVALUATION_CRON,
  SLOW_ALERT_EVALUATION_CRON,
  handleScheduledEvent,
  resetSchedulerForTests,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";

export type Binding = ReturnType<typeof RuntimeBindings.createSyncSqliteBinding>;
type SqliteHandle = Parameters<typeof RuntimeBindings.createSyncSqliteBinding>[0];

export const makeBinding = (db: SqliteHandle): Binding =>
  RuntimeBindings.createSyncSqliteBinding(db);

/** Forgets everything one sequence left in this module graph. */
export async function resetState(): Promise<void> {
  await resetSchedulerForTests();
  agencyTaskRunner.invalidate();
  dangerouslyResetProviders();
  resetHostingTargetProbeForTesting();
  (RuntimeBindings as unknown as { __replayResetBindings?: () => void }).__replayResetBindings?.();
}

export function registerAgency(definition: {
  manifest: unknown;
  schematic: unknown;
  snapshot: (locale: string) => Promise<AgencySnapshot>;
}): void {
  const base = createAgencyProvider({
    manifest: definition.manifest,
    schematic: definition.schematic,
  });
  const provider: AgencyProvider = {
    ...base,
    snapshot: { get: (context) => definition.snapshot(context.locale ?? "en-CA") },
  };
  dangerouslyRegisterProvider(provider);
}

/** Stores a rider through this side's own repository, as the registration path would. */
export async function putRider(binding: Binding, rider: PushSubscriptionRecord): Promise<void> {
  const repository = makeD1SubscriptionRepositoryService(binding, { fallbackTimezone: "UTC" });
  await Effect.runPromise(repository.upsertSubscription(rider));
}

/** Starts one scheduled run the way its host would, and resolves when it ends. */
export function fire(hosting: "cloudflare" | "self-hosted", cron: "fast" | "slow", now: number) {
  if (hosting === "self-hosted") return runEvaluationCycle({ onAggregate: "swallow+debug" });
  const pending: Promise<unknown>[] = [];
  handleScheduledEvent(
    {
      cron: cron === "fast" ? ALERT_EVALUATION_CRON : SLOW_ALERT_EVALUATION_CRON,
      scheduledTime: now,
    },
    {},
    { waitUntil: (promise) => pending.push(promise) },
  );
  return Promise.all(pending).then(() => undefined);
}
