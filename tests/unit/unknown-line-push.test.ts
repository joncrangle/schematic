import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

const NOW = Date.parse("2026-03-03T12:00:00Z");
const agencyId = "sample";

interface Notice {
  readonly id: string;
  readonly text: string;
  readonly routeId?: string;
}
const lost = (text: string): Notice => ({ id: "loss", text });
const UNKNOWN = lost("Aucun service sur la ligne 99.");
/** Seeded IDs that say nothing of the number riders know. */
const NAMES = new Map([
  ["r-a", "41"],
  ["r-b", "807"],
  ["99", "12"],
  ["r-c", "5"],
  ["r-d", "5"],
]);

const FOLLOWS = {
  route: { favouriteSurfaceRoutes: [{ agencyId, routeId: "r-a" }] },
  line: { favouriteLines: [{ agencyId, lineId: "A" }] },
  station: { favouriteStations: [{ agencyId, stationName: "Elm" }] },
  lostRoute: { favouriteSurfaceRoutes: [{ agencyId, routeId: "r-b" }] },
  otherAgency: { favouriteSurfaceRoutes: [{ agencyId: "elsewhere", routeId: "r-a" }] },
};

/** What one rider receives as each successive read of a bus-only agency is evaluated. */
function deliver(
  follows: keyof typeof FOLLOWS,
  reads: readonly (readonly Notice[])[],
  getRouteNames: () => Effect.Effect<ReadonlyMap<string, string>, unknown> = () =>
    Effect.succeed(NAMES),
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
        favouriteSurfaceRoutes: [],
        ...FOLLOWS[follows],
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
      const ticks: { pushed: (string | undefined)[]; cleared: number }[] = [];
      for (const [index, notices] of reads.entries()) {
        const at = NOW + index * 60_000;
        const body = JSON.stringify({
          header: { gtfs_realtime_version: "2.0", timestamp: at / 1000 },
          entity: notices.map(({ id, text, routeId }) => ({
            id,
            alert: {
              header_text: { translation: [{ language: "fr", text: "Avis" }] },
              description_text: { translation: [{ language: "fr", text }] },
              ...(routeId && { informed_entity: [{ route_id: routeId }] }),
            },
          })),
        });
        const snapshot = yield* fetchAgencyAlerts({
          agencyId,
          sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", format: "json" }],
          fetch: (async () => new Response(body)) as unknown as typeof fetch,
          now: () => at,
          timeZone: "UTC",
          manifest: { name: "Transport Orme", modes: ["bus"] },
          getRouteNames,
        });
        const { clearedPushesSent } = yield* evaluator.evaluateAndDispatch(snapshot, at);
        ticks.push({ pushed, cleared: clearedPushesSent });
        pushed = [];
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

const SENT_THEN_CLEARED = [
  { pushed: ["loss"], cleared: 0 },
  { pushed: [], cleared: 0 },
  { pushed: ["loss"], cleared: 1 },
];
const NOTHING = [
  { pushed: [], cleared: 0 },
  { pushed: [], cleared: 0 },
  { pushed: [], cleared: 0 },
];

describe("a French notice that one line has no service", () => {
  it("reaches the followers of a line known by its seeded name, and no others", async () => {
    const notice = lost("Aucun service sur la ligne 807.");
    const reads = [[notice], [notice], []];
    expect(await deliver("lostRoute", reads)).toEqual(SENT_THEN_CLEARED);
    expect(await deliver("route", reads)).toEqual(NOTHING);
  });

  it.each(["route", "line", "station"] as const)(
    "reaches a follower of any %s while its line is unknown, and clears when it ends",
    async (follows) => {
      expect(await deliver(follows, [[UNKNOWN], [UNKNOWN], []])).toEqual(SENT_THEN_CLEARED);
    },
  );

  it.each([
    ["an area", "Aucun service dans le secteur Nord."],
    ["a number two routes share", "Aucun service sur la ligne 5."],
    ["one known line and one unknown", "Aucun service sur les lignes 807 et 99."],
  ])("reaches every follower for %s", async (_, text) => {
    const notice = lost(text);
    expect(await deliver("route", [[notice], [notice], []])).toEqual(SENT_THEN_CLEARED);
  });

  it("reaches every follower when the names can't be read", async () => {
    const notice = lost("Aucun service sur la ligne 807.");
    const failed = () => Effect.fail(new Error("unavailable"));
    expect(await deliver("route", [[notice], [notice], []], failed)).toEqual(SENT_THEN_CLEARED);
  });

  it("reaches no follower of another agency", async () => {
    expect(await deliver("otherAgency", [[UNKNOWN], [UNKNOWN], []])).toEqual(NOTHING);
  });

  it("holds another notice's all-clear until both have ended", async () => {
    const closure = { id: "closure", text: "Aucun service.", routeId: "r-a" };
    const ticks = await deliver("route", [[closure], [closure, UNKNOWN], [UNKNOWN], []]);
    expect(ticks.map(({ cleared }) => cleared)).toEqual([0, 0, 0, 2]);
  });

  it("reads the names only for such a notice", async () => {
    let reads = 0;
    const counted = () =>
      Effect.sync(() => {
        reads += 1;
        return NAMES;
      });
    await deliver("route", [[lost("Aucun service.")], [lost("Ligne 5 : détour")], []], counted);
    expect(reads).toBe(0);
    await deliver("route", [[UNKNOWN]], counted);
    expect(reads).toBe(1);
  });
});
