import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationConfig, AlertSource } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toServiceAlerts } from "~/domain/serviceAlerts";
import { toWireSnapshot } from "~/domain/snapshotWire";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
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

const NOW = Date.parse("2026-09-15T12:00:00Z");
const NO_SERVICE = 1;

/** Trips `a1`, `a2`… run on route A, `b1`… on route B and `c1`… on route C. */
const trips = (prefix: "a" | "b" | "c" | "unknown", count: number) =>
  Array.from({ length: count }, (_, index) => ({ tripId: `${prefix}${index + 1}` }));

type Selectors = Parameters<typeof encodeAlertEntity>[0]["selectors"];

type Notice = Parameters<typeof encodeAlertEntity>[0];

const url = "https://sample.test/alerts";

const readSource = (
  source: AlertSource,
  body: BodyInit,
  interpretation: AlertInterpretationConfig = {},
) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [source],
      manifest: { alertInterpretation: { lineIds: ["A", "B"], ...interpretation } },
      fetch: async () => new Response(body),
      getRoutesForTrips: (tripIds) =>
        Effect.succeed(
          new Map(
            tripIds.flatMap((tripId) =>
              tripId.startsWith("unknown")
                ? []
                : [[tripId, { routeId: tripId[0]!.toUpperCase(), directionId: 0 }] as const],
            ),
          ),
        ),
      now: () => NOW,
      timeZone: "UTC",
    }),
  );

const readNotices = (notices: readonly Notice[], interpretation?: AlertInterpretationConfig) =>
  readSource(
    { type: "gtfs-rt", url },
    new Uint8Array(encodeFeed(NOW / 1000, notices.map(encodeAlertEntity))),
    interpretation,
  );

const read = (
  selectors: Selectors,
  effect = NO_SERVICE,
  interpretation?: AlertInterpretationConfig,
) => readNotices([{ id: "notice", selectors, effect }], interpretation);

const rider = (routeId: string): PushSubscriptionRecord => ({
  id: routeId,
  endpoint: `https://push.example.test/${routeId}`,
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId }],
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
  createdAt: NOW,
  updatedAt: NOW,
});

/** Evaluates successive reads for the given riders. */
const replayFor = (
  riders: readonly PushSubscriptionRecord[],
  ...snapshots: Awaited<ReturnType<typeof read>>[]
) => {
  const sent: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (subscription) => {
      sent.push(subscription.id);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      for (const subscription of riders) yield* repository.upsertSubscription(subscription);
      const reads: { routes: string[]; active: number; allClear: number }[] = [];
      for (const [index, snapshot] of snapshots.entries()) {
        const result = yield* evaluator.evaluateAndDispatch(snapshot, NOW + index * 60_000);
        reads.push({
          routes: sent.splice(0).sort(),
          active: result.activePushesSent,
          allClear: result.clearedPushesSent,
        });
      }
      return reads;
    }).pipe(
      Effect.provide(
        Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
          Layer.provide(dependencies),
        ),
      ),
    ),
  );
};

/** Evaluates successive reads for one rider of each route. */
const replay = (...snapshots: Awaited<ReturnType<typeof read>>[]) =>
  replayFor([rider("A"), rider("B")], ...snapshots);

/** Which riders each read sent anything to. */
const pushedRoutes = async (...snapshots: Awaited<ReturnType<typeof read>>[]) =>
  (await replay(...snapshots)).map(({ routes }) => routes);

const capped = { scope: "trip", kind: "information", severity: "degraded" };

describe("notices that name only cancelled trips", () => {
  it("keeps many unresolved trips capped under 'Cancelled'", async () => {
    const snapshot = await readNotices([
      { id: "notice", headline: "Cancelled", selectors: trips("unknown", 40), effect: NO_SERVICE },
    ]);

    expect(snapshot.alerts).toMatchObject([capped]);
    expect(snapshot.alerts[0]!.affectedRouteIds).toBeUndefined();
    expect(await pushedRoutes(snapshot)).toEqual([[]]);
    expect(toServiceAlerts(snapshot.alerts)).toMatchObject([
      { scope: "trip", severity: "degraded", badges: [{ name: "Certain trips" }] },
    ]);
    expect(toWireSnapshot(snapshot).alerts[0]).not.toHaveProperty("severeCopies");
  });

  it("pushes once when a notice grows to three trips and then names more", async () => {
    const reads = await Promise.all([2, 3, 5].map((count) => read(trips("a", count))));

    expect(await pushedRoutes(...reads)).toEqual([[], ["A"], []]);
  });

  it.each([{ headline: undefined }])(
    "keeps many unresolved trips capped under '$headline'",
    async ({ headline }) => {
      const snapshot = await readNotices([
        { id: "notice", headline, selectors: trips("unknown", 40), effect: NO_SERVICE },
      ]);

      expect(snapshot.alerts).toMatchObject([capped]);
      expect(snapshot.alerts[0]!.affectedRouteIds).toBeUndefined();
      expect(await pushedRoutes(snapshot)).toEqual([[]]);
      expect(toServiceAlerts(snapshot.alerts)).toMatchObject([
        { scope: "trip", severity: "degraded", badges: [{ name: "Certain trips" }] },
      ]);
      expect(toWireSnapshot(snapshot).alerts[0]).not.toHaveProperty("severeCopies");
    },
  );
});

describe("a pushed trip notice that shrinks or leaves", () => {
  const morning = (count: number, id = "morning"): Notice => ({
    id,
    headline: "Morning trips cancelled",
    selectors: trips("a", count),
    effect: NO_SERVICE,
  });
  const others: Record<string, Notice> = {
    "a route suspension": {
      id: "closure",
      headline: "Route closed",
      selectors: [{ routeId: "A" }],
      effect: NO_SERVICE,
    },
    "a second trip notice": {
      id: "evening",
      headline: "Evening trips cancelled",
      selectors: trips("a", 6).slice(3),
      effect: NO_SERVICE,
    },
  };
  const ids = {
    "the same ID": () => "morning",
    "a new ID": (count: number) => `morning-${count}`,
  };
  const pushed = (active: number) => ({ active, allClear: 0 });
  const quiet = { active: 0, allClear: 0 };
  const cleared = { active: 0, allClear: 1 };

  /** Reads the notice at three trips, two, one and gone, beside any other notice. */
  const shrink = async (id: (count: number) => string, ...beside: Notice[]) =>
    replay(
      ...(await Promise.all(
        [3, 2, 1, 0].map((count) =>
          readNotices([...beside, ...(count ? [morning(count, id(count))] : [])]),
        ),
      )),
    );

  it("sends one all-clear when it leaves", async () => {
    const reads = await Promise.all([readNotices([morning(3)]), readNotices([])]);

    expect(await replay(...reads)).toMatchObject([pushed(1), cleared]);
  });

  // A replacement ID leaves nothing published under the pushed one, only degraded disruption.
  it("sends one all-clear when a new ID replaces it below three trips", async () => {
    expect(await shrink(ids["a new ID"])).toMatchObject([pushed(1), cleared, quiet, quiet]);
  });

  describe.each(Object.keys(others))("beside %s", (name) => {
    const other = others[name]!;

    it("holds the all-clear when it leaves", async () => {
      const reads = await Promise.all([readNotices([other, morning(3)]), readNotices([other])]);

      expect(await replay(...reads)).toMatchObject([pushed(2), quiet]);
    });

    it.each(Object.keys(ids) as (keyof typeof ids)[])(
      "holds the all-clear as it shrinks under %s",
      async (id) => {
        expect(await shrink(ids[id], other)).toMatchObject([pushed(2), quiet, quiet, quiet]);
      },
    );
  });

  const unplaced = (count: number): Notice => ({
    id: "unplaced",
    headline: "More trips cancelled",
    selectors: trips("unknown", count),
    effect: NO_SERVICE,
  });

  const unresolved: Record<string, Notice> = {
    "no route": unplaced(3),
    "only some of its routes": {
      ...unplaced(0),
      selectors: [...trips("b", 3), ...trips("unknown", 1)],
    },
  };

  describe.each(Object.keys(unresolved))("beside three cancelled trips resolving to %s", (name) => {
    const beside = unresolved[name]!;

    it("delays the all-clear for a route", async () => {
      const subscription = rider("A");
      const notice = morning(3);

      const reads = await Promise.all(
        [[notice, beside], [beside], [beside], []].map((notices) => readNotices(notices)),
      );

      expect(await replayFor([subscription], ...reads)).toMatchObject([
        pushed(1),
        quiet,
        quiet,
        cleared,
      ]);
    });

    it.each([
      { row: "a route", subscription: rider("A"), notice: morning(3) },
      {
        row: "a line",
        subscription: {
          ...rider("A"),
          favouriteLines: [{ agencyId: "fictional", lineId: "A" }],
          favouriteSurfaceRoutes: [],
        },
        notice: morning(3),
      },
      {
        row: "no line or route",
        subscription: rider("A"),
        notice: {
          id: "storm",
          headline: "All service suspended",
          selectors: [{ agencyId: "fictional" }],
          effect: NO_SERVICE,
        },
      },
    ])("delays the all-clear for $row", async ({ subscription, notice }) => {
      const reads = await Promise.all(
        [[notice, beside], [beside], [beside], []].map((notices) => readNotices(notices)),
      );

      expect(await replayFor([subscription], ...reads)).toMatchObject([
        pushed(1),
        quiet,
        quiet,
        cleared,
      ]);
    });
  });
});

describe("a trip notice's unresolved trips", () => {
  const readJson = (routes: readonly (string | undefined)[]) =>
    readSource(
      { type: "gtfs-rt", url, format: "json" },
      JSON.stringify({
        header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1000 },
        entity: [
          {
            id: "notice",
            alert: {
              effect: "NO_SERVICE",
              informed_entity: routes.map((route_id, index) => ({
                trip: { trip_id: `t${index}`, route_id },
              })),
            },
          },
        ],
      }),
    );

  it("are marked when a JSON feed routes only some of them", async () => {
    expect((await readJson(["A", "A", undefined])).alerts[0]!.unresolvedTrips).toBe(true);
    expect((await readJson(["A", "A", "A"])).alerts[0]!.unresolvedTrips).toBeUndefined();
  });

  it("stay marked when another copy of the notice resolved all of its own", () => {
    const copy = (tripId: string, unresolvedTrips?: true): GenericAlert => ({
      id: "notice",
      title: "Trips cancelled",
      effect: "NO_SERVICE",
      routeIds: ["A"],
      tripIds: [tripId],
      tripScoped: true,
      unresolvedTrips,
      startsAt: NOW - 1,
      updatedAt: NOW,
    });
    const { alerts } = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: NOW },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [copy("a1"), copy("a2", true)],
      },
      { agencyId: "fictional", now: NOW },
    );

    expect(alerts).toMatchObject([{ unresolvedTrips: true }]);
  });
});
