vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { makeTestProvider } from "../helpers/agency-fixtures";
/**
 * @vitest-environment node
 *
 * Server-side scheduler test: startSelfHostedScheduler bails when `window`
 * exists, so this suite pins the node environment instead of the
 * happy-dom default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { Layer } from "effect";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import type { D1DatabaseBinding } from "~/infrastructure/storage/RuntimeBindings";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { SLOW_ALERT_TICK_MS, TARGET_DEBT_START_LIMIT_MS } from "~/domain/notifications/cron";
import { TARGET_DEBT_PREFIX } from "~/domain/notifications/targetDebt";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";

const { loggerMocks } = vi.hoisted(() => ({
  loggerMocks: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getLevel: vi.fn(() => "none"),
  },
}));

const { notificationReads, notificationDb } = vi.hoisted(() => ({
  notificationDb: { current: undefined as D1DatabaseBinding | undefined },
  notificationReads: {
    subscriptions: vi.fn<() => Promise<readonly PushSubscriptionRecord[]>>(),
    outstandingTargets:
      vi.fn<() => Promise<readonly { agencyId: string; subscriptionId: string }[]>>(),
  },
}));

vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: (
      options: Parameters<typeof actual.createLiveNotificationsRepositoryLayer>[0],
    ) =>
      notificationDb.current !== undefined
        ? Layer.succeed(
            actual.SubscriptionRepository,
            actual.makeD1SubscriptionRepositoryService(notificationDb.current, {
              fallbackTimezone: "UTC",
              queryBudget: options?.queryBudget,
            }),
          )
        : Layer.effect(
            actual.SubscriptionRepository,
            Effect.gen(function* () {
              const memory = yield* actual.SubscriptionRepository;
              return {
                ...memory,
                getActiveSubscriptions: () =>
                  Effect.tryPromise({
                    try: () => notificationReads.subscriptions(),
                    catch: (cause) =>
                      new actual.SubscriptionStorageError({
                        message: "repository unavailable",
                        cause,
                      }),
                  }),
                getOutstandingDeliveryTargets: () =>
                  Effect.tryPromise({
                    try: () => notificationReads.outstandingTargets(),
                    catch: (cause) =>
                      new actual.SubscriptionStorageError({
                        message: "repository unavailable",
                        cause,
                      }),
                  }),
              };
            }).pipe(Effect.provide(actual.createMemorySubscriptionRepository())),
          ),
  };
});

vi.mock("~/infrastructure/logging/logger", () => ({ logger: loggerMocks }));

import {
  allProviders,
  dangerouslyRegisterProvider,
  dangerouslyResetProviders,
} from "~/agencies/registry";
import type { AgencyAlert, AgencyProvider, AgencySnapshot } from "~/agencies/types";
import { recordedClosureIdentity } from "~/domain/alerts/manifestClosures";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  incidentKeyForAlert,
  type EvaluationSummary,
} from "~/services/notifications/AlertEvaluatorService";
import { buildSpoofSnapshot } from "~/services/notifications/DevAlertSpoof";
import {
  ALERT_EVALUATION_CRON,
  SLOW_ALERT_EVALUATION_CRON,
  FAST_ALERT_SOURCE_TYPES,
  handleScheduledEvent,
  startSelfHostedScheduler,
  stopSelfHostedScheduler,
  resetSchedulerForTests,
  runEvaluationCycle,
  type ScheduledEventContext,
  startScheduler,
} from "~/services/notifications/ProductionScheduler";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";

const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);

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

/** The same rider with a commute window that never closes. */
const openSubscriber = (agencyIds: readonly string[]): PushSubscriptionRecord => ({
  ...scheduledSubscriber(agencyIds),
  commuteSchedules: [
    {
      id: "always",
      label: "Always",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
});

beforeEach(() => {
  notificationDb.current = undefined;
  notificationReads.subscriptions.mockImplementation(async () => [
    scheduledSubscriber(allProviders().map((provider) => provider.manifest.id)),
  ]);
  notificationReads.outstandingTargets.mockResolvedValue([]);
});

afterEach(async () => {
  restoreEnvChannels();
  await resetSchedulerForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function stubEligibleLocaleSubscriptions(): void {
  const summary: EvaluationSummary = {
    activeAlertsEvaluated: 0,
    subscriptionsChecked: 1,
    activePushesSent: 0,
    clearedPushesSent: 0,
    expiredSubscriptionsPruned: 0,
    rejectedSubscriptionsPruned: 0,
  };
  vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockImplementation((provider) => {
    const eligibleSubscriptions = [
      {
        locale: "en-CA" as const,
        favouriteLines: [{ agencyId: provider.manifest.id, lineId: "A" }],
      },
    ];
    return Effect.succeed({
      evaluator: {
        getRequiredLocales: (agencyId: string) =>
          Effect.succeed(
            eligibleSubscriptions
              .filter((subscription) =>
                subscription.favouriteLines.some((favorite) => favorite.agencyId === agencyId),
              )
              .map((subscription) => subscription.locale),
          ),
        evaluateAndDispatch: () => Effect.succeed(summary),
      },
    });
  });
  vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockResolvedValue(summary);
}

/**
 * One evaluation cycle must not be gated by the slowest agency. ADR-0007
 * makes adding an agency a near-zero-cost change, which only holds if cycle
 * wall-clock is the max across agencies rather than the sum: a serialized
 * cycle lets one agency's full retry ladder block every other agency.
 */
describe("evaluation cycle agency concurrency", () => {
  afterEach(() => {
    dangerouslyResetProviders();
  });

  it("invokes a fast agency's snapshot port while a slow agency is still in flight", async () => {
    stubEligibleLocaleSubscriptions();
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "pk-concurrency",
      VAPID_PRIVATE_KEY: "sk-concurrency",
    });
    // 404 is not a retryable status, so the real agencies' alert sources fail
    // without walking the retry ladder. Keeps the test hermetic and fast.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );

    const events: string[] = [];
    const baseline = makeTestProvider();
    const withSnapshotPort = (id: string, port: () => Promise<AgencySnapshot>) =>
      ({
        ...baseline,
        manifest: { ...baseline.manifest, id },
        snapshot: { get: port },
      }) as AgencyProvider;

    // The slow agency unblocks itself, so a serialized cycle still terminates
    // and the test fails on the ordering assertion rather than hanging.
    dangerouslyRegisterProvider(
      withSnapshotPort("cycle-slow", async () => {
        events.push("slow:enter");
        await new Promise((resolve) => setTimeout(resolve, 200));
        events.push("slow:exit");
        throw new Error("slow agency unavailable");
      }),
    );
    dangerouslyRegisterProvider(
      withSnapshotPort("cycle-fast", async () => {
        events.push("fast:enter");
        return { agencyId: "cycle-fast", generatedAt: 0, freshness: "live", alerts: [] };
      }),
    );

    const cycle = runEvaluationCycle();
    expect(runEvaluationCycle()).toBe(cycle);
    await cycle.catch(() => undefined);

    // Both ports ran, so the cycle is not silently skipping agencies.
    expect(events).toContain("slow:enter");
    expect(events).toContain("fast:enter");
    // The ordering is the whole fact: under `concurrency: 1` the runner cannot
    // reach the fast agency until the slow one has already exited.
    expect(events.indexOf("fast:enter")).toBeLessThan(events.indexOf("slow:exit"));
  });

  it("never exceeds the six connections one Worker invocation may hold open", async () => {
    stubEligibleLocaleSubscriptions();
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "pk-cap",
      VAPID_PRIVATE_KEY: "sk-cap",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );

    // Eight synthetic agencies, each holding its slot for long enough that a
    // cap high enough to admit them all would show up as eight in flight. The
    // real registered agencies are in the same pool, so this counts the whole
    // fanout rather than only the synthetic part.
    const baseline = makeTestProvider();
    let inFlight = 0;
    let peak = 0;
    for (let index = 0; index < 8; index += 1) {
      dangerouslyRegisterProvider({
        ...baseline,
        manifest: { ...baseline.manifest, id: `cap-${index}` },
        snapshot: {
          get: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 30));
            inFlight -= 1;
            return { agencyId: `cap-${index}`, generatedAt: 0, freshness: "live", alerts: [] };
          },
        },
      } as AgencyProvider);
    }

    await runEvaluationCycle().catch(() => undefined);

    // Cloudflare allows six simultaneously open connections per invocation, and
    // one evaluation task is one agency's snapshot fetch. Exceeding the cap
    // fails the feeds it is meant to protect, so the bound is not advisory.
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
  });
});

describe("ProductionScheduler hosting detection & bootstrap", () => {
  it("does not arm an interval when its self-host entrypoint is called on Workers", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Cloudflare-Workers)" });
    startSelfHostedScheduler(100);

    expect(loggerMocks.info).not.toHaveBeenCalledWith(
      expect.stringContaining("starting self-hosted background alert scheduler"),
    );
  });

  it("runs the warmup and interval through the public cycle seam", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("navigator", undefined);
      clearServerEnvChannels(vapidVarNames);
      startSelfHostedScheduler(20_000);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(loggerMocks.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(loggerMocks.warn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels warmup and invalidates an interval callback after stop", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("navigator", undefined);
      clearServerEnvChannels(vapidVarNames);
      startSelfHostedScheduler(1_000);
      await stopSelfHostedScheduler();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loggerMocks.warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("no-ops on Cloudflare even when called repeatedly", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Cloudflare-Workers)" });
    expect(startScheduler()).toEqual({ hosting: "cloudflare", started: false });
    expect(startScheduler()).toEqual({ hosting: "cloudflare", started: false });
  });
});

describe("DevAlertSpoof snapshot construction", () => {
  it("applies every override: agency, line, stations, severity, kind, and copy", () => {
    const snapshot = buildSpoofSnapshot("regional", 1_000, {
      lineId: "R1",
      stations: ["Hub", "Unknown Station"],
      severity: "degraded",
      kind: "slow-service",
      title: "CLI spoof title",
      description: "CLI spoof body",
      routeIds: ["26"],
    });

    expect(snapshot.agencyId).toBe("regional");
    expect(snapshot.alerts).toHaveLength(1);
    const alert = snapshot.alerts[0];
    expect(alert.severity).toBe("degraded");
    expect(alert.kind).toBe("slow-service");
    expect(alert.affectedLineIds).toEqual(["R1"]);
    expect(alert.affectedStations).toEqual([
      { stationId: "hub", stationName: "Hub" },
      { stationName: "Unknown Station" },
    ]);
    expect(alert.affectedRouteIds).toEqual(["26"]);
    expect(alert.title).toBe("CLI spoof title");
    expect(alert.description).toBe("CLI spoof body");
  });

  it("mints a fresh alert id per call so delivery dedup never swallows repeat triggers", () => {
    const first = buildSpoofSnapshot("sample", 1_000).alerts[0].id;
    const second = buildSpoofSnapshot("sample", 2_000).alerts[0].id;
    expect(first).not.toBe(second);
  });
});

const SCHEDULED_TIME = 1779000000000;

function scheduledContext(): {
  ctx: ScheduledEventContext;
  promises: Promise<unknown>[];
} {
  const promises: Promise<unknown>[] = [];
  return {
    promises,
    ctx: {
      waitUntil: (promise) => {
        promises.push(promise);
      },
    },
  };
}

describe("handleScheduledEvent dispatch", () => {
  const runEvaluationCycleMock = vi.fn();

  function dispatch(
    event: { cron: string; scheduledTime: number },
    ctx: ScheduledEventContext,
  ): void {
    handleScheduledEvent(event, {}, ctx, {
      runEvaluationCycle: runEvaluationCycleMock,
    });
  }

  it("propagates evaluation-cycle rejections out of waitUntil instead of settling them", async () => {
    runEvaluationCycleMock.mockRejectedValueOnce(new Error("evaluation cycle exploded"));
    const { ctx, promises } = scheduledContext();

    dispatch({ cron: ALERT_EVALUATION_CRON, scheduledTime: SCHEDULED_TIME }, ctx);

    // The rejection must reach Cloudflare's Cron Past Events — no
    // catch-and-settle inside the dispatcher.
    await expect(promises[0]).rejects.toThrow("evaluation cycle exploded");
  });
});

describe("evaluation cycle source cadence", () => {
  afterEach(() => {
    dangerouslyResetProviders();
  });

  it("engages the Cloudflare crawl caps through the scheduled slow dispatch", async () => {
    // Routing -> caps end to end: the scheduled event (not a hand-built
    // selection) drives a real evaluation with the hosting probe pinned to
    // Cloudflare, and the capped crawl is what actually fetches.
    dangerouslyRegisterProvider(
      makeTestProvider({
        id: "cadence-capped",
        alerts: [
          {
            type: "web",
            url: "https://example.test/cadence-capped",
            parser: "ghd-news-service-advisories",
          },
        ],
      }),
    );
    notificationReads.subscriptions.mockResolvedValue([openSubscriber(["cadence-capped"])]);
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "pk-cadence",
      VAPID_PRIVATE_KEY: "sk-cadence",
    });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Cloudflare-Workers)" });
    const card = (name: string, next?: number) => `
      <div class="blogItem"><div class="blogItem-contentContainer">
        <h2><a class="newsTitle" href="https://example.test/news/${name}.aspx">${name}</a></h2>
        <p><strong>Routes affected</strong>: ${name}</p>
      </div></div>${
        next === undefined
          ? ""
          : `<div class="pagination-container"><a href="/cadence-capped?page=${next}">${next}</a></div>`
      }`;
    const bodies: Record<string, string> = {};
    for (let page = 1; page <= 5; page += 1) {
      bodies[
        page === 1
          ? "https://example.test/cadence-capped"
          : `https://example.test/cadence-capped?page=${page}`
      ] = card(`Route ${page}`, page < 5 ? page + 1 : undefined);
    }
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        const body = bodies[url];
        return body === undefined
          ? new Response(null, { status: 404 })
          : new Response(body, { status: 200 });
      }),
    );
    const promises: Promise<unknown>[] = [];
    const ctx: ScheduledEventContext = {
      waitUntil: (promise) => {
        promises.push(promise);
      },
    };

    try {
      handleScheduledEvent(
        { cron: SLOW_ALERT_EVALUATION_CRON, scheduledTime: SCHEDULED_TIME },
        {},
        ctx,
      );
      await Promise.all(promises.map((promise) => promise.catch(() => undefined)));

      // Five chained pages, but the Cloudflare ceiling stops the crawl at
      // three: routing reached the capped adapter, not an uncapped one.
      expect(
        fetchedUrls.filter((url) => url.startsWith("https://example.test/cadence-capped")),
      ).toEqual([
        "https://example.test/cadence-capped",
        "https://example.test/cadence-capped?page=2",
        "https://example.test/cadence-capped?page=3",
      ]);
    } finally {
      vi.unstubAllGlobals();
      await resetSchedulerForTests();
    }
  });

  it("bounds real scheduled polling across cache and HTTP operations", async () => {
    const fake = createFakeConditionalCache();
    for (let index = 0; index < 24; index += 1) {
      dangerouslyRegisterProvider(
        makeTestProvider({
          id: `budget-${index}`,
          alerts: [
            {
              type: "json",
              parser: "generic-alert-feed",
              url: `https://example.test/budget-${index}`,
            },
          ],
        }),
      );
    }
    notificationReads.subscriptions.mockResolvedValue([
      openSubscriber(Array.from({ length: 24 }, (_, index) => `budget-${index}`)),
    ]);
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({ VAPID_PUBLIC_KEY: "pk-budget", VAPID_PRIVATE_KEY: "sk-budget" });
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubGlobal("caches", { default: fake.cache });
    const fetchImpl = vi.fn(async () => new Response("[]"));
    vi.stubGlobal("fetch", fetchImpl);
    const { ctx, promises } = scheduledContext();
    handleScheduledEvent({ cron: ALERT_EVALUATION_CRON, scheduledTime: SCHEDULED_TIME }, {}, ctx);
    await Promise.all(promises);
    expect(fetchImpl.mock.calls.length + fake.operations().length).toBe(49);
    expect(fetchImpl.mock.calls.length).toBeLessThan(24);
  });
});

describe("Workers notification work selection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    dangerouslyResetProviders();
  });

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

  it("does not poll any feeds when no subscriptions exist", async () => {
    workerSetup();
    notificationReads.subscriptions.mockResolvedValue([]);
    const fetchImpl = vi.mocked(globalThis.fetch);
    await runEvaluationCycle({
      presenceTypes: FAST_ALERT_SOURCE_TYPES,
      onAggregate: "swallow+debug",
    });
    expect(notificationReads.subscriptions).toHaveBeenCalledTimes(1);
    expect(notificationReads.outstandingTargets).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["its window is closed", "2027-01-04T11:54:00Z", undefined, ["held"]],
    ["its window is about to open", "2027-01-04T11:55:00Z", undefined, ["followed", "held"]],
    // 07:00 in New York is an hour earlier in UTC once clocks change.
    ["it opens after a clock change", "2027-03-15T10:55:00Z", undefined, ["followed", "held"]],
    [
      "it holds a station row",
      "2027-01-04T03:00:00Z",
      { isStationRows: true },
      ["followed", "held"],
    ],
    ["it holds a debt", "2027-01-04T03:00:00Z", { isDebtOnly: true }, ["followed", "held"]],
  ] as const)("polls a followed agency when %s only if needed", async (_case, at, row, polled) => {
    workerSetup();
    vi.useFakeTimers({ now: Date.parse(at), toFake: ["Date"] });
    const reads: string[] = [];
    for (const id of ["followed", "held", "unrelated"])
      dangerouslyRegisterProvider({
        ...makeTestProvider({
          id,
          alerts: [
            { type: "json", parser: "generic-alert-feed", url: `https://example.test/${id}` },
          ],
        }),
        snapshot: {
          get: async (): Promise<AgencySnapshot> => {
            reads.push(id);
            return { agencyId: id, generatedAt: 0, freshness: "live", alerts: [] };
          },
        },
      });
    const rider: PushSubscriptionRecord = {
      ...scheduledSubscriber(["followed"]),
      timezone: "America/New_York",
      commuteSchedules: [
        { id: "am", label: "AM", enabled: true, days: [1], start: "07:00", end: "09:00" },
      ],
    };
    notificationReads.subscriptions.mockResolvedValue([rider]);
    notificationReads.outstandingTargets.mockResolvedValue([
      { agencyId: "held", subscriptionId: rider.id },
      ...(row ? [{ agencyId: "followed", subscriptionId: rider.id, ...row }] : []),
    ]);
    await runEvaluationCycle({
      presenceTypes: FAST_ALERT_SOURCE_TYPES,
      onAggregate: "swallow+debug",
    });
    vi.useRealTimers();
    expect([...new Set(reads)].sort()).toEqual(polled);
  });

  it("fails before polling if the subscriptions repository read fails", async () => {
    workerSetup();
    notificationReads["subscriptions"].mockRejectedValue(new Error("repository unavailable"));
    await expect(runEvaluationCycle({ presenceTypes: FAST_ALERT_SOURCE_TYPES })).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("Workers recipients holding only an earlier target's debt", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    dangerouslyResetProviders();
  });

  const hour = 60 * 60 * 1000;
  const debtId = `${TARGET_DEBT_PREFIX}route:15\u001fclosure`;
  const always = {
    id: "always",
    label: "Always",
    enabled: true,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "00:00",
    end: "23:59",
  };

  interface Tick {
    /** Agencies sorted first, each with one recipient due a new severe push. */
    readonly pushers?: number;
    /** Agencies sorted last, each costing one ledger read. */
    readonly fillers?: number;
    /** Whether the debts' agencies answer with a partial read. */
    readonly partial?: boolean;
    /** Agencies whose one recipient holds only a debt. */
    readonly debtAgencies?: number;
    readonly debt?: boolean;
    /** The debt's recipient no longer follows anything in its agency. */
    readonly unfollowed?: boolean;
    /** How long the debt's notice has already been missing from partial reads. */
    readonly absentFor?: number;
    readonly locale?: "en-CA" | "fr-CA";
    /** An open commute window selects the debt's recipient with everyone else. */
    readonly debtWindow?: boolean;
    /** Nobody but the debts' recipients has anything in the ledger or a favourite. */
    readonly alone?: boolean;
    /** Recipients holding only a debt in each of its agencies. */
    readonly debtRiders?: number;
    /** When the tick fires. */
    readonly at?: number;
    readonly selfHosted?: boolean;
    readonly cron?: string;
    /** When the cron was scheduled, if the run started after it. */
    readonly scheduledTime?: number;
    /** How long each push request takes before the push service refuses it. */
    readonly sendMs?: number;
    /** The debts' feeds fail, or never answer. */
    readonly feed?: "failing" | "silent";
    /** Each debt's recipient is also owed a push their feed no longer lists. */
    readonly owed?: boolean;
    /** The debts' manifests record a closure that ended yesterday, whose push was sent. */
    readonly closed?: boolean;
  }

  /** One scheduled Workers run on a seeded SQL ledger, at its real query budget. */
  async function tick({
    pushers = 0,
    fillers = 0,
    partial = false,
    debt = true,
    debtAgencies = 1,
    unfollowed = false,
    absentFor,
    locale = "en-CA",
    debtWindow = false,
    alone = false,
    debtRiders = 1,
    at,
    selfHosted = false,
    cron,
    scheduledTime,
    sendMs,
    feed,
    owed = false,
    closed = false,
  }: Tick) {
    dangerouslyResetProviders();
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({ VAPID_PUBLIC_KEY: "fictional-public", VAPID_PRIVATE_KEY: "fictional" });
    if (!selfHosted) vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const { makeD1SubscriptionRepositoryService, SubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const db = await createMemoryD1();
    const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    // A wall-clock minute the slow cadence shares would skip the deferred debt work.
    const wallClock = Date.now();
    const sharedMinute = Math.floor(wallClock / 60_000) % (SLOW_ALERT_TICK_MS / 60_000) === 0;
    const clock = at ?? (sharedMinute ? wallClock + 2 * 60_000 : undefined);
    if (clock !== undefined) vi.spyOn(Date, "now").mockReturnValue(clock);
    if (sendMs !== undefined) vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const closedDate = new Date(now - 24 * hour).toISOString().slice(0, 10);
    const numbered = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(2, "0")}`);
    const pushing = numbered("a-push", pushers);
    const reading = numbered("d-read", fillers);
    const owing = numbered("b-debt", debtAgencies);
    const feeds = new Map<string, number>();
    /** The recipient of each agency, and the further ones holding only its debt. */
    const ridersOf = (agencyId: string) =>
      owing.includes(agencyId)
        ? [agencyId, ...numbered(`${agencyId}-rider`, debtRiders - 1)]
        : [agencyId];
    for (const agencyId of [...pushing, ...owing, ...(alone ? [] : ["c-absent"]), ...reading]) {
      const isDebt = owing.includes(agencyId);
      // With no window, or nothing followed, only the debt could select its recipient.
      const isSelected = !isDebt || unfollowed || debtWindow;
      for (const id of ridersOf(agencyId))
        await Effect.runPromise(
          repository.upsertSubscription({
            ...scheduledSubscriber([]),
            id,
            endpoint: `https://example.test/${id}`,
            favouriteSurfaceRoutes: isDebt && unfollowed ? [] : [{ agencyId, routeId: "15" }],
            commuteSchedules: isSelected ? [always] : [],
            locale: isDebt ? locale : "en-CA",
            timezone: "UTC",
          }),
        );
      const snapshot = interpretSnapshot(
        {
          header: { version: "2.0", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: pushing.includes(agencyId)
            ? [
                {
                  id: "closure",
                  title: "No service",
                  effect: "NO_SERVICE",
                  routeIds: ["15"],
                  startsAt: now - hour,
                  updatedAt: now - hour,
                },
              ]
            : [],
        },
        { agencyId, now, lineIds: [] },
      );
      const isPartial = agencyId === "c-absent" || (isDebt && partial);
      dangerouslyRegisterProvider({
        ...makeTestProvider({
          id: agencyId,
          ...(isDebt && closed
            ? {
                timezone: "UTC",
                alertInterpretation: {
                  statedClosures: [
                    { date: closedDate, text: "No service.", url: "https://example.com/news" },
                  ],
                },
              }
            : {}),
        }),
        snapshot: {
          get: async () => {
            feeds.set(agencyId, (feeds.get(agencyId) ?? 0) + 1);
            if (isDebt && feed === "failing") throw new Error("feed unavailable");
            if (isDebt && feed === "silent") return new Promise<never>(() => {});
            return isPartial
              ? { ...snapshot, freshness: "stale", partialRead: true, partialCoverage: true }
              : snapshot;
          },
        },
      } as AgencyProvider);
    }
    await Effect.runPromise(repository.getActiveSubscriptions());
    const row = {
      id: "seeded",
      alertId: "closure",
      incidentKey: "v1-seeded",
      routeId: "15",
      status: "active_sent" as const,
      deliveredAt: now - 3 * hour,
      locale,
    };
    if (!alone)
      await Effect.runPromise(
        repository.recordDelivery({
          ...row,
          agencyId: "c-absent",
          subscriptionId: "c-absent",
          locale: "en-CA",
          absentSince: now - 2 * hour,
        }),
      );
    for (const agencyId of debt ? owing : [])
      for (const id of ridersOf(agencyId))
        await Effect.runPromise(
          repository.recordDelivery({
            ...row,
            id: `debt-${id}`,
            agencyId,
            subscriptionId: id,
            alertId: debtId,
            incidentKey: `${debtId}\u001f`,
            lapsedSince: now - hour,
            absentSince: absentFor === undefined ? undefined : now - absentFor,
          }),
        );
    for (const agencyId of owed ? owing : [])
      await Effect.runPromise(
        repository.recordDelivery({
          ...row,
          id: "owed",
          agencyId,
          subscriptionId: agencyId,
          alertId: "owed:v1-owed:closure",
          incidentKey: "v1-owed",
          status: "push_owed",
          deliveredAt: now - hour,
        }),
      );
    if (closed)
      await Effect.runPromise(
        repository.recordDelivery({
          ...row,
          id: "closed",
          agencyId: "b-debt00",
          subscriptionId: "b-debt00",
          alertId: "closed",
          incidentKey: incidentKeyForAlert("b-debt00", {
            incidentIdentity: recordedClosureIdentity(closedDate),
          } as AgencyAlert),
        }),
      );
    const pushed: string[] = [];
    /** When each push request started, from the tick. */
    const sentAt: number[] = [];
    const evaluator = await Effect.runPromise(
      AlertEvaluatorService.pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, repository),
                createMockVapidClient(async (subscription) => {
                  sentAt.push(Date.now() - now);
                  if (sendMs !== undefined) {
                    vi.setSystemTime(Date.now() + sendMs);
                    return { success: false, statusCode: 503, expired: false };
                  }
                  pushed.push(subscription.id);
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
    notificationDb.current = db;
    const evaluations = vi.spyOn(agencyTaskRunner, "evaluateSnapshot");

    // A silent feed is waited on by timers alone, which only the fake clock can end.
    if (feed === "silent") vi.useFakeTimers({ now });
    const running = runEvaluationCycle({ onAggregate: "swallow+debug", cron, scheduledTime });
    if (feed === "silent") await vi.advanceTimersByTimeAsync(TARGET_DEBT_START_LIMIT_MS + 1_000);
    await running;
    const ran = Date.now() - now;

    notificationDb.current = undefined;
    const status = async (agencyId: string, alertId: string) =>
      (await Effect.runPromise(repository.getDelivery(agencyId, alertId, agencyId)))?.status;
    return {
      others: { pushed: pushed.sort(), retired: await status("c-absent", "closure") },
      debt: await status("b-debt00", debtId),
      owed: await status("b-debt00", "owed:v1-owed:closure"),
      sentAt,
      ran,
      debtFeedReads: feeds.get("b-debt00"),
      debtEvaluations: evaluations.mock.calls.flatMap(([provider, , options]) =>
        provider.manifest.id === "b-debt00"
          ? [options?.subscriptions?.map((subscription) => subscription.id)]
          : [],
      ),
    };
  }

  it.each([
    { host: "Workers", selfHosted: false, debtRiders: 12, sendMs: 10_000 },
    { host: "self-hosted", selfHosted: true, debtRiders: 250, sendMs: 250 },
  ])(
    "ends slow earlier-target all-clears before the next $host tick",
    async ({ selfHosted, debtRiders, sendMs }) => {
      const result = await tick({ selfHosted, debtRiders, sendMs, debtWindow: true, alone: true });

      expect(result.sentAt.length).toBeGreaterThan(1);
      expect(Math.max(...result.sentAt)).toBeLessThan(TARGET_DEBT_START_LIMIT_MS);
      expect(result.ran).toBeLessThan(60_000);
    },
    20_000,
  );

  it("stops waiting at the start limit for a feed read only for a debt", async () => {
    const result = await tick({ unfollowed: true, alone: true, feed: "silent" });

    expect(result).toMatchObject({ debtFeedReads: 1, debt: "active_sent" });
  });

  it("fetches a failed feed once for a debt's agency", async () => {
    const result = await tick({ feed: "failing" });

    expect(result.debtFeedReads).toBe(1);
  });

  it("sends a recorded closure's all-clear while its agency's read fails", async () => {
    const result = await tick({ feed: "failing", closed: true, debt: false, debtWindow: true });

    expect(result.others.pushed).toEqual(["b-debt00"]);
  });

  it("still closes a French rider's notice missing from partial reads once other work leaves queries", async () => {
    const options = { partial: true, absentFor: 2 * hour, locale: "fr-CA" as const };

    const result = await tick(options);

    expect(result.debt).toBe("cleared_silent");
  });

  it("starts with a different recipient of a debt on the next tick", async () => {
    const at = Math.floor(Date.now() / SLOW_ALERT_TICK_MS) * SLOW_ALERT_TICK_MS + 2 * 60_000;
    const first = await tick({ debtRiders: 2, at });
    vi.restoreAllMocks();
    const next = await tick({ debtRiders: 2, at: at + 60_000 });

    expect(next.debtEvaluations.at(-1)).toEqual([...first.debtEvaluations.at(-1)!].reverse());
  });
});
