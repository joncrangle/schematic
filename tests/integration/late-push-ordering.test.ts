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

const riders = (prefix: string, agencyId: string, count: number) =>
  Array.from({ length: count }, (_, index) =>
    rider(`${prefix}-${String(index).padStart(2, "0")}`, [agencyId]),
  );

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
    /** An agency whose evaluation also hands the scheduler a late pass that fails. */
    failingLatePassOf?: string,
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
    if (failingLatePassOf !== undefined) {
      const evaluateSnapshot = agencyTaskRunner.evaluateSnapshot.bind(agencyTaskRunner);
      vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation(
        (provider, snapshot, options) => {
          if (provider.manifest.id === failingLatePassOf)
            options?.deferLatePass?.defer(Effect.fail(new Error("late pass failed")));
          return evaluateSnapshot(provider, snapshot, options);
        },
      );
    }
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

  it("runs every other agency's late pass when one agency's fails", async () => {
    const late = slowdown("slow");
    const subscribers = [...riders("alpha", "alpha", 2), ...riders("beta", "beta", 2)];
    const owed = subscribers.map((subscriber) => ({
      subscriptionId: subscriber.id,
      agencyId: subscriber.id.startsWith("alpha") ? "alpha" : "beta",
      alert: late,
    }));
    const { sends } = await run({ alpha: [late], beta: [late] }, subscribers, owed, 1, [], "alpha");

    expect([...sends[0]!].sort()).toEqual([
      "alpha-00 slow",
      "alpha-01 slow",
      "beta-00 slow",
      "beta-01 slow",
    ]);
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

/** The sweeps run hundreds of reads, so wall time tracks machine load rather than behaviour. */
const SWEEP_TIMEOUT_MS = 120_000;

describe.skipIf(!DatabaseSync)(
  "a query held for a ledger write",
  { timeout: SWEEP_TIMEOUT_MS },
  () => {
  interface Seed {
    readonly subscriptionId: string;
    readonly agencyId: string;
    readonly alertId: string;
    readonly incidentKey: string;
    readonly status: "push_owed" | "active_sent";
    readonly lineId: string;
  }
  interface Geometry {
    /** Queries the invocation has. */
    readonly limit: number;
    /** Whether another agency's current push may take a held query. */
    readonly lending: boolean;
    /** Whether the earlier agency holds a query at all. */
    readonly holdsWrite?: boolean;
    readonly alpha: {
      readonly alerts: readonly AgencyAlert[];
      readonly riders: readonly PushSubscriptionRecord[];
      readonly seeds: readonly Seed[];
    };
    readonly beta: {
      readonly alerts: readonly AgencyAlert[];
      readonly riders: readonly PushSubscriptionRecord[];
    };
    /** Reads of the earlier agency with all the budget it wants, after the first. */
    readonly laterReads?: number;
  }

  /** One scheduled read of two agencies, then reads with budget to spare. */
  async function read(geometry: Geometry) {
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const seeding = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    for (const subscriber of [...geometry.alpha.riders, ...geometry.beta.riders])
      await Effect.runPromise(seeding.upsertSubscription(subscriber));
    for (const [index, seed] of geometry.alpha.seeds.entries())
      await Effect.runPromise(
        seeding.recordDelivery({
          id: `seed-${index}`,
          ...seed,
          locale: "en-CA",
          deliveredAt: BASE - 60_000,
        }),
      );
    const budgeted = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "UTC",
      queryBudget: createInvocationBudget(geometry.limit),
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
                  const isClear = !payload.title.startsWith("🚨");
                  sent.push(
                    isClear
                      ? `${subscription.id} clear ${payload.data!.alertId} line ${payload.data!.lineId}`
                      : `${subscription.id} ${payload.data!.alertId}`,
                  );
                  return { success: true, statusCode: 201, expired: false };
                }),
              ),
            ),
          ),
        ),
      ),
    );
    const latePasses: Effect.Effect<void, unknown>[] = [];
    // Without lending nothing is ever offered, so every held query stays with its agency.
    class NothingLent extends Set<() => boolean> {
      override add(): this {
        return this;
      }
    }
    const deferLatePass = {
      defer: (pass: Effect.Effect<void, unknown>) => latePasses.push(pass),
      lendableWrites: geometry.lending ? new Set<() => boolean>() : new NothingLent(),
    };
    const evaluate = (
      agencyId: string,
      alerts: readonly AgencyAlert[],
      subscribers: readonly PushSubscriptionRecord[],
      repository: typeof budgeted,
      options: object = {},
    ) =>
      Effect.runPromiseExit(
        evaluator.evaluateAndDispatch(
          { agencyId, generatedAt: BASE, freshness: "live", alerts },
          BASE,
          { subscriptions: subscribers, repository, ...options },
        ),
      );
    await evaluate(
      "alpha",
      geometry.alpha.alerts,
      geometry.alpha.riders,
      geometry.holdsWrite === false ? { ...budgeted, reserveDeliveryWrite: undefined } : budgeted,
      { deferLatePass },
    );
    await evaluate("beta", geometry.beta.alerts, geometry.beta.riders, budgeted, { deferLatePass });
    for (const pass of latePasses) await Effect.runPromiseExit(pass);
    for (let index = 0; index < (geometry.laterReads ?? 0); index += 1)
      await evaluate("alpha", geometry.alpha.alerts, geometry.alpha.riders, seeding);
    const ledger = await db
      .prepare(
        "SELECT subscription_id AS r, alert_id AS a, status FROM alert_deliveries ORDER BY 1, 2",
      )
      .all<{ r: string; a: string; status: string }>();
    return { sent, ledger: ledger.results };
  }

  const limits = Array.from({ length: 37 }, (_, index) => 8 + index);

  it("is lent to a later agency's current alert when its batch guards nothing", async () => {
    const early = rider("early", ["alpha"]);
    const steady = closure("steady");
    const geometry = (limit: number, holdsWrite: boolean): Geometry => ({
      limit,
      lending: true,
      holdsWrite,
      alpha: {
        alerts: [steady],
        riders: [early],
        seeds: [
          {
            subscriptionId: early.id,
            agencyId: "alpha",
            alertId: "steady",
            incidentKey: incidentKeyForAlert("alpha", steady),
            status: "active_sent",
            lineId: "1",
          },
        ],
      },
      beta: { alerts: [closure("closure")], riders: [rider("later", ["beta"])] },
    });
    const without = await Promise.all(
      limits.map(async (limit) =>
        (await read(geometry(limit, false))).sent.includes("later closure"),
      ),
    );
    const held = await Promise.all(
      limits.map(async (limit) =>
        (await read(geometry(limit, true))).sent.includes("later closure"),
      ),
    );

    expect(held).toEqual(without);
    // The sweep crosses the point where the alert first fits.
    expect(without).toContain(false);
    expect(without).toContain(true);
  });

  it("keeps the query that guards an owed push", async () => {
    const early = rider("early", ["alpha"]);
    const slow = slowdown("slow");
    const geometry = (limit: number, lending: boolean): Geometry => ({
      limit,
      lending,
      alpha: {
        alerts: [slow],
        riders: [early],
        seeds: [
          {
            subscriptionId: early.id,
            agencyId: "alpha",
            alertId: `owed:${incidentKeyForAlert("alpha", slow)}:slow`,
            incidentKey: incidentKeyForAlert("alpha", slow),
            status: "push_owed",
            lineId: "1",
          },
        ],
      },
      beta: { alerts: [closure("closure")], riders: [rider("later", ["beta"])] },
    });
    for (const limit of limits) {
      const lent = await read(geometry(limit, true));
      const kept = await read(geometry(limit, false));
      expect(lent.ledger, `limit ${limit}`).toEqual(kept.ledger);
      expect(lent.sent, `limit ${limit}`).toEqual(kept.sent);
    }
  });

  it("keeps the query that guards a rule-raised row", async () => {
    const early = rider("early", ["alpha"]);
    const steady = closure("steady");
    const geometry = (limit: number, lending: boolean): Geometry => ({
      limit,
      lending,
      alpha: {
        alerts: [steady],
        riders: [early],
        seeds: [
          {
            subscriptionId: early.id,
            agencyId: "alpha",
            alertId: "steady",
            incidentKey: incidentKeyForAlert("alpha", steady),
            status: "active_sent",
            lineId: "1",
          },
          {
            subscriptionId: early.id,
            agencyId: "alpha",
            alertId: "raised:rule",
            incidentKey: "v1-0123456789abcd-w",
            status: "active_sent",
            lineId: "1",
          },
        ],
      },
      beta: { alerts: [closure("closure")], riders: [rider("later", ["beta"])] },
    });
    for (const limit of limits) {
      const lent = await read(geometry(limit, true));
      const kept = await read(geometry(limit, false));
      expect(lent.ledger, `limit ${limit}`).toEqual(kept.ledger);
      expect(lent.sent, `limit ${limit}`).toEqual(kept.sent);
    }
  });

  it("never loses an earlier target's all-clear that no lending would keep", async () => {
    // The notice moves from line 1 to line 2, so line 1's all-clear is owed in a debt row.
    const moved = closure("moving", "2");
    const before = closure("moving", "1");
    const mover = rider("mover", ["alpha"]);
    const withTwoLines = {
      ...mover,
      favouriteLines: [
        { agencyId: "alpha", lineId: "1" },
        { agencyId: "alpha", lineId: "2" },
      ],
    };
    const lost = { lending: 0, kept: 0 };
    for (const betaRiders of [1, 3, 6])
      for (const limit of limits) {
        const geometry = (lending: boolean): Geometry => ({
          limit,
          lending,
          alpha: {
            alerts: [moved],
            riders: [withTwoLines],
            seeds: [
              {
                subscriptionId: mover.id,
                agencyId: "alpha",
                alertId: "moving",
                incidentKey: incidentKeyForAlert("alpha", before),
                status: "active_sent",
                lineId: "1",
              },
            ],
          },
          beta: {
            alerts: [closure("closure")],
            riders: riders("beta", "beta", betaRiders),
          },
          laterReads: 3,
        });
        const isClearSent = (sent: readonly string[]) => sent.includes("mover clear moving line 1");
        const lending = !isClearSent((await read(geometry(true))).sent);
        const kept = !isClearSent((await read(geometry(false))).sent);
        // Per geometry, lending never loses one that keeping every query would have sent.
        expect(lending && !kept, `limit ${limit}, ${betaRiders} beta riders`).toBe(false);
        lost.lending += Number(lending);
        lost.kept += Number(kept);
      }
    expect(lost.lending).toBeLessThanOrEqual(lost.kept);
  });
  },
);
