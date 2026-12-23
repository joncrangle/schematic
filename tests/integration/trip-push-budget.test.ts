import { ACCEPTED, makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const BASE = Date.parse("2026-10-14T12:00:00Z");

const alert = (id: string, scope: "trip" | "line") => makeSuspension(id, { scope });
const rider = (id: string, overrides: Parameters<typeof makeRider>[1] = {}) =>
  makeRider(id, { favouriteLines: [{ agencyId: "fictional", lineId: "1" }], ...overrides });

describe("trip-only pushes within a Workers query budget", () => {
  /** Runs scheduled ticks and returns every push each one sent, answered or not. */
  async function run(
    ticks: number,
    reads: (tick: number) => readonly AgencyAlert[],
    isUnanswered: (tick: number) => boolean,
  ) {
    let tick = 0;
    let sent: string[] = [];
    await openScheduler({
      agencies: ["fictional"],
      read: () => ({ alerts: reads(tick) }),
      send: (subscription, payload) => {
        sent.push(`${subscription.id} ${payload.data!.alertId}`);
        if (isUnanswered(tick)) throw new DOMException("The operation timed out.", "TimeoutError");
      },
      riders: [rider("rider")],
    });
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

  it.each([
    { outage: 15, listed: 10 },
    { outage: 31, listed: 20 },
  ])(
    "delivers a closure listed $listed minutes after $outage minutes without an answer",
    async ({ outage, listed }) => {
      const trips = alert("trips-1", "trip");
      const sends = await run(
        outage + listed,
        (tick) => (tick < outage ? [trips] : [trips, alert("closure", "line")]),
        (tick) => tick < outage,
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
    const alerts = scopes.map((scope, index) => alert(`notice-${index}`, scope));
    const repeats: number[] = [];

    for (let limit = 4; limit <= 40; limit += 1) {
      // A second rider's send can take whatever the first one leaves.
      const riders = ["first", "second"].map((id) => rider(id));
      const clears: string[] = [];
      const { evaluator, over } = await openScheduler({
        agencies: ["fictional"],
        read: () => ({}),
        send: (subscription, payload) => {
          if (!payload.title.startsWith("🚨")) clears.push(subscription.id);
          return ACCEPTED;
        },
        riders,
      });
      const read = (listed: readonly AgencyAlert[], index: number, queries?: number) =>
        Effect.runPromiseExit(
          evaluator.evaluateAndDispatch(
            { agencyId: "fictional", generatedAt: BASE, freshness: "live", alerts: listed },
            BASE + index * 60_000,
            {
              subscriptions: riders,
              repository: over(queries === undefined ? undefined : createInvocationBudget(queries)),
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

  /** Reads a closure beside 50 due riders, the most one run takes. Only the last follows it. */
  async function runPastFullPage(waiting: ReturnType<typeof rider>, heldSince: number) {
    let tick = 0;
    const sent: string[] = [];
    const due = Array.from({ length: 50 }, (_, index) =>
      rider(`rider-${String(index).padStart(2, "0")}`, {
        favouriteLines: [{ agencyId: "fictional", lineId: index === 49 ? "1" : "2" }],
      }),
    );
    const { repository } = await openScheduler({
      agencies: ["fictional"],
      read: () => ({ alerts: [alert("closure", "line")] }),
      send: (subscription, payload) => {
        sent.push(`${tick}: ${subscription.id} ${payload.data!.alertId}`);
      },
      riders: [waiting, ...due],
    });
    await Effect.runPromise(
      repository.recordDelivery({
        id: "held",
        subscriptionId: waiting.id,
        alertId: "held",
        agencyId: "fictional",
        lineId: "1",
        incidentKey: "v1-0-t",
        status: "active_sent",
        deliveredAt: heldSince,
        lapsedSince: heldSince === BASE ? undefined : heldSince,
      }),
    );
    vi.spyOn(Date, "now").mockImplementation(() => BASE + tick * 60_000);
    for (; tick < 4; tick += 1)
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      });
    const rows = await Effect.runPromise(
      repository.getDeliveriesForSubscriptions("fictional", [waiting.id]),
    );
    return { sent, held: rows.filter(({ status }) => status === "active_sent").length };
  }

  // Each waiting rider sorts ahead of every due one.
  it("closes an old trip row of a rider no commute window serves, past a full page", async () => {
    const waiting = rider("a-waiting", { window: { days: [] } });

    const { held } = await runPastFullPage(waiting, BASE - 9 * 24 * 60 * 60 * 1000);

    expect(held).toBe(0);
  });

  it("gives a rider held only by a trip row no place a due rider needs", async () => {
    const waiting = rider("a-waiting", { window: { start: "01:00", end: "02:00" } });

    const { sent } = await runPastFullPage(waiting, BASE);

    expect(sent).toEqual(["0: rider-49 closure"]);
  });
});
