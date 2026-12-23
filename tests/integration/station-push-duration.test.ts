import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { SchematicStationId } from "~/agencies/types";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const MINUTE = 60_000;
const SEND_TIMEOUT = 10_000;
const BASE = Date.parse("2026-10-14T12:00:00Z");
const schematic = makeStationSchematic(["Elm Street"], "1");

const suspension = makeSuspension("closure");
/** Closes the Elm Street card for riders who follow only the station, not the line. */
const lift = makeSuspension("lift", {
  title: "Elm Street elevator closed",
  copyStationScopes: [
    {
      station: { stationId: "elm-street" as SchematicStationId, stationName: "Elm Street" },
      routeIds: ["1"],
      equipmentTitle: true,
    },
  ],
});

const stationRider = (id: string) =>
  makeRider(id, { favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }] });

/**
 * Two Workers or self-hosted agencies under a fake clock. Twelve riders follow a station whose
 * push is never answered; one follows a line whose suspension is listed only while
 * \`isListed(elapsedMs)\` says so.
 */
async function arrange(
  hosting: "Workers" | "self-hosted",
  { feedMs, isListed }: { feedMs: number; isListed: (elapsedMs: number) => boolean },
) {
  vi.useFakeTimers({ now: BASE, toFake: ["Date", "setTimeout", "clearTimeout"] });
  const unanswered: number[] = [];
  const accepted: { push: string; at: number }[] = [];
  await openScheduler({
    agencies: ["alpha", "beta"],
    network: schematic,
    hosting,
    read: async (agencyId) => {
      await new Promise((resolve) => setTimeout(resolve, feedMs));
      if (agencyId === "alpha") return { alerts: [lift] };
      return { alerts: isListed(Date.now() - BASE) ? [suspension] : [] };
    },
    send: async (subscription, payload) => {
      if (!payload.tag!.endsWith("-title")) {
        accepted.push({
          push: `${subscription.id} ${payload.data!.alertId}`,
          at: Date.now() - BASE,
        });
        return;
      }
      unanswered.push((Date.now() - BASE) % MINUTE);
      await new Promise((resolve) => setTimeout(resolve, SEND_TIMEOUT));
      return { success: false, statusCode: 0, expired: false };
    },
    riders: [
      ...Array.from({ length: 12 }, (_, index) => stationRider(`station-${index}`)),
      makeRider("zz-line", { favouriteLines: [{ agencyId: "beta", lineId: "1" }] }),
    ],
  });
  return { accepted, unanswered };
}

describe.each(["Workers", "self-hosted"] as const)("unanswered station pushes (%s)", (hosting) => {
  it("end their run before the next tick, which sends a suspension listed only then", async () => {
    const { accepted, unanswered } = await arrange(hosting, {
      feedMs: 0,
      // The suspension is listed for the second tick alone.
      isListed: (elapsed) => elapsed >= MINUTE && elapsed < 2 * MINUTE,
    });
    const cycles: Promise<number>[] = [];
    for (let tick = 0; tick < 3; tick += 1) {
      const startedAt = Date.now();
      cycles.push(
        runEvaluationCycle({
          presenceTypes: FAST_ALERT_SOURCE_TYPES,
          onAggregate: "swallow+debug",
        }).then(() => Date.now() - startedAt),
      );
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const durations = await Promise.all(cycles);

    expect(accepted.map(({ push }) => push)).toContain("zz-line closure");
    expect(unanswered.length).toBeGreaterThan(3);
    expect(Math.max(...unanswered)).toBeLessThan(45_000);
    expect(Math.max(...durations)).toBeLessThan(MINUTE);
  });
});

describe("a station push at the run's cutoff", () => {
  it.each([
    { passes: "before its claim", cutoff: -1, claims: 0 },
    { passes: "while it is being claimed", cutoff: 1_000, claims: 1 },
  ])("is not sent when the cutoff passes $passes", async ({ cutoff, claims }) => {
    let now = BASE;
    const memory = await Effect.runPromise(
      SubscriptionRepository.pipe(
        Effect.provide(createMemorySubscriptionRepository({ now: () => now })),
      ),
    );
    const claimed = vi.fn(memory.claimDelivery);
    const send = vi.fn();
    const { evaluator } = await openScheduler({
      agencies: ["alpha"],
      read: () => ({}),
      send,
      riders: [stationRider("station")],
      repository: {
        ...memory,
        // A slow claim: the cutoff is a second away when it starts.
        claimDelivery: (claim) =>
          claimed(claim).pipe(Effect.tap(() => Effect.sync(() => (now += 2_000)))),
      },
    });
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await Effect.runPromise(
      evaluator.evaluateAndDispatch(
        { agencyId: "alpha", generatedAt: now, freshness: "live", alerts: [lift] },
        now,
        { stationNetwork: schematic, titleWorkCutoff: now + cutoff },
      ),
    );

    expect(send).not.toHaveBeenCalled();
    expect(claimed).toHaveBeenCalledTimes(claims);
  });
});
