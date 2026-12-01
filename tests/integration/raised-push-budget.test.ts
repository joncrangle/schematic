vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";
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
import type { AlertDeliveryRecord, PushSubscriptionRecord } from "~/domain/notifications/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import { ALERT_EVALUATION_CRON, SLOW_ALERT_EVALUATION_CRON } from "~/domain/notifications/cron";
import {
  FAST_ALERT_SOURCE_TYPES,
  handleScheduledEvent,
  runEvaluationCycle,
  resetSchedulerForTests,
} from "~/services/notifications/ProductionScheduler";
const { notificationStore } = vi.hoisted(() => ({
  notificationStore: {
    db: undefined as D1DatabaseBinding | undefined,
    queryLimit: 50,
    /** Runs while the first lease attempt is refused. */
    leaseWait: undefined as (() => void) | undefined,
  },
}));
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  const { createInvocationBudget: budgetOf } = await import("~/infrastructure/http/InvocationIo");
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: () => {
      const repository = actual.makeD1SubscriptionRepositoryService(notificationStore.db!, {
        fallbackTimezone: "UTC",
        queryBudget: budgetOf(notificationStore.queryLimit),
      });
      return Layer.succeed(actual.SubscriptionRepository, {
        ...repository,
        acquireEvaluationLease: (...args) => {
          const wait = notificationStore.leaseWait;
          if (wait === undefined) return repository.acquireEvaluationLease(...args);
          notificationStore.leaseWait = undefined;
          wait();
          return Effect.succeed(null);
        },
      });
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
  vi.useRealTimers();
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notificationStore.db = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// Not on a quarter hour, which the slow cadence shares and which starts no extra work.
const BASE = Date.parse("2026-10-14T12:01:00Z");
const QUARTER_HOUR = Date.parse("2026-10-14T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const alert = (id: string, isRaised = false): AgencyAlert => ({
  id,
  title: `Service suspended ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  raisedFrom: isRaised ? "degraded" : undefined,
  startsAt: 0,
  updatedAt: 0,
});
const raisedNotices = [1, 2, 3].map((index) => alert(`raised-${index}`, true));
const suspension = alert("suspension");

const OPEN = { start: "00:00", end: "23:59" };
/** Closed from the second read on. */
const BRIEF = { start: "12:01", end: "12:01" };
const CLOSED = { start: "00:00", end: "00:01" };

const rider = (
  id: string,
  agencyId: string,
  overrides: Partial<PushSubscriptionRecord> & { window?: typeof OPEN } = {},
): PushSubscriptionRecord => {
  const { window = OPEN, ...rest } = overrides;
  return {
    id,
    endpoint: `https://example.test/${id}`,
    auth: "fictional-auth",
    p256dh: "fictional-key",
    favouriteLines: [{ agencyId, lineId: "1" }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [
      { id: "window", label: "Window", enabled: true, days: [0, 1, 2, 3, 4, 5, 6], ...window },
    ],
    timezone: "UTC",
    createdAt: BASE,
    updatedAt: BASE,
    ...rest,
  };
};
const dueRiders = (count: number, agencyId: string) =>
  Array.from({ length: count }, (_, index) =>
    rider(`${agencyId}-${String(index).padStart(2, "0")}`, agencyId),
  );

/** A row an earlier read left for a notice only a rule raise rated severe. */
const raisedRow = (
  subscriptionId: string,
  agencyId: string,
  overrides: Partial<AlertDeliveryRecord> = {},
): AlertDeliveryRecord => ({
  id: `seed-${subscriptionId}-${agencyId}`,
  agencyId,
  alertId: "raised:ended",
  incidentKey: "v1-5eed-w",
  subscriptionId,
  lineId: "1",
  status: "active_sent",
  deliveredAt: BASE - MINUTE,
  locale: "en-CA",
  ...overrides,
});

type Read = Readonly<Record<string, readonly AgencyAlert[]>>;

describe.skipIf(!DatabaseSync)("rule-raised pushes within a Workers query budget", () => {
  /** Runs one scheduled tick per read; returns each tick's pushes and the rows left. */
  async function run(
    reads: readonly Read[],
    subscribers: readonly PushSubscriptionRecord[],
    {
      queryLimit = 10_000,
      rows = [] as readonly AlertDeliveryRecord[],
      /** How long each accepted push takes. */
      sendMs = 0,
      /** Notice ids whose pushes get no answer, each taking the whole request timeout. */
      unanswered = undefined as string | undefined,
      /** How long after its scheduled time a read still lists its notices. */
      listedMs = Number.POSITIVE_INFINITY,
      /** Agencies whose snapshot request takes 46 seconds. */
      slow = [] as readonly string[],
      /** Agencies whose snapshot request never returns. */
      hanging = [] as readonly string[],
      /** How long after its scheduled time the cron tick reaches the run. */
      lateMs = 0,
      /** How long the run's first attempt at the lease waits before it is refused. */
      leaseWaitMs = 0,
      selfHosted = false,
      /** Whether each push spends one of the invocation's subrequests. */
      countsSubrequests = false,
      minutes = reads.map((_, index) => index),
      partial = [] as readonly string[],
    } = {},
  ) {
    // A second run must wrap the real runtime, not the previous run's stub.
    vi.restoreAllMocks();
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    let tick = 0;
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => BASE + minutes[tick]! * MINUTE + elapsed);
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "fictional-public",
      VAPID_PRIVATE_KEY: "fictional-private",
    });
    if (!selfHosted) vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    for (const id of Object.keys(reads[0]!))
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
    const fetched: string[][] = reads.map(() => []);
    /** Reads and sends in the order they happened. */
    const log: string[][] = reads.map(() => []);
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async (): Promise<AgencySnapshot> => {
        fetched[tick]!.push(provider.manifest.id);
        log[tick]!.push(`read ${provider.manifest.id}`);
        if (hanging.includes(provider.manifest.id)) await new Promise<never>(() => {});
        if (slow.includes(provider.manifest.id)) elapsed += 46_000;
        const isListed = Date.now() < BASE + minutes[tick]! * MINUTE + listedMs;
        return {
          agencyId: provider.manifest.id,
          generatedAt: BASE,
          ...(partial.includes(provider.manifest.id)
            ? { freshness: "stale", partialRead: true, partialCoverage: true }
            : { freshness: "live" }),
          alerts: isListed ? [...(reads[tick]![provider.manifest.id] ?? [])] : [],
        };
      },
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
    for (const row of rows) await Effect.runPromise(repository.recordDelivery(row));
    // The daily cleanup spends its queries before any tick is bounded.
    await Effect.runPromise(repository.getActiveSubscriptions());
    notificationStore.db = db;
    notificationStore.queryLimit = queryLimit;
    const sent: string[][] = reads.map(() => []);
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, repository),
                createMockVapidClient(async (subscription, payload, options) => {
                  if (countsSubrequests) await options?.fetch?.(subscription.endpoint);
                  if (unanswered !== undefined && payload.data!.alertId!.startsWith(unanswered)) {
                    elapsed += 10_000;
                    return { success: false, statusCode: 0, expired: false };
                  }
                  log[tick]!.push(`send ${subscription.id}`);
                  sent[tick]!.push(`${subscription.id} ${payload.data!.alertId}`);
                  elapsed += sendMs;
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
    notificationStore.leaseWait =
      leaseWaitMs === 0 ? undefined : () => void (elapsed += leaseWaitMs);
    let finishedAt = BASE;
    for (; tick < reads.length; tick += 1) {
      // A tick that fires while a run still holds the lease waits for it.
      elapsed = Math.max(0, finishedAt - (BASE + minutes[tick]! * MINUTE));
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
        ...(lateMs === 0 ? {} : { scheduledTime: Date.now() - lateMs }),
      });
      finishedAt = Date.now();
    }
    tick = reads.length - 1;
    const left = await db
      .prepare(
        "SELECT subscription_id, status, absent_since FROM alert_deliveries WHERE incident_key LIKE '%-w'",
      )
      .all<{ subscription_id: string; status: string; absent_since: number }>();
    return {
      sent,
      fetched,
      log,
      raised: Object.fromEntries(
        (left.results ?? []).map((row) => [row.subscription_id, row.status]),
      ),
      // An unset timer is stored as zero.
      timed: (left.results ?? []).flatMap((row) => (row.absent_since ? [row.subscription_id] : [])),
    };
  }

  /**
   * Fires the fast and slow crons at these offsets under one virtual clock, so a run that
   * holds the lease makes the other cron wait. Returns when each push was sent.
   */
  async function runCrons(
    listing: (agencyId: string, ms: number) => readonly AgencyAlert[],
    subscribers: readonly PushSubscriptionRecord[],
    {
      fast,
      slow,
      endMs,
      unanswered,
    }: { fast: readonly number[]; slow: readonly number[]; endMs: number; unanswered: string },
  ) {
    vi.restoreAllMocks();
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    // Every stored time, the lease's included, follows this clock.
    vi.useFakeTimers({ now: QUARTER_HOUR });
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
    const agencies = [...new Set(subscribers.map((each) => each.favouriteLines[0]!.agencyId))];
    for (const id of agencies)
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
      getSnapshot: async (): Promise<AgencySnapshot> => ({
        agencyId: provider.manifest.id,
        generatedAt: QUARTER_HOUR,
        freshness: "live",
        alerts: [...listing(provider.manifest.id, Date.now() - QUARTER_HOUR)],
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
    await Effect.runPromise(repository.getActiveSubscriptions());
    notificationStore.db = db;
    notificationStore.queryLimit = 10_000;
    notificationStore.leaseWait = undefined;
    const sentAt: [string, number][] = [];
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
                  if (payload.data!.alertId!.startsWith(unanswered)) {
                    // The first gives up sooner, so later sends start off the ten second grid.
                    await new Promise((resolve) =>
                      setTimeout(resolve, subscription.id.endsWith("0") ? 6_000 : 10_000),
                    );
                    return { success: false, statusCode: 0, expired: false };
                  }
                  sentAt.push([
                    `${subscription.id} ${payload.data!.alertId}`,
                    Date.now() - QUARTER_HOUR,
                  ]);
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
    const runs: Promise<unknown>[] = [];
    const context = { waitUntil: (run: Promise<unknown>) => void runs.push(run) };
    for (let second = 0; second * 1000 <= endMs; second += 1) {
      const offset = second * 1000;
      // Both crons fire at the same instant on a quarter hour, fast first.
      if (fast.includes(offset))
        handleScheduledEvent(
          { cron: ALERT_EVALUATION_CRON, scheduledTime: QUARTER_HOUR + offset },
          {},
          context,
        );
      if (slow.includes(offset))
        handleScheduledEvent(
          { cron: SLOW_ALERT_EVALUATION_CRON, scheduledTime: QUARTER_HOUR + offset },
          {},
          context,
        );
      await vi.advanceTimersByTimeAsync(1000);
    }
    await Promise.allSettled(runs);
    return { sentAt };
  }

  /** The reads' last pushes at every query limit, with the given rows and without them. */
  async function compare(
    reads: readonly Read[],
    subscribers: readonly PushSubscriptionRecord[],
    rows: readonly AlertDeliveryRecord[],
    limits: readonly number[],
  ) {
    const withRows: string[][] = [];
    const without: string[][] = [];
    for (const queryLimit of limits) {
      without.push((await run(reads, subscribers, { queryLimit })).sent.at(-1)!.sort());
      withRows.push((await run(reads, subscribers, { queryLimit, rows })).sent.at(-1)!.sort());
    }
    return { withRows, without };
  }
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);

  it.each<[string, Read, PushSubscriptionRecord[], AlertDeliveryRecord[]]>([
    [
      "a due agency also holds one in another language",
      { alpha: [], beta: [suspension] },
      [
        rider("due", "alpha"),
        rider("quiet", "alpha", { window: CLOSED, locale: "fr-CA" }),
        rider("owed", "beta"),
      ],
      [raisedRow("quiet", "alpha", { locale: "fr-CA" })],
    ],
    [
      "two agencies between the due ones hold one each",
      { alpha: [], beta: [], gamma: [], delta: [suspension] },
      [
        rider("due", "alpha"),
        rider("first", "beta", { window: CLOSED }),
        rider("second", "gamma", { window: CLOSED }),
        rider("owed", "delta"),
      ],
      [raisedRow("first", "beta"), raisedRow("second", "gamma")],
    ],
  ])(
    "costs no push a query when %s outside the window",
    async (_, read, subscribers, rows) => {
      const { withRows, without } = await compare([read], subscribers, rows, range(6, 20));

      expect(withRows).toEqual(without);
      expect(without.at(-1)).toEqual(["owed suspension"]);
    },
    30_000,
  );

  it("costs no push a query when due riders in earlier agencies hold raised rows", async () => {
    // The riders are in the main pass, so each would reserve a write for a row that is saved
    // apart from it, after every push.
    const agencies = ["alder", "ash", "aspen", "birch"];
    const holders = agencies.map((agencyId) => rider(`holder-${agencyId}`, agencyId));
    const read = { alder: [], ash: [], aspen: [], birch: [], oak: [suspension] };

    const { withRows, without } = await compare(
      [read],
      [...holders, ...dueRiders(8, "oak")],
      holders.map((each) => raisedRow(each.id, each.favouriteLines[0]!.agencyId)),
      range(8, 24),
    );

    const suspensions = (lists: string[][]) =>
      lists.map((sent) => sent.filter((push) => push.endsWith(" suspension")));
    expect(suspensions(withRows)).toEqual(suspensions(without));
    // The limits reach budgets that only just fit the pushes.
    expect(new Set(suspensions(without).map((sent) => sent.length)).size).toBeGreaterThan(2);
  });

  it("costs no push a query at the production limit", async () => {
    // Each earlier agency holds a due rider and a quiet one who reads another language.
    const earlier = ["alder", "ash", "aspen"];
    const quiet = earlier.map((agencyId) =>
      rider(`quiet-${agencyId}`, agencyId, { window: CLOSED, locale: "fr-CA" }),
    );
    const read = { alder: [], ash: [], aspen: [], beta: [suspension] };

    const { withRows, without } = await compare(
      [read],
      [
        ...earlier.map((agencyId) => rider(`due-${agencyId}`, agencyId)),
        ...quiet,
        ...dueRiders(20, "beta"),
      ],
      quiet.map((each) =>
        raisedRow(each.id, each.favouriteLines[0]!.agencyId, { locale: "fr-CA" }),
      ),
      [50],
    );

    expect(withRows).toEqual(without);
    expect(without[0]!.length).toBeGreaterThan(0);
  });

  it("takes no page place for a rider held only by an old raised row", async () => {
    const quiet = rider("quiet", "alpha", { window: CLOSED });

    const { sent } = await run(
      [{ alpha: [], beta: [suspension] }],
      [quiet, ...dueRiders(50, "beta")],
      { rows: [raisedRow("quiet", "alpha", { deliveredAt: BASE - 2 * DAY })] },
    );

    expect(sent[0]).toHaveLength(50);
  });

  // Two due agencies, with the one owed the suspension evaluated after the other.
  const due = [rider("early", "alpha"), rider("late", "delta")];
  const raisedHere = (window: typeof OPEN) => [
    rider("first", "beta", { window }),
    rider("second", "gamma", { window }),
  ];
  const ending: readonly Read[] = [
    { alpha: [], beta: raisedNotices, gamma: raisedNotices, delta: [] },
    { alpha: [], beta: [], gamma: [], delta: [suspension] },
  ];
  const listed: readonly Read[] = [ending[0]!, { ...ending[0]!, delta: [suspension] }];

  it.each<[string, readonly Read[], typeof OPEN]>([
    ["end", ending, OPEN],
    ["stay listed", listed, OPEN],
    ["end outside their rider's window", ending, BRIEF],
    ["stay listed outside their rider's window", listed, BRIEF],
  ])(
    "never costs a later agency its suspension while raised notices %s",
    async (_, reads, window) => {
      const withoutRaised = reads.map((read) => ({ ...read, beta: [], gamma: [] }));
      const subscribers = [...due, ...raisedHere(window)];
      let deliveredWithout = 0;
      for (const queryLimit of range(8, 34)) {
        const baseline = await run(withoutRaised, subscribers, { queryLimit });
        const { sent } = await run(reads, subscribers, { queryLimit });
        if (!baseline.sent[1]!.includes("late suspension")) continue;
        deliveredWithout += 1;
        expect({ queryLimit, sent: sent[1] }).toEqual({
          queryLimit,
          sent: expect.arrayContaining(["late suspension"]),
        });
      }
      // The range reaches budgets that only just fit the suspension.
      expect(deliveredWithout).toBeGreaterThan(5);
    },
    60_000,
  );

  // Only the leftover work reads gamma, whose rider follows nothing there.
  const followingNothing = rider("quiet", "gamma", { favouriteLines: [] });
  const lateReads = [{ alpha: raisedNotices, beta: [suspension], gamma: [] }];
  const lateRiders = [rider("first", "alpha"), rider("second", "beta"), followingNothing];
  const lateRows = [raisedRow("quiet", "gamma")];

  it("starts no raised read or send 45 seconds after the tick", async () => {
    const quick = await run(lateReads, lateRiders, { rows: lateRows });
    const slow = await run(lateReads, lateRiders, { rows: lateRows, sendMs: 46_000 });

    expect(quick.sent[0]).toHaveLength(4);
    expect(quick.fetched[0]).toContain("gamma");
    expect(slow.sent[0]).toEqual(["second suspension"]);
    expect(slow.fetched[0]).not.toContain("gamma");
  });

  it("counts a wait for the lease against that time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const done = run(lateReads, lateRiders, { rows: lateRows, leaseWaitMs: 46_000 }).then(
      (value) => void (result = value),
    );
    while (result === undefined) await vi.advanceTimersByTimeAsync(1_000);
    await done;

    expect(result.sent[0]).toEqual(["second suspension"]);
  });

  it("makes the other cron's run wait for no lease at a quarter hour", async () => {
    // Both crons fire together, so a fast run that is still sending holds the slow run
    // past its third wait, and its claim then keeps the next fast tick out.
    const waiting = Array.from({ length: 6 }, (_, index) => rider(`raised-${index}`, "alpha"));
    // A suspension lasts a minute, starting ten seconds in.
    const listing = (agencyId: string, ms: number) =>
      agencyId === "alpha" ? [raisedNotices[0]!] : ms >= 10_000 && ms < 70_000 ? [suspension] : [];

    const { sentAt } = await runCrons(listing, [...waiting, rider("late", "beta")], {
      fast: [0, 60_000, 120_000],
      slow: [0],
      endMs: 200_000,
      unanswered: "raised-",
    });

    // Read on its own tick, while it is still listed; the second is its all-clear.
    expect(sentAt).toEqual([
      ["late suspension", 60_000],
      ["late suspension", 120_000],
    ]);
  });

  it("counts a late tick against that time", async () => {
    const { sent } = await run(lateReads, lateRiders, { rows: lateRows, lateMs: 46_000 });

    expect(sent[0]).toEqual(["second suspension"]);
  });

  it("sends a suspension listed on the next tick after raised sends get no answer", async () => {
    const waiting = Array.from({ length: 8 }, (_, index) => rider(`raised-${index}`, "alpha"));

    const { sent } = await run(
      [
        { alpha: [raisedNotices[0]!], beta: [alert("first")], gamma: [] },
        { alpha: [], beta: [], gamma: [suspension] },
      ],
      [...waiting, rider("early", "beta", { window: BRIEF }), rider("late", "gamma")],
      // The first tick's own push takes five seconds, and the suspension soon leaves.
      { sendMs: 5_000, unanswered: "raised-", listedMs: 4_000 },
    );

    expect(sent[1]).toContain("late suspension");
  });

  it("reads no raised row on a partial read after that time", async () => {
    const reads = [{ alpha: [], beta: [suspension] }];
    const riders = [rider("held", "alpha"), rider("second", "beta")];
    const rows = [raisedRow("held", "alpha")];

    const quick = await run(reads, riders, { rows, partial: ["alpha"] });
    const slow = await run(reads, riders, { rows, partial: ["alpha"], sendMs: 46_000 });

    expect(quick.timed).toEqual(["held"]);
    expect(slow.timed).toEqual([]);
  });

  it("gives up a leftover read still waiting when that time comes", async () => {
    const { raised, sent } = await run(
      [{ beta: [suspension], gamma: [] }],
      [rider("second", "beta"), followingNothing],
      { rows: lateRows, hanging: ["gamma"], sendMs: 44_900 },
    );

    expect(sent[0]).toEqual(["second suspension"]);
    expect(raised.quiet).toBe("active_sent");
  });

  it("evaluates nothing from a leftover read that returns after that time", async () => {
    const { fetched, raised } = await run([{ gamma: [] }], [followingNothing], {
      rows: lateRows,
      slow: ["gamma"],
    });

    expect(fetched[0]).toEqual(["gamma"]);
    expect(raised.quiet).toBe("active_sent");
  });

  it("sends a self-hosted rider's raised pushes after the cycle, however long it ran", async () => {
    const reads = [{ alpha: raisedNotices, beta: [suspension] }];
    const riders = [rider("first", "alpha"), rider("second", "beta")];
    // These sends run apart from the cycle, so they may finish after it.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    const slow = await run(reads, riders, { selfHosted: true, sendMs: 46_000 });
    await settle();

    expect(slow.sent[0]).toHaveLength(4);
  });

  it("sends due riders' raised pushes before it reads for a quiet rider", async () => {
    const { log } = await run(
      [{ alpha: [raisedNotices[0]!], beta: [] }],
      [rider("due", "alpha"), rider("quiet", "beta", { favouriteLines: [] })],
      { rows: [raisedRow("quiet", "beta")] },
    );

    expect(log[0]).toEqual(["read alpha", "send due", "read beta"]);
  });

  // The tick fires just before the quiet riders' window opens, and the due pushes take the
  // run past it, so only the leftover work finds them open.
  const opening = { window: { start: "12:05", end: "13:00" } };

  it("spends one subrequest budget on the leftover work and everything before it", async () => {
    const quiet = Array.from({ length: 15 }, (_, index) =>
      rider(`quiet-${index}`, "beta", opening),
    );

    const { sent } = await run(
      [{ alpha: [suspension], beta: [raisedNotices[0]!] }],
      [...dueRiders(40, "alpha"), ...quiet],
      {
        rows: quiet.map((each) => raisedRow(each.id, "beta")),
        minutes: [3.75],
        sendMs: 500,
        countsSubrequests: true,
      },
    );

    expect(sent[0]).toHaveLength(49);
  });

  it("stops the leftover sends at that time", async () => {
    const quiet = [1, 2, 3].map((index) => rider(`quiet-${index}`, "beta", opening));

    const { sent } = await run(
      [{ alpha: [suspension], beta: [raisedNotices[0]!] }],
      [rider("due", "alpha"), ...quiet],
      {
        rows: quiet.map((each) => raisedRow(each.id, "beta")),
        minutes: [3.75],
        sendMs: 20_000,
      },
    );

    // A different rider goes first each tick, so only the count is fixed.
    expect(sent[0]![0]).toBe("due suspension");
    expect(sent[0]).toHaveLength(3);
  });

  it("sends only rule-raised pushes to a rider whose window opens during the run", async () => {
    const { sent } = await run(
      [{ alpha: [suspension, raisedNotices[0]!], beta: [suspension] }],
      [rider("later", "alpha", opening), rider("due", "beta")],
      { rows: [raisedRow("later", "alpha")], minutes: [3.75], sendMs: 30_000 },
    );

    expect(sent[0]).toEqual(["due suspension", "later raised-1"]);
  });

  it("reads each snapshot once for both its due and its quiet riders", async () => {
    const { fetched } = await run(
      [{ alpha: [] }],
      [rider("due", "alpha"), rider("quiet", "alpha", { window: CLOSED })],
      { rows: [raisedRow("quiet", "alpha")] },
    );

    expect(fetched[0]).toEqual(["alpha"]);
  });

  it("starts the leftover work at a different agency on later ticks", async () => {
    const quiet = ["alpha", "beta"].map((agencyId) =>
      rider(`quiet-${agencyId}`, agencyId, { favouriteLines: [] }),
    );

    const { fetched } = await run(
      Array.from({ length: 12 }, () => ({ alpha: [], beta: [] })),
      quiet,
      {
        rows: quiet.map((each, index) => raisedRow(each.id, ["alpha", "beta"][index]!)),
        partial: ["alpha", "beta"],
      },
    );

    expect(new Set(fetched.map((tick) => tick[0]))).toEqual(new Set(["alpha", "beta"]));
  });

  it("reads a rider due for a later page in the leftover work", async () => {
    const waiting = rider("alpha-zz", "alpha");

    const { sent } = await run([{ alpha: [] }], [...dueRiders(50, "alpha"), waiting], {
      rows: [raisedRow(waiting.id, "alpha")],
    });

    expect(sent[0]).toEqual(["alpha-zz ended"]);
  });

  it("keeps a reworded raised notice's row open outside its rider's window until the next", async () => {
    const riders = [rider("rider", "alpha", { window: BRIEF })];
    const listed = { alpha: [raisedNotices[0]!] };
    const reworded = { alpha: [{ ...raisedNotices[0]!, description: "Now worded differently." }] };
    const ended = { alpha: [] };
    // The window opens at 12:01 each day; the next two reads are outside it.
    const outside = [listed, reworded, ended];

    const waiting = await run(outside, riders, { minutes: [0, 2, 4] });
    const nextDay = await run([...outside, ended], riders, { minutes: [0, 2, 4, 24 * 60] });

    // Not closed as stranded, and nothing is sent while the window is closed.
    expect(waiting.raised.rider).toBe("active_sent");
    expect(waiting.sent[1]).toEqual([]);
    expect(waiting.sent[2]).toEqual([]);
    expect(nextDay.sent[3]).toEqual(["rider raised-1"]);
    expect(nextDay.raised.rider).toBe("cleared_sent");
  });

  describe("retiring a row only the leftover work reads", () => {
    const quiet = rider("quiet", "alpha", { window: CLOSED });
    const unfollowed = rider("quiet", "alpha", { favouriteLines: [] });
    const never = rider("quiet", "alpha", {
      commuteSchedules: [{ ...quiet.commuteSchedules[0]!, enabled: false }],
    });
    const empty = { alpha: [], beta: [] };
    const other = rider("other", "beta");

    it.each<[string, PushSubscriptionRecord, AlertDeliveryRecord, string[]]>([
      ["its notice ends outside the window", quiet, raisedRow("quiet", "alpha"), []],
      ["its rider follows nothing there", unfollowed, raisedRow("quiet", "alpha"), []],
      [
        "its rider can never be notified and it is eight days held",
        never,
        raisedRow("quiet", "alpha", { lapsedSince: BASE - 9 * DAY }),
        [],
      ],
      [
        "a source that never reads complete has long lacked it",
        quiet,
        raisedRow("quiet", "alpha"),
        ["alpha"],
      ],
      [
        "a quiet partial read is all its open-window rider has",
        rider("quiet", "alpha"),
        raisedRow("quiet", "alpha"),
        ["alpha"],
      ],
    ])("closes it when %s", async (_, subscriber, row, partial) => {
      const minutes = [0, 1, 120, 121];

      const { raised, sent } = await run(
        minutes.map(() => empty),
        [subscriber, other],
        { rows: [row], partial, minutes },
      );

      expect(raised.quiet).not.toBe("active_sent");
      expect(sent.flat().filter((push) => !push.includes("ended"))).toEqual([]);
    });

    it("closes it even when no one else has anything due", async () => {
      const { raised } = await run([{ alpha: [] }], [unfollowed], {
        rows: [raisedRow("quiet", "alpha")],
      });

      expect(raised.quiet).toBe("cleared_silent");
    });
  });
});
