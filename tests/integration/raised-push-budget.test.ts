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
import {
  FAST_ALERT_SOURCE_TYPES,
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
const MINUTE = 60_000;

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

const DAY = 24 * 60 * MINUTE;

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

  // The tick fires just before the quiet riders' window opens, and the due pushes take the
  // run past it, so only the leftover work finds them open.
  const opening = { window: { start: "12:05", end: "13:00" } };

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
  ])(
    "costs no push a query when %s outside the window",
    async (_, read, subscribers, rows) => {
      const { withRows, without } = await compare([read], subscribers, rows, range(6, 20));

      expect(withRows).toEqual(without);
      expect(without.at(-1)).toEqual(["owed suspension"]);
    },
    30_000,
  );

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

  it.each<[string, readonly Read[], typeof OPEN]>([["end", ending, OPEN]])(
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

  it("reads each snapshot once for both its due and its quiet riders", async () => {
    const { fetched } = await run(
      [{ alpha: [] }],
      [rider("due", "alpha"), rider("quiet", "alpha", { window: CLOSED })],
      { rows: [raisedRow("quiet", "alpha")] },
    );

    expect(fetched[0]).toEqual(["alpha"]);
  });

  describe("retiring a row only the leftover work reads", () => {
    const quiet = rider("quiet", "alpha", { window: CLOSED });
    const empty = { alpha: [], beta: [] };
    const other = rider("other", "beta");

    const never = rider("quiet", "alpha", {
      commuteSchedules: [{ ...quiet.commuteSchedules[0]!, enabled: false }],
    });

    it.each<[string, PushSubscriptionRecord, AlertDeliveryRecord, string[]]>([
      ["its notice ends outside the window", quiet, raisedRow("quiet", "alpha"), []],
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
      [
        "its rider can never be notified and it is eight days held",
        never,
        raisedRow("quiet", "alpha", { lapsedSince: BASE - 9 * DAY }),
        [],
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
  });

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

  it("reads no raised row on a partial read after that time", async () => {
    const reads = [{ alpha: [], beta: [suspension] }];
    const riders = [rider("held", "alpha"), rider("second", "beta")];
    const rows = [raisedRow("held", "alpha")];

    const quick = await run(reads, riders, { rows, partial: ["alpha"] });
    const slow = await run(reads, riders, { rows, partial: ["alpha"], sendMs: 46_000 });

    expect(quick.timed).toEqual(["held"]);
    expect(slow.timed).toEqual([]);
  });
});
