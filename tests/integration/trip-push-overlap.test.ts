import { makeRider, makeSuspension, openScheduler, warnings } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { isSlowTick } from "~/domain/notifications/cron";
import {
  ALERT_EVALUATION_CRON,
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
  SLOW_ALERT_EVALUATION_CRON,
  SLOW_ALERT_SOURCE_TYPES,
} from "~/services/notifications/ProductionScheduler";

const BASE = Date.parse("2026-10-14T12:00:00Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const alert = (id: string, scope: "trip" | "line", lineId: string) =>
  makeSuspension(id, { scope, affectedLineIds: [lineId] });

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
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const followers = (count: number, name: string, lineId: string) =>
    Array.from({ length: count }, (_, index) =>
      makeRider(`${name}-${String(index).padStart(2, "0")}`, {
        favouriteLines: [{ agencyId: "fictional", lineId }],
      }),
    );
  /** Accepted closure pushes and every trip-only attempt, by time since the first tick. */
  const delivered: { readonly push: string; readonly at: number }[] = [];
  const tripStarts: number[] = [];
  await openScheduler({
    agencies: ["fictional"],
    read: async () => {
      await sleep(options.feedMs);
      return {
        alerts: [
          alert("trips", "trip", "1"),
          ...options.closures(Date.now() - BASE).map((id) => alert(id, "line", "2")),
        ],
      };
    },
    send: async (subscription, payload) => {
      const { alertId } = payload.data!;
      if (alertId === "trips") tripStarts.push(Date.now() - BASE);
      if (subscription.id.startsWith("hanging")) {
        await sleep(10 * SECOND);
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (payload.title.startsWith("🚨"))
        delivered.push({ push: `${subscription.id} ${alertId}`, at: Date.now() - BASE });
    },
    riders: [
      ...followers(options.unanswered, "hanging", "1"),
      ...followers(options.healthy, "healthy", "2"),
    ],
  });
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

describe("Workers runs whose trips-only sends go unanswered", () => {
  it("leave the next tick, in the same isolate, to send a short closure on time", async () => {
    const f = await overlapping({
      unanswered: 6,
      healthy: 1,
      feedMs: SECOND,
      isolate: "same",
      closures: (elapsed) => (elapsed >= 55 * SECOND && elapsed < 115 * SECOND ? ["closure"] : []),
    });

    await f.ticks(3);

    expect(f.delivered).toEqual([{ push: "healthy-00 closure", at: 61 * SECOND }]);
  });

  it.each([{ unanswered: 14, feed: 1, isolate: "same" }] as const)(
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
});
