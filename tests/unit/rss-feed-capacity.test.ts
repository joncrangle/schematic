import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { AlertSourceSchema, type AlertSource } from "~/agencies/types";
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
import { encodeFeed } from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-03-03T12:00:00Z");
const BOARD = {
  type: "rss" as const,
  url: "https://transit.example.test/alerts.xml",
  expiryPolicy: "feed-presence" as const,
  routeCategoryPrefix: "route-",
  feedCapacity: 3,
};
const severeFloor = makeTestProvider({
  alertInterpretation: { minimumSeverity: "severe" },
}).manifest;

const rss = (items: readonly (readonly [id: string, route: string])[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Alerts</title>${items
    .map(
      ([id, route]) =>
        `<item><guid>${id}</guid><title>No service: ${id}</title><category>route-${route}</category></item>`,
    )
    .join("")}</channel></rss>`;

const read = (
  board: string,
  at = NOW,
  sources: readonly AlertSource[] = [BOARD],
): ReturnType<typeof fetchAgencyAlerts> =>
  fetchAgencyAlerts({
    agencyId: "sample",
    sources,
    manifest: severeFloor,
    fetch: async (input) =>
      new Response(String(input) === BOARD.url ? board : new Uint8Array(encodeFeed(at / 1000, []))),
    now: () => at,
    timeZone: "UTC",
  });

/** What one rider on route 41 receives as each successive board is evaluated. */
function deliver(boards: readonly string[]) {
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
      const ticks: { pushed: number; cleared: number; freshness: string }[] = [];
      for (const board of boards) {
        const snapshot = yield* read(board);
        const summary = yield* evaluator.evaluateAndDispatch(snapshot, NOW);
        ticks.push({
          pushed: pushed.length - summary.clearedPushesSent,
          cleared: summary.clearedPushesSent,
          freshness: snapshot.freshness,
        });
        pushed = [];
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

describe("an RSS feed with a declared capacity", () => {
  const closure = ["closure", "41"] as const;
  const elsewhere = [
    ["depot", "9"],
    ["pier", "9"],
  ] as const;
  const full = [...elsewhere, ["ferry", "9"]] as const;
  const newer = ["detour", "41"] as const;

  it("holds a recovery while the feed is full, and sends it once there is room", async () => {
    expect(await deliver([rss([closure]), rss(full), rss([elsewhere[0]])])).toEqual([
      { pushed: 1, cleared: 0, freshness: "live" },
      { pushed: 0, cleared: 0, freshness: "stale" },
      { pushed: 0, cleared: 1, freshness: "live" },
    ]);
  });

  it("recovers as usual when the feed has room to spare", async () => {
    expect(await deliver([rss([closure]), rss(elsewhere)])).toEqual([
      { pushed: 1, cleared: 0, freshness: "live" },
      { pushed: 0, cleared: 1, freshness: "live" },
    ]);
  });

  it("still pushes a severe notice from a full feed", async () => {
    expect(await deliver([rss([newer, ...elsewhere])])).toEqual([
      { pushed: 1, cleared: 0, freshness: "stale" },
    ]);
  });

  it("reads a full feed as partial without holding its notices back from push", async () => {
    const snapshot = await Effect.runPromise(read(rss([closure, ...elsewhere])));

    expect(snapshot).toMatchObject({ partialRead: true, partialCoverage: true });
    expect(snapshot.alerts.filter((alert) => alert.partialSourceOnly)).toEqual([]);
  });

  it("is no authority over an empty standing feed while full", async () => {
    const snapshot = await Effect.runPromise(
      read(rss([closure, ...elsewhere]), NOW, [
        { ...BOARD, authoritative: true },
        { type: "gtfs-rt", url: "https://transit.example.test/alerts.pb", emptyIsStale: true },
      ]),
    );

    expect(snapshot).toMatchObject({ partialRead: true, emptyBoard: true });
    expect(snapshot.partialCoverage).toBeUndefined();
  });

  it.each([
    { declared: "a capacity of zero", source: { ...BOARD, feedCapacity: 0 } },
    { declared: "a fractional capacity", source: { ...BOARD, feedCapacity: 2.5 } },
    { declared: "partial coverage as well", source: { ...BOARD, coverage: "partial" } },
    {
      declared: "a capacity on a GTFS-RT source",
      source: { type: "gtfs-rt", url: BOARD.url, feedCapacity: 3 },
    },
  ])("rejects $declared", ({ source }) => {
    expect(() => Schema.decodeUnknownSync(AlertSourceSchema)(source)).toThrow();
  });

  it("keeps the capacity through decoding", () => {
    expect(Schema.decodeUnknownSync(AlertSourceSchema)(BOARD)).toEqual(BOARD);
  });
});
