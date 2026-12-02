import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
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
import { makeTestProvider } from "../helpers/agency-fixtures";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-03-03T12:00:00Z");

const alert = (id: string, effect: number, routeId: string, headerText?: string) =>
  encodeAlertEntity({ id, effect, selectors: [{ routeId }], headerText });
const standing = alert("standing", 7, "9");

/** What one rider on route 41 receives as each successive read of the feed is evaluated. */
function deliver(
  reads: readonly Uint8Array[][],
  options: Partial<Parameters<typeof fetchAgencyAlerts>[0]> = {},
) {
  let pushed: (string | undefined)[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (_subscription, payload) => {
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
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "41" }],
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
      for (const entities of reads) {
        const snapshot = yield* fetchAgencyAlerts({
          agencyId: "sample",
          sources: [
            { type: "gtfs-rt", url: "https://transit.example.test/alerts", emptyIsStale: true },
          ],
          fetch: async () => new Response(new Uint8Array(encodeFeed(NOW / 1000, entities))),
          now: () => NOW,
          timeZone: "UTC",
          ...options,
        });
        const summary = yield* evaluator.evaluateAndDispatch(snapshot, NOW);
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

it("sends no all-clear when a pushed notice is reworded under a minimum severity", async () => {
  const { manifest } = makeTestProvider({
    alertInterpretation: {
      minimumSeverity: "severe",
      rules: [
        { match: { textIncludes: ["not"] }, result: { kind: "suspension", severity: "severe" } },
      ],
    },
  });
  const closure = (headerText: string) => alert("closure", 6, "41", headerText);

  const ticks = await deliver(
    [
      [standing, closure("Trains are not running between Quarry and Orchard")],
      [standing, closure("Buses are running between Quarry and Orchard")],
      [standing],
    ],
    { manifest },
  );

  // The new wording pushes as an update; only removing the notice clears it.
  expect(ticks.map(({ pushed, cleared }) => ({ pushed, cleared }))).toEqual([
    { pushed: ["closure"], cleared: 0 },
    { pushed: ["closure"], cleared: 0 },
    { pushed: ["closure"], cleared: 1 },
  ]);
});
