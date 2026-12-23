vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";
import {
  createNodeSqliteBinding,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { allProviders, dangerouslyResetProviders } from "~/agencies/registry";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  runEvaluationCycle,
  resetSchedulerForTests,
} from "~/services/notifications/ProductionScheduler";
const { notificationDb } = vi.hoisted(() => ({
  notificationDb: { current: undefined as D1DatabaseBinding | undefined },
}));
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: (
      options: Parameters<typeof actual.createLiveNotificationsRepositoryLayer>[0],
    ) => {
      if (!notificationDb.current) throw new Error("Missing integration database");
      return Layer.succeed(
        actual.SubscriptionRepository,
        actual.makeD1SubscriptionRepositoryService(notificationDb.current, {
          fallbackTimezone: "UTC",
          queryBudget: options?.queryBudget,
        }),
      );
    },
  };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLevel: () => "none" },
}));
const DatabaseSync = await loadDatabaseSync();
const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
afterEach(async () => {
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notificationDb.current = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function scheduledSubscriber(agencyIds: readonly string[]): PushSubscriptionRecord {
  return {
    id: "scheduled-subscriber",
    endpoint: "https://example.test/push",
    auth: "fictional-auth",
    p256dh: "fictional-key",
    favouriteLines: agencyIds.map((agencyId) => ({ agencyId, lineId: "1" })),
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [],
    timezone: "America/Toronto",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe.skipIf(!DatabaseSync)("Workers recipient fairness against SQLite", () => {
  function workerSetup() {
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "fictional-public",
      VAPID_PRIVATE_KEY: "fictional-private",
    });
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    return vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
  }

  it("visits every recipient despite sustained rejections and target changes with mixed locales false and delayed provider false", async () => {
    workerSetup();
    const providers = [...allProviders()];
    const ids = providers.map((provider) => provider.manifest.id);
    const runtimeModule = await import("~/services/AgencyRuntime");
    const createRuntime = runtimeModule.createAgencyRuntime;
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async () => {
        return {
          agencyId: provider.manifest.id,
          generatedAt: 0,
          freshness: "live",
          alerts: [
            {
              id: "ongoing",
              title: "Line 1 suspended",
              kind: "suspension",
              severity: "severe",
              lifecycle: "active",
              scope: "line",
              affectedLineIds: ["1"],
              startsAt: 0,
              updatedAt: 0,
            },
          ],
        };
      },
    }));
    const { SubscriptionRepository, createMemorySubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const repository = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* SubscriptionRepository;
      }).pipe(Effect.provide(createMemorySubscriptionRepository())),
    );
    const attempted = new Map<string, Set<string>>();
    const transport = createMockVapidClient(async (sub, payload, options) => {
      const agencyId = payload.data!.agencyId!;
      const seen = attempted.get(agencyId) ?? new Set<string>();
      seen.add(sub.id);
      attempted.set(agencyId, seen);
      // One attempt consumes the invocation's whole transport capacity before
      // other concurrent agencies can start an attempt. Every service rejects.
      await Promise.all(Array.from({ length: 49 }, () => options!.fetch!(sub.endpoint)));
      return { success: false, expired: false, statusCode: 503 };
    });
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(Layer.succeed(SubscriptionRepository, repository), transport),
            ),
          ),
        ),
      ),
    );
    vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation(
      (_provider, snapshot, options) =>
        Effect.runPromise(
          evaluator.evaluateAndDispatch(snapshot, undefined, {
            ...options,
            repository,
          }),
        ),
    );
    const subscribers = (agencyIds: readonly string[], count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...scheduledSubscriber(agencyIds),
        id: `recipient-${index}`,
        locale: "en-CA" as const,
        endpoint: `https://example.test/recipient-${index}`,
        timezone: "UTC",
        commuteSchedules: [
          {
            id: "all-day",
            label: "All day",
            enabled: true,
            days: [0, 1, 2, 3, 4, 5, 6],
            start: "00:00",
            end: "23:59",
          },
        ],
      }));
    let subscriptions = subscribers(ids, providers.length);
    const cursorDb = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const cursorRepository = makeD1SubscriptionRepositoryService(cursorDb, {
      fallbackTimezone: "UTC",
    });
    await Effect.runPromise(cursorRepository.getActiveSubscriptions());
    const syncSubscriptions = async (records: readonly PushSubscriptionRecord[]) => {
      await cursorDb.exec("DELETE FROM push_subscriptions");
      for (const record of records)
        await Effect.runPromise(cursorRepository.upsertSubscription(record));
    };
    await syncSubscriptions(subscriptions);
    notificationDb.current = cursorDb;
    let tick = 0;
    const base = 60_000 * providers.length * Math.floor(Date.now() / (60_000 * providers.length));
    vi.spyOn(Date, "now").mockImplementation(() => base + tick * 60_000);
    for (; tick < providers.length ** 2; tick++) {
      await runEvaluationCycle();
      expect(
        await Effect.runPromise(cursorRepository.getRecipientRotationCursor("evaluate-alerts")),
      ).toBe(tick + 1);
    }
    for (const id of ids) expect(attempted.get(id)?.size).toBe(providers.length);
    attempted.clear();
    subscriptions = subscribers(ids.slice(1), providers.length + 1);
    await syncSubscriptions(subscriptions);
    const end = tick + providers.length * (providers.length + 1);
    for (; tick < end; tick++) await runEvaluationCycle();
    expect(
      await Effect.runPromise(cursorRepository.getRecipientRotationCursor("evaluate-alerts")),
    ).toBe(end);
    expect(attempted.has(ids[0]!)).toBe(false);
    for (const id of ids.slice(1)) expect(attempted.get(id)?.size).toBe(providers.length + 1);
  });
});
