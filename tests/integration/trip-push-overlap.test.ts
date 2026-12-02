vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
import {
  createNodeSqliteBinding,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  ALERT_EVALUATION_CRON,
  FAST_ALERT_SOURCE_TYPES,
  resetSchedulerForTests,
  runEvaluationCycle,
  SLOW_ALERT_EVALUATION_CRON,
  SLOW_ALERT_SOURCE_TYPES,
} from "~/services/notifications/ProductionScheduler";
import { isSlowTick } from "~/domain/notifications/cron";
import { makeTestProvider } from "../helpers/agency-fixtures";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";

const { notificationDb, warnings } = vi.hoisted(() => ({
  notificationDb: { current: undefined as D1DatabaseBinding | undefined },
  warnings: [] as string[],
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
          queryBudget: options?.queryBudget ?? createInvocationBudget(50),
        }),
      ),
  };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (message: string) => warnings.push(message),
    error: vi.fn(),
    getLevel: () => "none",
  },
}));

const DatabaseSync = await loadDatabaseSync();
const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
afterEach(async () => {
  vi.useRealTimers();
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notificationDb.current = undefined;
  warnings.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BASE = Date.parse("2026-10-14T12:00:00Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const alert = (id: string, scope: "trip" | "line", lineId: string): AgencyAlert => ({
  id,
  title: `Service cancelled ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope,
  affectedLineIds: [lineId],
  startsAt: 0,
  updatedAt: 0,
});

const rider = (id: string, lineId: string): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: [{ agencyId: "fictional", lineId }],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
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
  timezone: "UTC",
  createdAt: BASE,
  updatedAt: BASE,
});

/** Where the next tick's run starts while this one may still be going. */
type Isolate = "same" | "separate";

/**
 * A Workers scheduler under virtual time. One trip notice matches riders whose
 * sends are never answered; healthy riders follow a line whose closures come and go.
 */
async function overlapping(options: {
  readonly unanswered: number;
  readonly healthy: number;
  readonly feedMs: number;
  readonly isolate: Isolate;
  /** Fires the slow cron with the fast one wherever the real crons coincide, in this order. */
  readonly slow?: "fast-first" | "slow-first";
  /** The closures listed this long after the first tick. */
  readonly closures: (elapsed: number) => readonly string[];
}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: BASE });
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
  dangerouslyRegisterProvider(
    makeTestProvider({
      id: "fictional",
      alerts: [{ type: "json", parser: "generic-alert-feed", url: "https://example.test/feed" }],
    }),
  );
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const runtimeModule = await import("~/services/AgencyRuntime");
  const createRuntime = runtimeModule.createAgencyRuntime;
  vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, runtimeOptions) => ({
    ...createRuntime(provider, runtimeOptions),
    hasSnapshot: true,
    getSnapshot: async () => {
      await sleep(options.feedMs);
      return {
        agencyId: provider.manifest.id,
        generatedAt: Date.now(),
        freshness: "live" as const,
        alerts: [
          alert("trips", "trip", "1"),
          ...options.closures(Date.now() - BASE).map((id) => alert(id, "line", "2")),
        ],
      };
    },
  }));
  const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
    await import("~/infrastructure/storage/SubscriptionRepository");
  const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
    await import("~/services/notifications/AlertEvaluatorService");
  const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
  const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
  notificationDb.current = db;
  const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
  const followers = (count: number, name: string, lineId: string) =>
    Array.from({ length: count }, (_, index) =>
      rider(`${name}-${String(index).padStart(2, "0")}`, lineId),
    );
  for (const subscription of [
    ...followers(options.unanswered, "hanging", "1"),
    ...followers(options.healthy, "healthy", "2"),
  ])
    await Effect.runPromise(repository.upsertSubscription(subscription));
  /** Accepted closure pushes and every trip-only attempt, by time since the first tick. */
  const delivered: { readonly push: string; readonly at: number }[] = [];
  const tripStarts: number[] = [];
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
                const { alertId } = payload.data!;
                if (alertId === "trips") tripStarts.push(Date.now() - BASE);
                if (subscription.id.startsWith("hanging")) {
                  await sleep(10 * SECOND);
                  throw new DOMException("The operation timed out.", "TimeoutError");
                }
                if (payload.title.startsWith("🚨"))
                  delivered.push({
                    push: `${subscription.id} ${alertId}`,
                    at: Date.now() - BASE,
                  });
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
  const advance = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += SECOND) await vi.advanceTimersByTimeAsync(SECOND);
  };
  const runs: Promise<void>[] = [];
  /** Fires one cron tick, due `lateBy` before now, without waiting for its run. */
  const tick = (lateBy = 0) => {
    const fast = () =>
      runs.push(
        runEvaluationCycle({
          presenceTypes: FAST_ALERT_SOURCE_TYPES,
          onAggregate: "swallow+debug",
          // Runs of one isolate share a cycle by cron, so another cron stands for another isolate.
          cron:
            options.isolate === "same"
              ? ALERT_EVALUATION_CRON
              : `${ALERT_EVALUATION_CRON} ${runs.length}`,
          scheduledTime: Date.now() - lateBy,
        }),
      );
    // Selects no agency here, but takes the lease before it finds that out.
    const slow = () =>
      runs.push(
        runEvaluationCycle({
          presenceTypes: SLOW_ALERT_SOURCE_TYPES,
          onAggregate: "swallow+debug",
          cron: SLOW_ALERT_EVALUATION_CRON,
          scheduledTime: Date.now() - lateBy,
        }),
      );
    const withSlow = options.slow !== undefined && isSlowTick(Date.now() - lateBy);
    if (withSlow && options.slow === "slow-first") slow();
    fast();
    if (withSlow && options.slow === "fast-first") slow();
  };
  return {
    delivered,
    tripStarts,
    tick,
    advance,
    /** Fires a tick each minute, then lets the last runs finish. */
    ticks: async (count: number) => {
      for (let index = 0; index < count; index += 1) {
        tick();
        await advance(MINUTE);
      }
      await advance(3 * MINUTE);
      await Promise.all(runs);
    },
  };
}

describe.skipIf(!DatabaseSync)("Workers runs whose trips-only sends go unanswered", () => {
  it.each(["same", "separate"] as const)(
    "leave the next tick, in the %s isolate, to send a short closure on time",
    async (isolate) => {
      const f = await overlapping({
        unanswered: 6,
        healthy: 1,
        feedMs: SECOND,
        isolate,
        closures: (elapsed) =>
          elapsed >= 55 * SECOND && elapsed < 115 * SECOND ? ["closure"] : [],
      });

      await f.ticks(3);

      expect(f.delivered).toEqual([{ push: "healthy-00 closure", at: 61 * SECOND }]);
    },
  );

  it.each([
    { unanswered: 6, feed: 1, isolate: "same" },
    { unanswered: 14, feed: 1, isolate: "same" },
    { unanswered: 7, feed: 1, isolate: "separate" },
    { unanswered: 14, feed: 1, isolate: "separate" },
    { unanswered: 14, feed: 6, isolate: "separate" },
  ] as const)(
    "never cost 10 riders a minute-long closure: $unanswered hanging, $feed s feed, $isolate isolate",
    { timeout: 600_000 },
    async ({ unanswered, feed, isolate }) => {
      const count = 480;
      const every = 7 * MINUTE;
      // Closure `n` is first read by the tick a minute after `n * every`.
      const numbers = Array.from(
        { length: Math.ceil(((count - 1) * MINUTE) / every) },
        (_, n) => n,
      );
      const f = await overlapping({
        unanswered,
        healthy: 10,
        feedMs: feed * SECOND,
        isolate,
        // Listed for a minute, ending a second after the next tick's read is due, so
        // only that tick can read it, and only on time.
        closures: (elapsed) => {
          const since = elapsed - (feed + 1) * SECOND;
          return since >= 0 && since % every < MINUTE
            ? [`closure-${Math.floor(since / every)}`]
            : [];
        },
      });

      await f.ticks(count);

      const expected = numbers.flatMap((n) =>
        Array.from({ length: 10 }, (_, index) => ({
          push: `healthy-0${index} closure-${n}`,
          at: n * every + MINUTE + feed * SECOND,
        })),
      );
      expect(f.delivered).toEqual(expected);
      expect(warnings.filter((message) => message.includes("evaluation skipped"))).toEqual([]);
      expect(f.tripStarts.length).toBeGreaterThan(count);
      expect(Math.max(...f.tripStarts.map((at) => at % MINUTE))).toBeLessThan(45 * SECOND);
    },
  );

  it.each(
    (["fast-first", "slow-first"] as const).flatMap((order) =>
      [4, 5, 7, 14].map((unanswered) => ({ order, unanswered })),
    ),
  )(
    "send a minute-long closure at a quarter hour when the slow cron runs $order, $unanswered hanging",
    { timeout: 600_000 },
    async ({ order, unanswered }) => {
      const quarter = 15 * MINUTE;
      const f = await overlapping({
        unanswered,
        healthy: 10,
        feedMs: SECOND,
        isolate: "same",
        slow: order,
        // Listed for a minute from ten seconds past each quarter hour.
        closures: (elapsed) =>
          elapsed % quarter >= 10 * SECOND && elapsed % quarter < 70 * SECOND
            ? [`closure-${Math.floor(elapsed / quarter)}`]
            : [],
      });

      await f.ticks(47);

      expect(f.delivered).toEqual(
        [0, 1, 2, 3].flatMap((n) =>
          Array.from({ length: 10 }, (_, index) => ({
            push: `healthy-0${index} closure-${n}`,
            at: n * quarter + MINUTE + SECOND,
          })),
        ),
      );
      expect(warnings.filter((message) => message.includes("evaluation skipped"))).toEqual([]);
      // The slow cron's run gets the lease at once, so trips-only sends wait a minute.
      expect(f.tripStarts.filter((at) => at % quarter < MINUTE)).toEqual([]);
      expect(f.tripStarts.length).toBeGreaterThan(0);
    },
  );

  it("start no trips-only send at a quarter hour when the clock reads just behind the scheduled time", async () => {
    const f = await overlapping({
      unanswered: 4,
      healthy: 1,
      feedMs: 0,
      isolate: "same",
      slow: "fast-first",
      closures: () => ["closure"],
    });

    // The run reads 20 ms before the 12:15 it was scheduled for.
    await f.advance(15 * MINUTE - SECOND);
    await vi.advanceTimersByTimeAsync(SECOND - 20);
    f.tick(-20);
    await f.advance(MINUTE);

    expect(f.tripStarts).toEqual([]);
    // The next tick, a clean 12:16, is not shared, so they go.
    await vi.advanceTimersByTimeAsync(20);
    f.tick();
    await f.advance(MINUTE);
    expect(f.tripStarts.length).toBeGreaterThan(0);
  });

  it.each([
    { lateBy: 0, sends: 1 },
    { lateBy: 44, sends: 1 },
    { lateBy: 45, sends: 0 },
  ])(
    "start $sends trips-only send for a run $lateBy s behind its tick",
    async ({ lateBy, sends }) => {
      const f = await overlapping({
        unanswered: 1,
        healthy: 1,
        feedMs: 0,
        isolate: "same",
        closures: () => ["closure"],
      });

      // Not at a quarter hour, where trips-only sends wait for the slow cron.
      await f.advance(2 * MINUTE);
      f.tick(lateBy * SECOND);
      await f.advance(MINUTE);

      expect(f.tripStarts).toHaveLength(sends);
      expect(f.delivered.map(({ push }) => push)).toEqual(["healthy-00 closure"]);
    },
  );
});
