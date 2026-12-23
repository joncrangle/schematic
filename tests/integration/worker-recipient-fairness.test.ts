import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { expect, it, vi } from "vitest";
import { Effect } from "effect";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const run = <T>(effect: Effect.Effect<T, unknown>) => Effect.runPromise(effect);

it("visits every recipient while every push is rejected, then again once their agencies change", async () => {
  const ids = ["alpha", "beta", "gamma"];
  const attempted = new Map<string, Set<string>>();
  const follow = (agencyIds: readonly string[], count: number) =>
    Array.from({ length: count }, (_, index) =>
      makeRider(`rider-${index}`, {
        favouriteLines: agencyIds.map((agencyId) => ({ agencyId, lineId: "1" })),
      }),
    );
  const { db, repository, evaluator } = await openScheduler({
    agencies: ids,
    read: () => ({ alerts: [makeSuspension("ongoing")] }),
    send: async (rider, payload, options) => {
      const agencyId = payload.data!.agencyId!;
      attempted.set(agencyId, (attempted.get(agencyId) ?? new Set()).add(rider.id));
      // One attempt takes every request the invocation has left.
      await Promise.all(Array.from({ length: 49 }, () => options!.fetch!(rider.endpoint)));
      return { success: false, expired: false, statusCode: 503 };
    },
    riders: follow(ids, 3),
  });
  // Rejections are saved where no later run reads them, so only the budget holds a rider up.
  const rejections = await run(
    SubscriptionRepository.pipe(Effect.provide(createMemorySubscriptionRepository())),
  );
  vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation((_, snapshot, options) =>
    run(evaluator.evaluateAndDispatch(snapshot, undefined, { ...options, repository: rejections })),
  );
  const cursor = () => run(repository.getRecipientRotationCursor("evaluate-alerts"));
  const base = Date.parse("2026-10-14T12:01:00Z");
  let tick = 0;
  vi.spyOn(Date, "now").mockImplementation(() => base + tick * 60_000);

  for (; tick < 9; tick += 1) {
    await runEvaluationCycle();
    expect(await cursor()).toBe(tick + 1);
  }

  expect(ids.map((id) => attempted.get(id)?.size)).toEqual([3, 3, 3]);

  attempted.clear();
  await db.exec("DELETE FROM push_subscriptions");
  for (const rider of follow(ids.slice(1), 4)) await run(repository.upsertSubscription(rider));
  for (; tick < 9 + 12; tick += 1) await runEvaluationCycle();

  expect(await cursor()).toBe(21);
  expect(ids.map((id) => attempted.get(id)?.size)).toEqual([undefined, 4, 4]);
});

it("serves all 45 recipients across D1 budget-limited Workers ticks", async () => {
  const attempted = new Map<string, Set<string>>();
  const { db, repository, evaluator } = await openScheduler({
    agencies: ["fairness-target"],
    read: () => ({ alerts: [makeSuspension("one"), makeSuspension("two")] }),
    send: (rider, payload) =>
      void attempted.set(
        rider.id,
        (attempted.get(rider.id) ?? new Set()).add(payload.data!.alertId!),
      ),
    riders: Array.from({ length: 45 }, (_, index) =>
      makeRider(`rider-${index}`, {
        favouriteLines: [{ agencyId: "fairness-target", lineId: "1" }],
      }),
    ),
  });
  let processed = 0;
  vi.spyOn(agencyTaskRunner, "evaluateSnapshot").mockImplementation((_, snapshot, options) =>
    run(
      evaluator.evaluateAndDispatch(snapshot, Date.now(), {
        ...options,
        onRecipientProcessed: (agencyId, riderId) => {
          processed += 1;
          options?.onRecipientProcessed?.(agencyId, riderId);
        },
      }),
    ),
  );
  const base = Date.parse("2026-10-14T12:00:00Z");
  let tick = 0;
  vi.spyOn(Date, "now").mockImplementation(() => base + tick * 60_000);
  const cursor = () => run(repository.getRecipientRotationCursor("evaluate-alerts"));
  const served: number[] = [];

  // Each tick moves the rotation past exactly the riders it finished.
  for (; tick < 10; tick += 1) {
    const before = await cursor();
    processed = 0;
    await runEvaluationCycle({
      presenceTypes: FAST_ALERT_SOURCE_TYPES,
      onAggregate: "swallow+debug",
    });
    expect(await cursor()).toBe(before + Math.max(1, processed));
    served.push(attempted.size);
  }

  expect(served[0]).toBeLessThan(45);
  expect(served.at(-1)).toBe(45);
  for (const alerts of attempted.values()) expect(alerts).toEqual(new Set(["one", "two"]));
  const rows = await db
    .prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE status = 'active_sent'")
    .first<{ n: number }>();
  expect(rows?.n).toBe(90);
});
