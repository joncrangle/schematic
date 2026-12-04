/**
 * Bundled once per source tree (see trees.ts). It touches only the surface the
 * scheduler, evaluator and alert fetch expose in production, so one entry fits every ref.
 */
import * as Effect from "effect/Effect";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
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

/** A GTFS-RT message holding only its header. */
const EMPTY_FEED = new Uint8Array([0x0a, 0x05, 0x0a, 0x03, 0x32, 0x2e, 0x30]);

/**
 * The flags this tree's own Core gives a read in which a standing-alert feed is empty
 * beside a source read in full, so each side judges that read as it would in production.
 */
export async function emptySourceFlags(listsNotices: boolean) {
  const { freshness, partialRead, partialCoverage, emptyBoard } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "replay-empty-source",
      sources: [
        { type: "gtfs-rt", url: "https://example.test/standing", emptyIsStale: true },
        { type: "json", parser: "generic-alert-feed", url: "https://example.test/full" },
      ],
      fetch: (async (input: unknown) =>
        new Response(
          String(input).endsWith("/standing")
            ? EMPTY_FEED
            : JSON.stringify(listsNotices ? [{ id: "notice", title: "Notice" }] : []),
        )) as typeof fetch,
      now: () => Date.now(),
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    }),
  );
  return { freshness, partialRead, partialCoverage, emptyBoard };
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
