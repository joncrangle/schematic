vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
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

const alert = (id: string, scope: "trip" | "line"): AgencyAlert => ({
  id,
  title: `Service cancelled ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope,
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
});
const tripNotices = [1, 2, 3, 4].map((index) => alert(`trips-${index}`, "trip"));

const rider = (
  id: string,
  agencyIds: readonly string[],
  window: { start: string; end: string } = { start: "00:00", end: "23:59" },
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: agencyIds.map((agencyId) => ({ agencyId, lineId: "1" })),
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [
    { id: "window", label: "Window", enabled: true, days: [0, 1, 2, 3, 4, 5, 6], ...window },
  ],
  timezone: "UTC",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

describe.skipIf(!DatabaseSync)("trip-only pushes within a Workers query budget", () => {
  /** Runs scheduled ticks over fixed reads and returns every push each tick sent. */
  async function run(
    reads: Readonly<Record<string, readonly AgencyAlert[]>>,
    subscribers: readonly PushSubscriptionRecord[],
    ticks: number,
    seed: readonly {
      subscriptionId: string;
      agencyId: string;
      incidentKey: string;
      deliveredAt?: number;
      lapsedSince?: number;
    }[] = [],
    /** Changes the reads or leaves sends unanswered, tick by tick. */
    during: {
      readonly reads?: (tick: number) => Readonly<Record<string, readonly AgencyAlert[]>>;
      readonly isUnanswered?: (tick: number) => boolean;
    } = {},
  ) {
    // A second run must wrap the real runtime, not the previous run's stub.
    vi.restoreAllMocks();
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
        alerts: (during.reads?.(tick) ?? reads)[provider.manifest.id] ?? [],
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
    for (const [index, row] of seed.entries())
      await Effect.runPromise(
        repository.recordDelivery({
          id: `seed-${index}`,
          alertId: `seed-${index}`,
          status: "active_sent",
          lineId: "1",
          deliveredAt: BASE,
          ...row,
        }),
      );
    notificationDb.current = db;
    let sent: string[] = [];
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, repository),
                createMockVapidClient(async (subscription, payload) => {
                  sent.push(`${subscription.id} ${payload.data!.alertId}`);
                  if (during.isUnanswered?.(tick))
                    throw new DOMException("The operation timed out.", "TimeoutError");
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
    for (; tick < ticks; tick += 1) {
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      });
      sends.push(sent.splice(0).sort());
    }
    return sends;
  }

  const routePushes = (sends: readonly string[][]) =>
    sends.map((tick) => tick.filter((push) => !push.includes(" trips-")));

  const placements: readonly {
    readonly where: string;
    readonly agencies: readonly string[];
    readonly reads: Readonly<Record<string, readonly AgencyAlert[]>>;
    readonly without: Readonly<Record<string, readonly AgencyAlert[]>>;
  }[] = [
    {
      where: "listed ahead of it",
      agencies: ["fictional"],
      reads: { fictional: [...tripNotices, alert("closure", "line")] },
      without: { fictional: [alert("closure", "line")] },
    },
    {
      where: "in other agencies",
      agencies: ["alpha", "beta", "gamma"],
      reads: { alpha: tripNotices, beta: tripNotices, gamma: [alert("closure", "line")] },
      without: { alpha: [], beta: [], gamma: [alert("closure", "line")] },
    },
  ];

  it.each(placements)(
    "reaches 30 riders with a route suspension as fast with trip notices $where",
    async ({ agencies, reads, without }) => {
      const subscribers = Array.from({ length: 30 }, (_, index) =>
        rider(`rider-${String(index).padStart(2, "0")}`, agencies),
      );
      const baseline = await run(without, subscribers, 12);
      const withTrips = await run(reads, subscribers, 12);

      expect(routePushes(withTrips)).toEqual(routePushes(baseline));
      expect(baseline.flat()).toHaveLength(30);
      expect(withTrips.flat().some((push) => push.includes(" trips-"))).toBe(true);
    },
  );

  it.each([
    { outage: 15, listed: 10 },
    { outage: 31, listed: 20 },
  ])(
    "delivers a closure listed $listed minutes after $outage minutes without an answer",
    async ({ outage, listed }) => {
      const trips = alert("trips-1", "trip");
      const sends = await run(
        { fictional: [trips] },
        [rider("rider", ["fictional"])],
        outage + listed,
        [],
        {
          reads: (tick) => ({
            fictional: tick < outage ? [trips] : [trips, alert("closure", "line")],
          }),
          isUnanswered: (tick) => tick < outage,
        },
      );

      // A trips-only attempt every other minute, however long it lasts, but none at the
      // quarter hours the slow cron shares. The shared retry curve would manage far fewer.
      const attempts = sends.slice(0, outage).flat().length;
      expect(attempts).toBeGreaterThanOrEqual(Math.floor(outage / 3));
      expect(attempts).toBeLessThanOrEqual(Math.ceil(outage / 2));
      expect(sends[outage]).toContain("rider closure");
      expect(sends.flat().filter((push) => push === "rider closure")).toHaveLength(1);
    },
  );

  it.each([
    { rows: "two trips-only rows", scopes: ["trip", "trip"] },
    { rows: "a route row and a trips-only row", scopes: ["line", "trip"] },
  ] as const)("never repeats an all-clear for $rows, whatever the budget", async ({ scopes }) => {
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const alerts = scopes.map((scope, index) => alert(`notice-${index}`, scope));
    const repeats: number[] = [];

    for (let limit = 4; limit <= 40; limit += 1) {
      const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
      const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
      // A second rider's send can take whatever the first one leaves.
      const subscribers = ["first", "second"].map((id) => rider(id, ["fictional"]));
      for (const subscriber of subscribers)
        await Effect.runPromise(repository.upsertSubscription(subscriber));
      const clears: string[] = [];
      const evaluator = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* AlertEvaluatorService;
        }).pipe(
          Effect.provide(
            createLiveAlertEvaluatorService().pipe(
              Layer.provide(
                Layer.merge(
                  Layer.succeed(SubscriptionRepository, repository),
                  createMockVapidClient(async (subscription, payload) => {
                    if (!payload.title.startsWith("🚨")) clears.push(subscription.id);
                    return { success: true, statusCode: 201, expired: false };
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      const read = (listed: readonly AgencyAlert[], index: number, queries?: number) =>
        Effect.runPromiseExit(
          evaluator.evaluateAndDispatch(
            { agencyId: "fictional", generatedAt: BASE, freshness: "live", alerts: listed },
            BASE + index * 60_000,
            {
              subscriptions: subscribers,
              repository:
                queries === undefined
                  ? repository
                  : makeD1SubscriptionRepositoryService(db, {
                      fallbackTimezone: "UTC",
                      queryBudget: createInvocationBudget(queries),
                    }),
            },
          ),
        );
      await read(alerts, 0);
      await read([], 1, limit);
      await read([], 2);
      await read([], 3);
      if ([...clears].sort().join() !== "first,second") repeats.push(limit);
    }

    expect(repeats).toEqual([]);
  });

  /** A full page of due riders; only the one sorting last has anything to receive. */
  const fullPage = () =>
    Array.from({ length: 50 }, (_, index) => {
      const subscriber = rider(`rider-${String(index).padStart(2, "0")}`, ["fictional"]);
      return index === 49
        ? subscriber
        : { ...subscriber, favouriteLines: [{ agencyId: "fictional", lineId: "2" }] };
    });

  it("closes an old trip row of a rider no commute window serves, past a full page", async () => {
    // No scheduled day, so only the age of the row can bring this rider into the page.
    const waiting = {
      ...rider("a-waiting", ["fictional"]),
      commuteSchedules: [
        { id: "never", label: "Never", enabled: true, days: [], start: "00:00", end: "23:59" },
      ],
    };
    const old = BASE - 9 * 24 * 60 * 60 * 1000;

    await run({ fictional: [alert("closure", "line")] }, [waiting, ...fullPage()], 4, [
      {
        subscriptionId: "a-waiting",
        agencyId: "fictional",
        incidentKey: "v1-0-t",
        deliveredAt: old,
        lapsedSince: old,
      },
    ]);

    const { makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const rows = await Effect.runPromise(
      makeD1SubscriptionRepositoryService(notificationDb.current!, {
        fallbackTimezone: "UTC",
      }).getDeliveriesForSubscriptions("fictional", ["a-waiting"]),
    );
    expect(rows.filter(({ status }) => status === "active_sent")).toEqual([]);
  });

  it("gives a rider held only by a trip row no place a due rider needs", async () => {
    const due = fullPage();
    // Sorts ahead of every due rider, and its window is shut.
    const waiting = rider("a-waiting", ["fictional"], { start: "01:00", end: "02:00" });
    const sends = await run({ fictional: [alert("closure", "line")] }, [waiting, ...due], 1, [
      { subscriptionId: "a-waiting", agencyId: "fictional", incidentKey: "v1-0-t" },
    ]);

    expect(sends).toEqual([["rider-49 closure"]]);
  });
});
