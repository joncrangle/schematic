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
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  incidentKeyForAlert,
  type EvaluationDiagnostic,
} from "~/services/notifications/AlertEvaluatorService";
import {
  FAST_ALERT_SOURCE_TYPES,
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
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const BASE = Date.parse("2026-10-14T12:00:00Z");

const closure = (id: string, lineId = "1"): AgencyAlert => ({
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
/** Still published but no longer severe, so a push owed for it is a late push. */
const slowdown = (id: string): AgencyAlert => ({
  ...closure(id),
  title: `Slow service ${id}`,
  kind: "delay",
  severity: "degraded",
});

const rider = (id: string, agencyIds: readonly string[], lineId = "1"): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: agencyIds.map((agencyId) => ({ agencyId, lineId })),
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
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

interface OwedPush {
  readonly subscriptionId: string;
  readonly agencyId: string;
  readonly alert: AgencyAlert;
}

describe.skipIf(!DatabaseSync)("late pushes within a Workers query budget", () => {
  /** Runs scheduled ticks over fixed reads and reports every push, diagnostic and cursor. */
  async function run(
    reads: Readonly<Record<string, readonly AgencyAlert[]>>,
    subscribers: readonly PushSubscriptionRecord[],
    owed: readonly OwedPush[],
    ticks = 1,
    /** Rows already accepted, so an all-clear can be owed. */
    accepted: readonly { subscriptionId: string; agencyId: string; alert: AgencyAlert }[] = [],
  ) {
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    let tick = 0;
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
    for (const id of Object.keys(reads))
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
        alerts: reads[provider.manifest.id] ?? [],
      }),
    }));
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    for (const subscription of subscribers)
      await Effect.runPromise(repository.upsertSubscription(subscription));
    for (const [index, row] of owed.entries()) {
      const incidentKey = incidentKeyForAlert(row.agencyId, row.alert);
      await Effect.runPromise(
        repository.recordDelivery({
          id: `owed-${index}`,
          agencyId: row.agencyId,
          alertId: `owed:${incidentKey}:${row.alert.id}`,
          incidentKey,
          subscriptionId: row.subscriptionId,
          lineId: "1",
          status: "push_owed",
          locale: "en-CA",
          deliveredAt: BASE - 60_000,
        }),
      );
    }
    for (const [index, row] of accepted.entries())
      await Effect.runPromise(
        repository.recordDelivery({
          id: `accepted-${index}`,
          agencyId: row.agencyId,
          alertId: row.alert.id,
          incidentKey: incidentKeyForAlert(row.agencyId, row.alert),
          subscriptionId: row.subscriptionId,
          lineId: "1",
          status: "active_sent",
          locale: "en-CA",
          deliveredAt: BASE - 120_000,
        }),
      );
    notificationDb.current = db;
    const sent: string[] = [];
    const diagnostics: EvaluationDiagnostic[] = [];
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService({
            onDiagnostic: (event) => diagnostics.push(event),
          }).pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, repository),
                createMockVapidClient(async (subscription, payload) => {
                  sent.push(`${subscription.id} ${payload.data!.alertId}`);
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
    vi.spyOn(Date, "now").mockImplementation(() => BASE + tick * 60_000);
    const sends: string[][] = [];
    const cursors: number[] = [];
    for (; tick < ticks; tick += 1) {
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      });
      sends.push(sent.splice(0));
      const cursor = await db
        .prepare("SELECT cursor FROM worker_recipient_cursors WHERE cursor_id = ?")
        .bind("evaluate-alerts")
        .first<{ cursor: number }>();
      cursors.push(cursor?.cursor ?? 0);
    }
    return { sends, diagnostics, cursors, db };
  }

  const riders = (prefix: string, agencyId: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      rider(`${prefix}-${String(index).padStart(2, "0")}`, [agencyId]),
    );

  it("sends a later agency's current alert before an earlier agency's many late pushes", async () => {
    const lateRiders = riders("alpha", "alpha", 30);
    const late = slowdown("slow");
    const { sends } = await run(
      { alpha: [late], beta: [closure("closure")] },
      [...lateRiders, rider("beta-rider", ["beta"])],
      lateRiders.map((subscriber) => ({
        subscriptionId: subscriber.id,
        agencyId: "alpha",
        alert: late,
      })),
    );

    expect(sends[0]).toContain("beta-rider closure");
    // The late pushes still use whatever the current alert left.
    expect(sends[0]!.filter((push) => push.endsWith(" slow")).length).toBeGreaterThan(0);
  });

  it("moves the rotation past exactly the recipients whose late pass finished", async () => {
    const lateRiders = riders("alpha", "alpha", 30);
    const late = slowdown("slow");
    const { sends, cursors } = await run(
      { alpha: [late], beta: [closure("closure")] },
      [...lateRiders, rider("beta-rider", ["beta"])],
      lateRiders.map((subscriber) => ({
        subscriptionId: subscriber.id,
        agencyId: "alpha",
        alert: late,
      })),
      12,
    );

    // Each recipient has one push to receive, so the first cursor trails the sends exactly:
    // one the budget cut off is not counted, and none is counted before its late pass.
    expect(cursors[0]).toBe(sends[0]!.length);
    expect(sends[0]!.length).toBeLessThan(31);
    // The tick that sends the last of them finishes the whole page.
    const last = sends.map((tick) => tick.length > 0).lastIndexOf(true);
    expect(cursors[last]! - cursors[last - 1]!).toBe(31);
    expect(new Set(sends.flat()).size).toBe(31);
    expect(sends.flat()).toHaveLength(31);
  });

  it("counts a late push and an all-clear in the agency's evaluation summary", async () => {
    const late = slowdown("slow");
    const ended = closure("ended");
    const { sends, diagnostics } = await run(
      { alpha: [late], beta: [closure("closure")] },
      [
        rider("alpha-owed", ["alpha"]),
        rider("alpha-ended", ["alpha"]),
        rider("beta-rider", ["beta"]),
      ],
      [{ subscriptionId: "alpha-owed", agencyId: "alpha", alert: late }],
      1,
      [{ subscriptionId: "alpha-ended", agencyId: "alpha", alert: ended }],
    );

    expect(sends[0]).toEqual(["beta-rider closure", "alpha-ended ended", "alpha-owed slow"]);
    const complete = (agencyId: string) =>
      diagnostics.find((event) => event.stage === "complete" && event.agencyId === agencyId);
    expect(complete("alpha")?.summary).toEqual({
      activeAlertsEvaluated: 0,
      subscriptionsChecked: 2,
      activePushesSent: 1,
      clearedPushesSent: 1,
      expiredSubscriptionsPruned: 0,
      rejectedSubscriptionsPruned: 0,
    });
    expect(complete("beta")?.summary).toMatchObject({
      activePushesSent: 1,
      subscriptionsChecked: 1,
    });
    // Late pushes follow every agency's current alert, and each summary follows its own.
    const order = diagnostics
      .filter((event) => event.stage === "push" || event.stage === "complete")
      .map((event) => `${event.agencyId} ${event.stage} ${event.alertId ?? ""}`.trim());
    expect(order).toEqual([
      "beta push closure",
      "alpha push ended",
      "alpha push slow",
      "alpha complete",
      "beta complete",
    ]);
  });
});

describe.skipIf(!DatabaseSync)("a query held for a ledger write", () => {
  /** Whether a later agency's current alert is sent when the budget leaves `limit` queries. */
  async function laterAgencySends(limit: number, holdsWrite: boolean): Promise<boolean> {
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const seeding = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    const early = rider("early", ["alpha"]);
    const later = rider("later", ["beta"]);
    for (const subscriber of [early, later])
      await Effect.runPromise(seeding.upsertSubscription(subscriber));
    const slow = slowdown("slow");
    const incidentKey = incidentKeyForAlert("alpha", slow);
    await Effect.runPromise(
      seeding.recordDelivery({
        id: "owed",
        agencyId: "alpha",
        alertId: `owed:${incidentKey}:slow`,
        incidentKey,
        subscriptionId: early.id,
        lineId: "1",
        status: "push_owed",
        locale: "en-CA",
        deliveredAt: BASE - 60_000,
      }),
    );
    const budgeted = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "UTC",
      queryBudget: createInvocationBudget(limit),
    });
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
                  sent.push(`${subscription.id} ${payload.data!.alertId}`);
                  return { success: true, statusCode: 201, expired: false };
                }),
              ),
            ),
          ),
        ),
      ),
    );
    const latePasses: Effect.Effect<void, unknown>[] = [];
    const deferLatePass = {
      defer: (pass: Effect.Effect<void, unknown>) => latePasses.push(pass),
      lendableWrites: new Set<() => boolean>(),
    };
    const read = (
      agencyId: string,
      alerts: readonly AgencyAlert[],
      subscriber: PushSubscriptionRecord,
      repository: typeof budgeted,
    ) =>
      Effect.runPromiseExit(
        evaluator.evaluateAndDispatch(
          { agencyId, generatedAt: BASE, freshness: "live", alerts },
          BASE,
          { subscriptions: [subscriber], repository, deferLatePass },
        ),
      );
    // The earlier agency has a late push and so a held write; without one it holds none.
    await read(
      "alpha",
      [slow],
      early,
      holdsWrite ? budgeted : { ...budgeted, reserveDeliveryWrite: undefined },
    );
    await read("beta", [closure("closure")], later, budgeted);
    for (const pass of latePasses) await Effect.runPromiseExit(pass);
    return sent.includes("later closure");
  }

  it("never cuts off a later agency's current alert", async () => {
    const limits = Array.from({ length: 30 }, (_, index) => 6 + index);
    const without = await Promise.all(limits.map((limit) => laterAgencySends(limit, false)));
    const held = await Promise.all(limits.map((limit) => laterAgencySends(limit, true)));

    expect(held).toEqual(without);
    // The sweep crosses the point where the alert first fits.
    expect(without).toContain(false);
    expect(without).toContain(true);
  });
});
