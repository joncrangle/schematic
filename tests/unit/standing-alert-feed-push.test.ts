import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { RouteIdNormalization } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-03-03T12:00:00Z");

const alert = (id: string, effect: number, routeId: string, headline?: string) =>
  encodeAlertEntity({ id, effect, selectors: [{ routeId }], headline });
const standing = alert("standing", 7, "9");
const STANDING_URL = "https://transit.example.test/alerts";
const BESIDE_URL = "https://transit.example.test/calendar";

/** What one rider on a favourite route (41 by default) receives as each successive read is evaluated. */
function deliver(
  reads: readonly Uint8Array[][],
  options: Partial<Parameters<typeof fetchAgencyAlerts>[0]> & {
    routeId?: string;
    routeIdNormalization?: RouteIdNormalization;
    /** What a second, ordinary source lists on each read. */
    beside?: readonly Uint8Array[][];
    besideSource?: { coverage?: "partial"; authoritative?: true };
    /** Minutes after the first read at which each read is taken. */
    minutes?: readonly number[];
    refusedFirstRead?: boolean;
  } = {},
) {
  const {
    routeId = "41",
    routeIdNormalization,
    beside,
    besideSource,
    minutes,
    refusedFirstRead,
    ...fetchOptions
  } = options;
  let pushed: (string | undefined)[] = [];
  let index = 0;
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (_subscription, payload) => {
      if (refusedFirstRead && index === 0)
        return { success: false, statusCode: 503, expired: false };
      pushed.push(payload.data?.alertId);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    dependencies,
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
  );

  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription({
        id: "rider",
        endpoint: "https://push.example.test/rider",
        p256dh: "key",
        auth: "auth",
        favouriteLines: [],
        favouriteStations: [],
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId }],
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
        timezone: "UTC",
        createdAt: NOW,
        updatedAt: NOW,
      });
      const ticks: { pushed: (string | undefined)[]; cleared: number; freshness: string }[] = [];
      for (const [read, entities] of reads.entries()) {
        index = read;
        const at = NOW + (minutes?.[read] ?? 0) * 60_000;
        const snapshot = yield* fetchAgencyAlerts({
          agencyId: "sample",
          sources: [
            { type: "gtfs-rt", url: STANDING_URL, emptyIsStale: true },
            ...(beside ? [{ type: "gtfs-rt" as const, url: BESIDE_URL, ...besideSource }] : []),
          ],
          fetch: async (input) => {
            const listed = String(input) === BESIDE_URL ? (beside?.[read] ?? []) : entities;
            return new Response(new Uint8Array(encodeFeed(at / 1000, listed)));
          },
          now: () => at,
          timeZone: "UTC",
          ...fetchOptions,
        });
        const summary = yield* evaluator.evaluateAndDispatch(snapshot, at, {
          routeIdNormalization,
        });
        ticks.push({ pushed, cleared: summary.clearedPushesSent, freshness: snapshot.freshness });
        pushed = [];
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

it("pushes and recovers from a standing-alert feed, and never clears on an empty one", async () => {
  const closure = alert("closure", 1, "41");

  // Severe notice, then a header-only message, then the board without the notice.
  expect(await deliver([[standing, closure], [], [standing]])).toEqual([
    { pushed: ["closure"], cleared: 0, freshness: "live" },
    { pushed: [], cleared: 0, freshness: "stale" },
    { pushed: ["closure"], cleared: 1, freshness: "live" },
  ]);
});

describe("an empty standing-alert feed beside a source that is read in full", () => {
  const closure = alert("closure", 1, "41", "No service on Quarry Road");
  const other = alert("other", 1, "41", "Orchard platform closed");

  it("pushes the other source's notice, and clears nothing until the feed lists again", async () => {
    const ticks = await deliver([[], [], [standing]], { beside: [[closure], [], []] });

    expect(ticks).toEqual([
      { pushed: ["closure"], cleared: 0, freshness: "stale" },
      { pushed: [], cleared: 0, freshness: "stale" },
      { pushed: ["closure"], cleared: 1, freshness: "live" },
    ]);
  });

  it("keeps a push still owed after a day in which the feed that listed it stays empty", async () => {
    const eased = alert("closure", 3, "41", "Late departures from Quarry Road");

    const ticks = await deliver([[closure], [], [eased]], {
      beside: [[other], [other], [other]],
      minutes: [0, 25 * 60, 25 * 60 + 1],
      refusedFirstRead: true,
    });

    expect(ticks[2]?.pushed).toContain("closure");
  });

  const ended = encodeAlertEntity({
    id: "ended",
    effect: 1,
    selectors: [{ routeId: "41" }],
    headline: "Morning closure",
    startSec: NOW / 1000 - 7200,
    endSec: NOW / 1000 - 3600,
  });
  const received = (ticks: Awaited<ReturnType<typeof deliver>>) =>
    ticks.map(({ pushed, cleared }) => ({ closure: pushed.includes("closure"), cleared }));

  it.each([
    ["nothing", []],
    ["another notice", [other]],
    ["only an ended notice", [ended]],
  ])("pushes its notice again after a gap in which it lists %s", async (_, meanwhile) => {
    const ticks = await deliver([[], [], []], { beside: [[closure], meanwhile, [closure]] });

    expect(received(ticks)).toEqual([
      { closure: true, cleared: 0 },
      { closure: false, cleared: 0 },
      { closure: true, cleared: 0 },
    ]);
  });
});

describe("an empty standing-alert feed beside an authoritative source", () => {
  const closure = alert("closure", 1, "41", "No service on Quarry Road");
  const besideSource = { authoritative: true as const };

  it("sends no all-clear while the authority itself fails", async () => {
    let reads = 0;
    const ticks = await deliver([[], []], {
      beside: [[closure], []],
      besideSource,
      fetch: async (input) => {
        if (String(input) !== BESIDE_URL)
          return new Response(new Uint8Array(encodeFeed(NOW / 1000, [])));
        reads += 1;
        return reads === 1
          ? new Response(new Uint8Array(encodeFeed(NOW / 1000, [closure])))
          : new Response(null, { status: 500 });
      },
    });

    expect(ticks.map(({ pushed, cleared, freshness }) => ({ pushed, cleared, freshness }))).toEqual(
      [
        { pushed: ["closure"], cleared: 0, freshness: "live" },
        { pushed: [], cleared: 0, freshness: "stale" },
      ],
    );
  });
});
