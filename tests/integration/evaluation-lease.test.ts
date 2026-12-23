import { makeRider, makeSuspension, openScheduler, warnings } from "../helpers/scheduler-harness";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import { EVALUATION_LEASE_MS, EVALUATION_RUN_DEADLINE_MS } from "~/domain/notifications/cron";
import {
  createMemorySubscriptionRepository,
  makeD1SubscriptionRepositoryService,
  SubscriptionRepository,
  SubscriptionStorageError,
  type SubscriptionRepositoryService,
} from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  ALERT_EVALUATION_CRON,
  runEvaluationCycle,
  SLOW_ALERT_EVALUATION_CRON,
} from "~/services/notifications/ProductionScheduler";
import { createMemoryD1 } from "../helpers/memoryD1";

// One minute past a quarter hour, so only the slow cadence is due elsewhere.
const NOW = Date.parse("2026-10-14T12:01:00Z");
const MINUTE = 60_000;
const CURSOR = "evaluate-alerts";
const QUARTER_HOUR = Date.parse("2026-10-14T12:15:00Z");

const rider = makeRider("rider", {
  favouriteLines: [{ agencyId: "leased", lineId: "1" }],
  createdAt: NOW,
  updatedAt: NOW,
});

const openStore = async (store: "memory" | "SQL"): Promise<SubscriptionRepositoryService> =>
  store === "SQL"
    ? makeD1SubscriptionRepositoryService(await createMemoryD1(), { fallbackTimezone: "UTC" })
    : Effect.runPromise(
        SubscriptionRepository.pipe(
          Effect.provide(createMemorySubscriptionRepository({ now: () => NOW })),
        ),
      );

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
    alerts = [makeSuspension("suspension")];
    sent = [];
    evaluations = 0;
    duringSend = async () => {};
    readTime = () => 0;
    repository = await openStore(store);
    const { evaluator } = await openScheduler({
      agencies: ["leased"],
      read: async (agencyId) => {
        if (agencyId !== "leased") return {};
        const delay = readTime();
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        return { alerts };
      },
      send: async (_subscription, payload) => {
        sent.push(payload.title);
        await duringSend();
      },
      // SQL retention pruning reads the real clock.
      riders: [{ ...rider, createdAt: Date.now(), updatedAt: Date.now() }],
      repository,
    });
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation(
      (_provider, snapshot, options) => {
        evaluations += 1;
        return Effect.runPromise(evaluator.evaluateAndDispatch(snapshot, Date.now(), options));
      },
    );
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

  async function waitOut(tick: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cycle = tick();
    await vi.advanceTimersByTimeAsync(120_000);
    await cycle;
    vi.useRealTimers();
  }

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

  it("a waiting claim lapses with a run that stops waiting", async () => {
    const waitingUntil = () => now + MINUTE;

    const take = (claim?: number) =>
      Effect.runPromise(repository.acquireEvaluationLease(CURSOR, now, EVALUATION_LEASE_MS, claim));
    const holder = (await take())!;
    expect(await take(now + MINUTE)).toBeNull();
    expect(await take(waitingUntil())).toBeNull();
    await Effect.runPromise(holder.release());

    if (waitingUntil() > 0) now += MINUTE;
    expect(await take()).not.toBeNull();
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

  it("leaves a skipped tick's work for the next one", async () => {
    const held = (await abandonedRun(now))!;

    now += MINUTE;
    await waitOut(fastTick);

    expect(evaluations).toBe(0);
    expect(sent).toHaveLength(0);
    expect(
      await Effect.runPromise(repository.getDeliveriesForSubscriptions("leased", ["rider"])),
    ).toEqual([]);
    expect(warnings).toEqual([
      "ProductionScheduler: evaluation skipped, another run holds the lease",
    ]);

    await Effect.runPromise(held.release());
    now += MINUTE;
    await fastTick();

    expect(sent).toHaveLength(1);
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

  it("takes over a lease that has expired", async () => {
    await abandonedRun(now);

    now += EVALUATION_LEASE_MS - 1;
    await waitOut(fastTick);
    expect(sent).toHaveLength(0);

    now += 1;
    await fastTick();
    expect(sent).toHaveLength(1);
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
    expect(warnings).toEqual(["ProductionScheduler: evaluation lease attempt failed, retrying"]);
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
});

describe.each(["memory", "SQL"] as const)("lease ownership (%s)", (store) => {
  it("cannot release a lease another run has since taken", async () => {
    const repo = await openStore(store);
    const take = (at: number) =>
      Effect.runPromise(repo.acquireEvaluationLease(CURSOR, at, EVALUATION_LEASE_MS));
    const first = (await take(NOW))!;
    await take(NOW + EVALUATION_LEASE_MS);

    await Effect.runPromise(first.release());

    expect(await take(NOW + EVALUATION_LEASE_MS + 1)).toBeNull();
  });
});
