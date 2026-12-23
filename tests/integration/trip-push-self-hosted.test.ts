import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  runEvaluationCycle,
  stopSelfHostedScheduler,
} from "~/services/notifications/ProductionScheduler";

const BASE = Date.parse("2026-10-14T12:00:00Z");

const notice = (id: string, scope: "trip" | "line", lineId = "1") =>
  makeSuspension(id, { scope, affectedLineIds: [lineId] });

/** A self-hosted scheduler whose trips-only sends can be left unanswered. */
async function selfHosted() {
  let alerts: readonly AgencyAlert[] = [];
  let now = BASE;
  const sent: string[] = [];
  const unanswered: (() => void)[] = [];
  let isHeld: (push: string) => boolean = () => false;
  let isDown = false;
  await openScheduler({
    agencies: ["fictional"],
    hosting: "self-hosted",
    read: () => ({ alerts }),
    send: async (_rider, payload) => {
      const prefix = payload.title.startsWith("🚨") ? "" : "clear ";
      const push = `${prefix}${payload.data!.alertId!}`;
      sent.push(push);
      if (isDown) throw new DOMException("The operation timed out.", "TimeoutError");
      if (payload.tag.endsWith("-t") && isHeld(push))
        await new Promise<void>((resolve) => unanswered.push(resolve));
    },
    riders: [
      makeRider("rider", {
        favouriteLines: ["1", "2", "3"].map((lineId) => ({ agencyId: "fictional", lineId })),
      }),
    ],
    repository: await Effect.runPromise(
      SubscriptionRepository.pipe(
        Effect.provide(createMemorySubscriptionRepository({ now: () => BASE })),
      ),
    ),
  });
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return {
    sent,
    unanswered,
    /** Starts a tick without waiting for it, as the interval timer does. */
    tick: (minutes: number, listed: readonly AgencyAlert[]) => {
      now = BASE + minutes * 60_000;
      alerts = listed;
      return runEvaluationCycle();
    },
    /** Leaves matching trips-only sends unanswered. */
    hold: (matches: (push: string) => boolean = () => true) => {
      isHeld = matches;
    },
    /** While down, no send of any kind is answered in time. */
    outage: (down: boolean) => {
      isDown = down;
    },
    answer: () => {
      isHeld = () => false;
      unanswered.splice(0).forEach((resolve) => resolve());
    },
    /** Lets everything already started finish. */
    settle: (ms = 100) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

describe("trips-only sends on a self-hosted scheduler", () => {
  it("never send a queued all-clear once its notice is listed again", async () => {
    const f = await selfHosted();
    const earlier = notice("earlier", "trip");
    // On another line, so the first notice's all-clear queues behind this one's push.
    const later = notice("later", "trip", "2");
    await f.tick(0, [earlier]);
    await vi.waitFor(() => expect(f.sent).toEqual(["earlier"]));
    f.hold();
    const second = f.tick(1, [later]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));

    const third = f.tick(2, [earlier, later]);
    await f.settle();
    f.answer();
    await Promise.all([second, third]);
    await f.settle();

    expect(f.sent.filter((push) => push.startsWith("clear"))).toEqual([]);
  });

  it("send nothing further once the scheduler stops", async () => {
    const f = await selfHosted();
    f.hold();
    // Stopping interrupts a check that is still running, which rejects its tick.
    const run = Promise.allSettled([
      f.tick(0, [notice("first", "trip"), notice("second", "trip", "2")]),
    ]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));

    await stopSelfHostedScheduler();
    f.answer();
    await run;
    await f.settle();

    expect(f.sent).toEqual(["first"]);
  });

  it("send a queued all-clear once the send ahead of it is answered", async () => {
    const f = await selfHosted();
    await f.tick(0, [notice("earlier", "trip")]);
    await vi.waitFor(() => expect(f.sent).toEqual(["earlier"]));
    f.hold();
    const second = f.tick(1, [notice("later", "trip", "2")]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));
    f.answer();
    await second;

    await vi.waitFor(() => expect(f.sent).toEqual(["earlier", "later", "clear earlier"]));
  });

  it.each([{ outage: 15, listed: 10 }])(
    "deliver a closure listed $listed minutes after $outage minutes without an answer",
    async ({ outage, listed }) => {
      const f = await selfHosted();
      const trips = notice("trips", "trip");
      f.outage(true);
      for (let minute = 0; minute < outage; minute += 1) {
        await f.tick(minute, [trips]);
        await f.settle(5);
      }
      // One trips-only attempt every other minute, however long it lasts.
      expect(f.sent).toHaveLength(Math.ceil(outage / 2));
      f.outage(false);
      f.sent.length = 0;

      const delivered: number[] = [];
      for (let minute = outage; minute < outage + listed; minute += 1) {
        await f.tick(minute, [trips, notice("closure", "line")]);
        await f.settle(5);
        if (f.sent.includes("closure")) delivered.push(minute);
      }

      expect(delivered[0]).toBe(outage);
      expect(f.sent.filter((push) => push === "closure")).toHaveLength(1);
    },
  );
});
