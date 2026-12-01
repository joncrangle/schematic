vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { EVALUATION_LEASE_MS, EVALUATION_RUN_DEADLINE_MS } from "~/domain/notifications/cron";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { logger } from "~/infrastructure/logging/logger";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  makeD1SubscriptionRepositoryService,
  SubscriptionRepository,
  SubscriptionStorageError,
  type SubscriptionRepositoryService,
} from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import {
  ALERT_EVALUATION_CRON,
  resetSchedulerForTests,
  runEvaluationCycle,
  SLOW_ALERT_EVALUATION_CRON,
} from "~/services/notifications/ProductionScheduler";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { createMemoryD1 } from "../helpers/memoryD1";

const { shared } = vi.hoisted(() => ({ shared: { repository: undefined as unknown } }));

// Every cycle resolves the one repository the test inspects, whichever its store.
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: () =>
      Layer.succeed(
        actual.SubscriptionRepository,
        shared.repository as SubscriptionRepositoryService,
      ),
  };
});

vi.mock("~/infrastructure/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLevel: () => "none" },
}));

const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
// One minute past a quarter hour, so only the slow cadence is due elsewhere.
const NOW = Date.parse("2026-10-14T12:01:00Z");
const MINUTE = 60_000;
const CURSOR = "evaluate-alerts";
const QUARTER_HOUR = Date.parse("2026-10-14T12:15:00Z");

const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "fictional-key",
  auth: "fictional-auth",
  timezone: "UTC",
  favouriteLines: [{ agencyId: "leased", lineId: "1" }],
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
  createdAt: NOW,
  updatedAt: NOW,
};

const suspension: AgencyAlert = {
  id: "suspension",
  title: "Line 1 suspended",
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
};

/** Durations from 56 to 59 seconds in a fixed, irregular order. */
function uneven() {
  let step = 0;
  return () => 56_000 + ((step++ * 7) % 13) * 250;
}

describe.each(["memory", "SQL"] as const)("the evaluation lease on Workers (%s)", (store) => {
  let now = NOW;
  let alerts: AgencyAlert[] = [];
  let sent: string[] = [];
  /** How long each snapshot read takes, on the fake clock. */
  let readTime: () => number = () => 0;
  /** Runs inside each push, while its run still holds the lease. */
  let duringSend: () => Promise<unknown> = async () => {};
  let repository: SubscriptionRepositoryService;
  let evaluations = 0;

  beforeEach(async () => {
    now = NOW;
    alerts = [suspension];
    sent = [];
    evaluations = 0;
    duringSend = async () => {};
    readTime = () => 0;
    const db = await createMemoryD1();
    repository = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* SubscriptionRepository;
      }).pipe(
        Effect.provide(
          store === "SQL"
            ? createD1SubscriptionRepository(db, { fallbackTimezone: "UTC" })
            : createMemorySubscriptionRepository({ now: () => NOW }),
        ),
      ),
    );
    shared.repository = repository;
    // SQL retention pruning reads the real clock.
    await Effect.runPromise(
      repository.upsertSubscription({ ...rider, createdAt: Date.now(), updatedAt: Date.now() }),
    );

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
    vi.spyOn(Date, "now").mockImplementation(() => now);
    dangerouslyRegisterProvider(
      makeTestProvider({
        id: "leased",
        alerts: [{ type: "gtfs-rt", url: "https://example.test/leased" }],
      }),
    );
    const runtimeModule = await import("~/services/AgencyRuntime");
    const createRuntime = runtimeModule.createAgencyRuntime;
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async () => {
        const delay = provider.manifest.id === "leased" ? readTime() : 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        return {
          agencyId: provider.manifest.id,
          generatedAt: now,
          freshness: "live",
          alerts: provider.manifest.id === "leased" ? alerts : [],
        };
      },
    }));
    const dependencies = Layer.merge(
      Layer.succeed(SubscriptionRepository, repository),
      createMockVapidClient(async (_subscription, payload) => {
        sent.push(payload.title);
        await duringSend();
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)))),
    );
    vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockReturnValue(
      Effect.succeed({ evaluator }),
    );
    vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation(
      (_provider, snapshot, options) => {
        evaluations += 1;
        return Effect.runPromise(evaluator.evaluateAndDispatch(snapshot, Date.now(), options));
      },
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    restoreEnvChannels();
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const fastTick = () => runEvaluationCycle({ cron: ALERT_EVALUATION_CRON });
  const slowTick = () => runEvaluationCycle({ cron: SLOW_ALERT_EVALUATION_CRON });
  /** A run that took the lease and never released it. */
  const abandonedRun = (takenAt: number) =>
    Effect.runPromise(repository.acquireEvaluationLease(CURSOR, takenAt, EVALUATION_LEASE_MS));
  const isFree = async () => {
    const lease = await abandonedRun(now);
    if (lease === null) return false;
    await Effect.runPromise(lease.release());
    return true;
  };

  /** Runs a tick against a lease that is never freed, through all of its waits. */
  async function waitOut(tick: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cycle = tick();
    await vi.advanceTimersByTimeAsync(120_000);
    await cycle;
    vi.useRealTimers();
  }

  it("holds an overlapping run back until the first one finishes", async () => {
    const order: string[] = [];
    let finishSend = () => {};
    const sending = new Promise<void>((resolve) => {
      duringSend = () => {
        order.push("first run sending");
        resolve();
        return new Promise<void>((done) => (finishSend = done));
      };
    });

    const first = fastTick();
    await sending;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A different cadence, so the in-process single flight cannot join them.
    const second = runEvaluationCycle().then(() => order.push("second run finished"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(evaluations).toBe(1);

    finishSend();
    await first;
    await vi.advanceTimersByTimeAsync(5_000);
    await second;

    expect(order).toEqual(["first run sending", "second run finished"]);
    expect(evaluations).toBe(2);
    expect(sent).toHaveLength(1);
    expect(await isFree()).toBe(true);
  });

  it("leaves a skipped tick's work for the next one", async () => {
    const held = (await abandonedRun(now))!;

    now += MINUTE;
    await waitOut(fastTick);

    expect(evaluations).toBe(0);
    expect(sent).toHaveLength(0);
    expect(
      await Effect.runPromise(repository.getDeliveriesForSubscriptions("leased", ["rider"])),
    ).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "ProductionScheduler: evaluation skipped, another run holds the lease",
      {
        cron: ALERT_EVALUATION_CRON,
        waitedMs: expect.any(Number),
        skippedTicks: expect.any(Number),
      },
    );

    await Effect.runPromise(held.release());
    now += MINUTE;
    await fastTick();

    expect(sent).toHaveLength(1);
  });

  it("takes over a lease that has expired", async () => {
    await abandonedRun(now);

    now += EVALUATION_LEASE_MS - 1;
    await waitOut(fastTick);
    expect(sent).toHaveLength(0);

    now += 1;
    await fastTick();
    expect(sent).toHaveLength(1);
  });

  it("rotates past the reached recipients as it releases", async () => {
    await fastTick();

    expect(await Effect.runPromise(repository.getRecipientRotationCursor("evaluate-alerts"))).toBe(
      1,
    );
    expect(await isFree()).toBe(true);
    // The check above took the lease without recipients, which moves nothing.
    expect(await Effect.runPromise(repository.getRecipientRotationCursor("evaluate-alerts"))).toBe(
      1,
    );
  });

  it("leaves the cursor alone when no recipient is due", async () => {
    await Effect.runPromise(
      repository.upsertSubscription({
        ...rider,
        commuteSchedules: [],
        policyRevision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    await fastTick();

    expect(await Effect.runPromise(repository.getRecipientRotationCursor(CURSOR))).toBe(0);
    expect(await isFree()).toBe(true);
  });

  it("finishes a run whose lease release fails", async () => {
    const acquire = repository.acquireEvaluationLease;
    vi.spyOn(repository, "acquireEvaluationLease").mockImplementation((...claim) =>
      acquire(...claim).pipe(
        Effect.map((lease) =>
          lease === null
            ? lease
            : {
                ...lease,
                release: () =>
                  Effect.fail(new SubscriptionStorageError({ message: "storage unavailable" })),
              },
        ),
      ),
    );

    await expect(fastTick()).resolves.toBeUndefined();

    expect(sent).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "ProductionScheduler: evaluation lease not released",
      expect.anything(),
    );
  });

  it("releases the lease when the run fails", async () => {
    vi.spyOn(agencyTaskRunner, "runJob").mockRejectedValue(new Error("job failed"));

    await expect(fastTick()).rejects.toThrow("job failed");

    expect(await isFree()).toBe(true);
  });

  it.each([
    { cadence: "fast", cron: ALERT_EVALUATION_CRON, patience: 35_000, attempts: 4 },
    { cadence: "slow", cron: SLOW_ALERT_EVALUATION_CRON, patience: 315_000, attempts: 9 },
  ])(
    "has a $cadence run wait $patience ms, then give up its tick",
    async ({ cron, patience, attempts }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const held = (await abandonedRun(now))!;
      const acquire = vi.spyOn(repository, "acquireEvaluationLease");
      let finished = false;

      const cycle = runEvaluationCycle({ cron }).then(() => (finished = true));
      await vi.advanceTimersByTimeAsync(patience - 1);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await cycle;

      expect(evaluations).toBe(0);
      expect(acquire).toHaveBeenCalledTimes(attempts);

      // A run that gave up leaves no claim to hold the next one back.
      await Effect.runPromise(held.release());
      await waitOut(fastTick);
      expect(evaluations).toBe(1);
    },
  );

  it.each([
    { length: "56", duration: () => 56_000 },
    { length: "58", duration: () => 58_000 },
    // A fixed sequence spread over 56 to 59 seconds.
    { length: "56 to 59", duration: uneven() },
  ])(
    "runs every slow tick while fast runs take $length seconds",
    async ({ duration }) => {
      vi.mocked(Date.now).mockRestore();
      vi.useFakeTimers({ now: NOW - MINUTE, toFake: ["setTimeout", "clearTimeout", "Date"] });
      readTime = duration;
      const acquire = repository.acquireEvaluationLease;
      let slowRuns = 0;
      vi.spyOn(repository, "acquireEvaluationLease").mockImplementation((cursorId, ...rest) =>
        acquire(cursorId, ...rest).pipe(
          Effect.tap((lease) =>
            Effect.sync(() => {
              if (cursorId === "evaluate-slow-alerts" && lease !== null) slowRuns += 1;
            }),
          ),
        ),
      );
      const cycles: Promise<void>[] = [];

      for (let minute = 0; minute < 120; minute += 1) {
        // The fast cron fires first on the quarter hour the two share.
        cycles.push(fastTick());
        if (minute % 15 === 0) cycles.push(slowTick());
        await vi.advanceTimersByTimeAsync(MINUTE);
      }
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      await Promise.all(cycles);

      expect(slowRuns).toBe(8);
    },
    30_000,
  );

  it("holds fast runs back only while a slow run is waiting", async () => {
    const take = (waitingUntil?: number) =>
      Effect.runPromise(
        repository.acquireEvaluationLease(CURSOR, now, EVALUATION_LEASE_MS, waitingUntil),
      );
    const holder = (await take())!;
    expect(await take(now + MINUTE)).toBeNull();
    await Effect.runPromise(holder.release());

    // The lease is free, but promised to the waiting run.
    expect(await take()).toBeNull();
    const slow = (await take(now + MINUTE))!;
    await Effect.runPromise(slow.release());
    expect(await take()).not.toBeNull();
  });

  it.each([
    { claim: "lapses with a run that stops waiting", waitingUntil: () => now + MINUTE },
    { claim: "is withdrawn by a last attempt", waitingUntil: () => 0 },
  ])("a waiting claim $claim", async ({ waitingUntil }) => {
    const take = (claim?: number) =>
      Effect.runPromise(repository.acquireEvaluationLease(CURSOR, now, EVALUATION_LEASE_MS, claim));
    const holder = (await take())!;
    expect(await take(now + MINUTE)).toBeNull();
    expect(await take(waitingUntil())).toBeNull();
    await Effect.runPromise(holder.release());

    if (waitingUntil() > 0) now += MINUTE;
    expect(await take()).not.toBeNull();
  });

  it("runs a waiting tick as soon as the lease is released", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = (await abandonedRun(now))!;

    const cycle = slowTick();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(evaluations).toBe(0);
    await Effect.runPromise(held.release());
    await vi.advanceTimersByTimeAsync(1_000);
    await cycle;

    expect(sent).toHaveLength(1);
    expect(await isFree()).toBe(true);
  });

  /** Ticks the slow cadence while another run holds the lease for `heldFor` ms. */
  async function delayedSlowTick(tickAt: number, heldFor: number) {
    vi.mocked(Date.now).mockRestore();
    vi.useFakeTimers({ now: tickAt, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const holder = (await abandonedRun(tickAt))!;
    const cycle = slowTick();
    await vi.advanceTimersByTimeAsync(heldFor);
    await Effect.runPromise(holder.release());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await cycle;
  }

  const rideDuring = (start: string, end: string) =>
    Effect.runPromise(
      repository.upsertSubscription({
        ...rider,
        commuteSchedules: [{ ...rider.commuteSchedules[0]!, start, end }],
        policyRevision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
  const deliveryStatus = async () =>
    (await Effect.runPromise(repository.getDelivery("leased", "suspension", "rider")))?.status;

  describe.each([40_000, 80_000])("a slow tick that waits %i ms for the lease", (heldFor) => {
    it("pushes to a rider whose window ended during the wait", async () => {
      await rideDuring("00:00", "12:15");

      await delayedSlowTick(QUARTER_HOUR, heldFor);

      expect(Date.now()).toBeGreaterThan(QUARTER_HOUR + MINUTE);
      expect(sent).toHaveLength(1);
      expect(await deliveryStatus()).toBe("active_sent");
    });

    it("sends the all-clear to a rider whose window ended during the wait", async () => {
      await rideDuring("00:00", "12:15");
      await fastTick();
      alerts = [];

      await delayedSlowTick(QUARTER_HOUR, heldFor);

      expect(sent).toHaveLength(2);
      expect(await deliveryStatus()).toBe("cleared_sent");
    });

    it("sends the all-clear to a rider whose window opened during the wait", async () => {
      await fastTick();
      await rideDuring("12:16", "13:00");
      alerts = [];

      await delayedSlowTick(QUARTER_HOUR, heldFor);

      expect(sent).toHaveLength(2);
      expect(await deliveryStatus()).toBe("cleared_sent");
    });

    it("leaves closed a window that ended before the tick", async () => {
      await rideDuring("00:00", "12:14");

      await delayedSlowTick(QUARTER_HOUR, heldFor);

      expect(sent).toHaveLength(0);
    });
  });

  const storageFailure = Effect.fail(
    new SubscriptionStorageError({ message: "storage unavailable" }),
  );
  /** Fails the numbered lease attempts, counted from one. */
  function failAttempts(isFailing: (attempt: number) => boolean) {
    const acquire = repository.acquireEvaluationLease;
    let attempt = 0;
    return vi
      .spyOn(repository, "acquireEvaluationLease")
      .mockImplementation((...claim) =>
        isFailing(++attempt) ? storageFailure : acquire(...claim),
      );
  }

  it.each([
    { failing: "the first attempt", isFailing: (attempt: number) => attempt === 1 },
    { failing: "a retry", isFailing: (attempt: number) => attempt === 2 },
  ])("has a slow run try again when $failing cannot reach storage", async ({ isFailing }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = (await abandonedRun(now))!;
    failAttempts(isFailing);

    const cycle = slowTick();
    await vi.advanceTimersByTimeAsync(10_000);
    await Effect.runPromise(held.release());
    await vi.advanceTimersByTimeAsync(5_000);
    await cycle;

    expect(sent).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "ProductionScheduler: evaluation lease attempt failed, retrying",
      expect.objectContaining({ cron: SLOW_ALERT_EVALUATION_CRON }),
    );
  });

  it.each([
    { cadence: "slow", tick: () => slowTick(), attempts: 9 },
    { cadence: "fast", tick: () => fastTick(), attempts: 1 },
  ])(
    "fails a $cadence run after $attempts attempts that cannot reach storage",
    async ({ tick, attempts }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const acquire = failAttempts(() => true);

      const failed = expect(tick()).rejects.toThrow("storage unavailable");
      await vi.advanceTimersByTimeAsync(315_000);
      await failed;

      expect(acquire).toHaveBeenCalledTimes(attempts);
      expect(evaluations).toBe(0);
    },
  );

  it("keeps a waiting slow run's claim for ten seconds past its next attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = (await abandonedRun(now))!;
    const cycle = slowTick();
    // The first attempt is refused, and the next is due in five seconds.
    await vi.advanceTimersByTimeAsync(0);
    await Effect.runPromise(held.release());

    expect(await abandonedRun(now + 14_999)).toBeNull();
    const fast = await abandonedRun(now + 15_000);
    expect(fast).not.toBeNull();

    await Effect.runPromise(fast!.release());
    await vi.advanceTimersByTimeAsync(5_000);
    await cycle;
  });

  it("reads and writes nothing for an agency reached after the deadline", async () => {
    const evaluate = vi.mocked(agencyTaskRunner.evaluateSnapshot).getMockImplementation()!;
    const read = vi.spyOn(repository, "getDeliveriesForSubscriptions");
    vi.mocked(agencyTaskRunner.evaluateSnapshot).mockImplementation(
      (provider, snapshot, options) => {
        now += EVALUATION_RUN_DEADLINE_MS;
        return evaluate(provider, snapshot, { ...options, repository });
      },
    );

    await fastTick();

    expect(read).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("starts no send after the run's deadline and owes it to a later run", async () => {
    duringSend = async () => {
      now += EVALUATION_RUN_DEADLINE_MS;
    };
    await Effect.runPromise(
      repository.upsertSubscription({
        ...rider,
        id: "second",
        endpoint: "https://push.example.test/second",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    await fastTick();

    expect(sent).toHaveLength(1);
    const owed = await Effect.runPromise(
      repository.getDeliveriesForSubscriptions("leased", ["rider", "second"]),
    );
    expect(owed.map((row) => row.status).sort()).toEqual(["active_sent", "push_owed"]);

    duringSend = async () => {};
    now += MINUTE;
    await fastTick();
    expect(sent).toHaveLength(2);
  });
});

describe("evaluation lease writes", () => {
  it("writes the lease row to take it, adds the cursor row to release and nothing while held", async () => {
    const db = await createMemoryD1();
    const changes: number[] = [];
    const prepare = db.prepare;
    db.prepare = (query) => {
      const statement = prepare(query);
      if (!query.includes("UPDATE worker_recipient_cursors")) return statement;
      const bind = statement.bind;
      statement.bind = (...values) => {
        const bound = bind(...values);
        const count = async () => {
          const row = await prepare("SELECT total_changes() AS n").first<{ n: number }>();
          return row!.n;
        };
        return {
          ...bound,
          first: async <T>() => {
            const before = await count();
            const result = await bound.first<T>();
            changes.push((await count()) - before);
            return result;
          },
          run: async () => {
            const before = await count();
            const result = await bound.run();
            changes.push((await count()) - before);
            return result;
          },
        };
      };
      return statement;
    };
    const repo = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    const take = () =>
      Effect.runPromise(repo.acquireEvaluationLease(CURSOR, NOW, EVALUATION_LEASE_MS));

    const lease = (await take())!;
    expect(await take()).toBeNull();
    await Effect.runPromise(lease.release(3));
    await Effect.runPromise((await take())!.release());

    expect(changes).toEqual([1, 0, 2, 1, 1]);
  });
});

describe("a notification database from before the lease", () => {
  it("gains the lease and keeps its recipient cursor", async () => {
    const db = await createMemoryD1();
    await db.exec(
      "CREATE TABLE worker_recipient_cursors (cursor_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0)",
    );
    await db.exec(
      "INSERT INTO worker_recipient_cursors (cursor_id, cursor) VALUES ('evaluate-alerts', 7)",
    );
    const repo = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });

    const lease = await Effect.runPromise(
      repo.acquireEvaluationLease(CURSOR, NOW, EVALUATION_LEASE_MS),
    );

    expect(lease?.recipientCursor).toBe(7);
  });
});

describe("a notification database bootstrapped before slow runs claimed priority", () => {
  it("gains the claim column", async () => {
    const db = await createMemoryD1();
    await db.exec(
      "CREATE TABLE subscription_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL DEFAULT 0, pruned_at INTEGER NOT NULL DEFAULT 0)",
    );
    await db.exec("INSERT INTO subscription_meta (id, schema_version, pruned_at) VALUES (1, 4, 0)");
    await db.exec(
      "CREATE TABLE worker_recipient_cursors (cursor_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0, owner_token TEXT NOT NULL DEFAULT '')",
    );
    await db.exec(
      "INSERT INTO worker_recipient_cursors (cursor_id, cursor) VALUES ('evaluate-alerts', 7), ('evaluation-lease', 0)",
    );
    const repo = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });

    const lease = await Effect.runPromise(
      repo.acquireEvaluationLease(CURSOR, NOW, EVALUATION_LEASE_MS),
    );

    expect(lease?.recipientCursor).toBe(7);
  });
});

describe.each(["memory", "SQL"] as const)("lease ownership (%s)", (store) => {
  async function repository() {
    const db = await createMemoryD1();
    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* SubscriptionRepository;
      }).pipe(
        Effect.provide(
          store === "SQL"
            ? createD1SubscriptionRepository(db, { fallbackTimezone: "UTC" })
            : createMemorySubscriptionRepository(),
        ),
      ),
    );
  }

  it("cannot release a lease another run has since taken", async () => {
    const repo = await repository();
    const take = (at: number) =>
      Effect.runPromise(repo.acquireEvaluationLease(CURSOR, at, EVALUATION_LEASE_MS));
    const first = (await take(NOW))!;
    await take(NOW + EVALUATION_LEASE_MS);

    await Effect.runPromise(first.release());

    expect(await take(NOW + EVALUATION_LEASE_MS + 1)).toBeNull();
  });

  it("reads each cadence's cursor and moves it once when a lease is taken over", async () => {
    const repo = await repository();
    const take = async (cursorId: string, at: number) =>
      (await Effect.runPromise(repo.acquireEvaluationLease(cursorId, at, EVALUATION_LEASE_MS)))!;
    const cursor = (cursorId: string) =>
      Effect.runPromise(repo.getRecipientRotationCursor(cursorId));
    const first = await take(CURSOR, NOW);
    const second = await take(CURSOR, NOW + EVALUATION_LEASE_MS);

    // The run that lost the lease still reports its recipients, as does its successor.
    await Effect.runPromise(first.release(2));
    await Effect.runPromise(second.release(3));

    expect(await cursor(CURSOR)).toBe(2);
    expect(await cursor("evaluate-slow-alerts")).toBe(0);
    const third = await take(CURSOR, NOW);
    expect(third.recipientCursor).toBe(2);
    // A run that reached nobody still moves on by one.
    await Effect.runPromise(third.release(0));
    expect(await cursor(CURSOR)).toBe(3);
  });
});
