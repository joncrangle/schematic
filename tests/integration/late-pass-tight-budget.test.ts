import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import type { AgencyAlert } from "~/agencies/types";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const { tightBudget } = vi.hoisted(() => ({ tightBudget: { limit: 50 } }));
// The scheduler asks for a 50-query invocation; the test shrinks it to what Workers can run out of.
vi.mock("~/infrastructure/http/InvocationIo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/infrastructure/http/InvocationIo")>();
  return {
    ...actual,
    createInvocationBudget: (limit = 50) =>
      actual.createInvocationBudget(limit === 50 ? tightBudget.limit : limit),
  };
});

const START = Date.parse("2026-10-14T12:00:00Z");
const MINUTE = 60_000;

const notice = (id: string, lineId: string) => makeSuspension(id, { affectedLineIds: [lineId] });

/** One follows a line of alpha's that no notice names, the other line L1. Both follow beta's L3. */
const riders = (["r8", "r9"] as const).map((id) =>
  makeRider(id, {
    locale: id === "r8" ? "fr-CA" : "en-CA",
    favouriteLines: [
      { agencyId: "alpha", lineId: id === "r8" ? "L2" : "L1" },
      { agencyId: "beta", lineId: "L3" },
    ],
    createdAt: START,
    updatedAt: START,
  }),
);

describe("an all-clear under a tight Workers query budget", () => {
  /**
   * Alpha lists one severe line notice for the first two minutes. Ticks run when it is current
   * and again an hour after it ended; each pushes what is sent and what the ledger left open.
   */
  async function replay(
    limit: number,
    /** What beta lists from the hour after N1 left, when alpha's all-clear is owed. */
    betaLater: readonly AgencyAlert[] = [],
    /** Whether alpha ever lists N1, so whether an all-clear is owed at all. */
    listsN1 = true,
  ) {
    tightBudget.limit = limit;
    const listed: Record<string, readonly AgencyAlert[]> = { alpha: [], beta: [] };
    const sent: string[] = [];
    const { db } = await openScheduler({
      agencies: Object.keys(listed),
      read: (agencyId) => ({ alerts: listed[agencyId]! }),
      send: (subscription, payload) =>
        void sent.push(
          `${subscription.id} ${payload.title.startsWith("🚨") ? "alert" : "all-clear"}`,
        ),
      riders,
    });

    let at = START;
    vi.spyOn(Date, "now").mockImplementation(() => at);
    const tick = async (minutes: number, alpha: readonly AgencyAlert[]) => {
      at = START + minutes * MINUTE;
      listed.alpha = alpha;
      listed.beta = minutes >= 64 ? betaLater : [];
      // A read that runs out of queries fails the invocation, as it does on Workers.
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      }).catch(() => undefined);
    };
    const n1 = notice("N1", "L1");
    const alphaFirst = listsN1 ? [n1] : [];
    // The first tick of an isolate spends the invocation on housekeeping, as it does in production.
    await tick(0, alphaFirst);
    await tick(1, alphaFirst);
    const afterAlert = sent.splice(0);
    // An hour after N1 left, with nothing listed anywhere, then a few more ticks to retry.
    for (const minutes of [64, 79, 94, 109]) await tick(minutes, []);
    const afterEnd = sent.splice(0);
    const open = await db
      .prepare("SELECT subscription_id AS r FROM alert_deliveries WHERE status = 'active_sent'")
      .all<{ r: string }>();
    return { afterAlert, afterEnd, open: open.results.map((row) => row.r) };
  }

  it("sends the all-clear when another agency lists nothing, as it did before late passes ran last", async () => {
    const { afterAlert, afterEnd, open } = await replay(12);

    expect(afterAlert).toEqual(["r9 alert"]);
    expect(afterEnd).toEqual(["r9 all-clear"]);
    expect(open).toEqual([]);
  });

  it("owes and sends the same pair at a budget of 11", async () => {
    const { afterAlert, afterEnd, open } = await replay(11);

    // An alert that went out is cleared, whatever the budget; one that did not has no all-clear to owe.
    expect(afterEnd).toEqual(afterAlert.map(() => "r9 all-clear"));
    expect(open).toEqual([]);
  });

  it.each([14, 20, 24])(
    "never costs another agency's current alert a send at a budget of %i",
    async (limit) => {
      const beta = [notice("B1", "L3")];
      const withOwed = await replay(limit, beta);
      const without = await replay(limit, beta, false);
      const alerts = (sent: readonly string[]) => sent.filter((push) => push.endsWith(" alert"));

      // The all-clear is held a query's worth of capacity, which a current alert may borrow: beta's
      // current alert goes to as many riders as when no all-clear is owed.
      expect(alerts(withOwed.afterEnd).length).toBeGreaterThanOrEqual(
        alerts(without.afterEnd).length,
      );
    },
  );
});
