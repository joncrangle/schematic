vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import { makeTestProvider } from "../helpers/agency-fixtures";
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
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
  resetSchedulerForTests,
} from "~/services/notifications/ProductionScheduler";

const { notificationDb, tightBudget } = vi.hoisted(() => ({
  notificationDb: { current: undefined as D1DatabaseBinding | undefined },
  tightBudget: { limit: 50 },
}));
// The scheduler asks for a 50-query invocation; the test shrinks it to what Workers can run out of.
vi.mock("~/infrastructure/http/InvocationIo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/infrastructure/http/InvocationIo")>();
  return {
    ...actual,
    createInvocationBudget: (limit = 50) =>
      actual.createInvocationBudget(limit === 50 ? tightBudget.limit : limit),
  };
});
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: (
      options: Parameters<typeof actual.createLiveNotificationsRepositoryLayer>[0],
    ) =>
      Layer.succeed(
        actual.SubscriptionRepository,
        actual.makeD1SubscriptionRepositoryService(notificationDb.current!, {
          fallbackTimezone: "UTC",
          queryBudget: options?.queryBudget,
        }),
      ),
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
  tightBudget.limit = 50;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const START = Date.parse("2026-10-14T12:00:00Z");
const MINUTE = 60_000;

const notice = (id: string, lineId: string): AgencyAlert => ({
  id,
  title: `Service suspended ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: [lineId],
  startsAt: 0,
  updatedAt: 0,
});

const rider = (
  id: string,
  locale: "en-CA" | "fr-CA",
  lines: readonly { agencyId: string; lineId: string }[],
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  locale,
  favouriteLines: [...lines],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [
    {
      id: "window",
      label: "Window",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  timezone: "UTC",
  createdAt: START,
  updatedAt: START,
});

describe.skipIf(!DatabaseSync)("an all-clear under a tight Workers query budget", () => {
  /**
   * Alpha lists one severe line notice for the first two minutes. Ticks run when it is current
   * and again an hour after it ended; each pushes what is sent and what the ledger left open.
   */
  async function replay(
    limit: number,
    subscribers: readonly PushSubscriptionRecord[],
    /** What beta lists from the hour after N1 left, when alpha's all-clear is owed. */
    betaLater: readonly AgencyAlert[] = [],
    /** Whether alpha ever lists N1, so whether an all-clear is owed at all. */
    listsN1 = true,
  ) {
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    tightBudget.limit = limit;
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "fictional-public",
      VAPID_PRIVATE_KEY: "fictional-private",
    });
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const listed: Record<string, readonly AgencyAlert[]> = { alpha: [], beta: [] };
    for (const id of Object.keys(listed))
      dangerouslyRegisterProvider(
        makeTestProvider({
          id,
          alerts: [
            { type: "json", parser: "generic-alert-feed", url: `https://example.test/${id}` },
          ],
        }),
      );
    const runtimeModule = await import("~/services/AgencyRuntime");
    const createRuntime = runtimeModule.createAgencyRuntime;
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async () => ({
        agencyId: provider.manifest.id,
        generatedAt: 0,
        freshness: "live",
        alerts: listed[provider.manifest.id] ?? [],
      }),
    }));
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const seeding = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    for (const subscriber of subscribers)
      await Effect.runPromise(seeding.upsertSubscription(subscriber));
    notificationDb.current = db;
    const sent: string[] = [];
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, seeding),
                createMockVapidClient(async (subscription, payload) => {
                  sent.push(
                    `${subscription.id} ${payload.title.startsWith("🚨") ? "alert" : "all-clear"}`,
                  );
                  return { success: true, statusCode: 201, expired: false };
                }),
              ),
            ),
          ),
        ),
      ),
    );
    vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockReturnValue(
      Effect.succeed({ evaluator }),
    );

    let at = START;
    vi.spyOn(Date, "now").mockImplementation(() => at);
    const tick = async (minutes: number, alpha: readonly AgencyAlert[]) => {
      at = START + minutes * MINUTE;
      listed.alpha = alpha;
      listed.beta = minutes >= 64 ? betaLater : [];
      // A read that runs out of queries fails the invocation, as it does on Workers.
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      }).catch(() => undefined);
    };
    const n1 = notice("N1", "L1");
    const alphaFirst = listsN1 ? [n1] : [];
    // The first tick of an isolate spends the invocation on housekeeping, as it does in production.
    await tick(0, alphaFirst);
    await tick(1, alphaFirst);
    const afterAlert = sent.splice(0);
    // An hour after N1 left, with nothing listed anywhere, then a few more ticks to retry.
    for (const minutes of [64, 79, 94, 109]) await tick(minutes, []);
    const afterEnd = sent.splice(0);
    const open = await db
      .prepare("SELECT subscription_id AS r FROM alert_deliveries WHERE status = 'active_sent'")
      .all<{ r: string }>();
    return { afterAlert, afterEnd, open: open.results.map((row) => row.r) };
  }

  it("sends the all-clear when another agency lists nothing, as it did before late passes ran last", async () => {
    // r8 follows alpha L2 and beta L3; r9 follows alpha L1 and beta L3. Only r9 is told of N1.
    const r8 = rider("r8", "fr-CA", [
      { agencyId: "alpha", lineId: "L2" },
      { agencyId: "beta", lineId: "L3" },
    ]);
    const r9 = rider("r9", "en-CA", [
      { agencyId: "alpha", lineId: "L1" },
      { agencyId: "beta", lineId: "L3" },
    ]);
    const { afterAlert, afterEnd, open } = await replay(12, [r8, r9]);

    expect(afterAlert).toEqual(["r9 alert"]);
    expect(afterEnd).toEqual(["r9 all-clear"]);
    expect(open).toEqual([]);
  });

  it.each([11, 13, 14, 16, 20, 24, 50])(
    "owes and sends the same pair at a budget of %i",
    async (limit) => {
      const r8 = rider("r8", "fr-CA", [
        { agencyId: "alpha", lineId: "L2" },
        { agencyId: "beta", lineId: "L3" },
      ]);
      const r9 = rider("r9", "en-CA", [
        { agencyId: "alpha", lineId: "L1" },
        { agencyId: "beta", lineId: "L3" },
      ]);
      const { afterAlert, afterEnd, open } = await replay(limit, [r8, r9]);

      // An alert that went out is cleared, whatever the budget; one that did not has no all-clear to owe.
      expect(afterEnd).toEqual(afterAlert.map(() => "r9 all-clear"));
      expect(open).toEqual([]);
    },
  );

  it.each([11, 12, 13, 14, 16, 18, 20, 24])(
    "never costs another agency's current alert a send at a budget of %i",
    async (limit) => {
      const r8 = rider("r8", "fr-CA", [
        { agencyId: "alpha", lineId: "L2" },
        { agencyId: "beta", lineId: "L3" },
      ]);
      const r9 = rider("r9", "en-CA", [
        { agencyId: "alpha", lineId: "L1" },
        { agencyId: "beta", lineId: "L3" },
      ]);
      const beta = [notice("B1", "L3")];
      const withOwed = await replay(limit, [r8, r9], beta);
      const without = await replay(limit, [r8, r9], beta, false);
      const alerts = (sent: readonly string[]) => sent.filter((push) => push.endsWith(" alert"));

      // The all-clear is held a query's worth of capacity, which a current alert may borrow: beta's
      // current alert goes to as many riders as when no all-clear is owed.
      expect(alerts(withOwed.afterEnd).length).toBeGreaterThanOrEqual(
        alerts(without.afterEnd).length,
      );
    },
  );
});
