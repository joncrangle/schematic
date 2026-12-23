import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyAlert, AlertInterpretationConfig, AlertSource } from "~/agencies/types";
import { deriveLineStatuses, interpretSnapshot } from "~/domain/interpretSnapshot";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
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
const REDUCED_SERVICE = 2;
const SIGNIFICANT_DELAYS = 3;
const OTHER_EFFECT = 7;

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
const suspended = { scope: "trip", kind: "suspension", severity: "severe" };

describe("notices that name only cancelled trips", () => {
  it.each([
    { count: 1, expected: capped, status: "degraded", pushed: [] },
    { count: 2, expected: capped, status: "degraded", pushed: [] },
    { count: 3, expected: suspended, status: "severe", pushed: ["A"] },
    { count: 40, expected: suspended, status: "severe", pushed: ["A"] },
  ])("rates $count on one route", async ({ count, expected, status, pushed }) => {
    const snapshot = await read(trips("a", count));

    expect(snapshot.alerts).toMatchObject([expected]);
    expect(deriveLineStatuses(snapshot.alerts, ["A"])["A"]!.severity).toBe(status);
    expect(await pushedRoutes(snapshot)).toEqual([pushed]);
  });

  // A relayed JSON notice keeps repeated trip IDs, unlike a decoded protobuf one.
  it("counts a repeated trip ID once", async () => {
    const notice = {
      id: "notice",
      title: "Trips cancelled",
      route: "A",
      effect: "NO_SERVICE",
      tripScoped: true,
      tripIds: ["a1", "a1", "a2"],
    };
    const snapshot = await readSource(
      { type: "json", parser: "generic-alert-feed", url },
      JSON.stringify([notice]),
    );

    expect(snapshot.alerts).toMatchObject([capped]);
  });

  it.each([
    { split: "two and one", selectors: [...trips("a", 2), ...trips("b", 1)] },
    { split: "one each", selectors: [...trips("a", 1), ...trips("b", 1)] },
    {
      split: "two, one and one",
      selectors: [...trips("a", 2), ...trips("b", 1), ...trips("c", 1)],
    },
  ])("stays capped when routes split $split", async ({ selectors }) => {
    const snapshot = await read(selectors);

    expect(snapshot.alerts).toMatchObject([capped]);
    expect(await pushedRoutes(snapshot)).toEqual([[]]);
  });

  // The alert has one severity and keeps no trip-to-route pairing, so doubt reaches both routes.
  it.each([
    { split: "three and one", selectors: [...trips("a", 3), ...trips("b", 1)] },
    { split: "two and two", selectors: [...trips("a", 2), ...trips("b", 2)] },
  ])("pushes both routes when they split $split", async ({ selectors }) => {
    const snapshot = await read(selectors);

    expect(snapshot.alerts).toMatchObject([suspended]);
    expect(await pushedRoutes(snapshot)).toEqual([["A", "B"]]);
  });

  it.each([1, 2])("keeps %i unresolved trips capped", async (count) => {
    const snapshot = await read(trips("unknown", count));

    expect(snapshot.alerts).toMatchObject([capped]);
  });

  it("counts an unresolved trip toward the route that resolved", async () => {
    const snapshot = await read([...trips("a", 2), ...trips("unknown", 1)]);

    expect(snapshot.alerts).toMatchObject([{ ...suspended, affectedRouteIds: ["A"] }]);
    expect(await pushedRoutes(snapshot)).toEqual([["A"]]);
  });

  it.each([
    { headline: undefined },
    { headline: "Cancelled" },
    { headline: "Route 9 departures at 15:22 and 16:22 are cancelled" },
    { headline: "Départs annulés sur la ligne 9" },
  ])("keeps many unresolved trips capped under '$headline'", async ({ headline }) => {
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
  });

  it.each([
    "All routes suspended",
    "Transit service has been halted",
    "Route 9 is suspended until 6 pm",
    "Route 9 will not run today",
    "La ligne 9 est suspendue",
  ])("keeps unresolved trips severe when the notice says '%s'", async (headline) => {
    const snapshot = await readNotices([
      { id: "notice", headline, selectors: trips("unknown", 3), effect: NO_SERVICE },
    ]);

    expect(snapshot.alerts).toMatchObject([suspended]);
  });

  it.each([
    { label: "reduced service", effect: REDUCED_SERVICE, kind: "slow-service" },
    { label: "delays", effect: SIGNIFICANT_DELAYS, kind: "delay" },
  ])("leaves three trips with $label as their effect says", async ({ effect, kind }) => {
    const snapshot = await read(trips("a", 3), effect);

    expect(snapshot.alerts).toMatchObject([{ scope: "trip", kind, severity: "degraded" }]);
    expect(await pushedRoutes(snapshot)).toEqual([[]]);
  });

  it.each([
    { count: 2, severity: "degraded" },
    { count: 3, severity: "severe" },
  ])("applies a severe manifest rule to $count trips as $severity", async ({ count, severity }) => {
    const snapshot = await read(trips("a", count), OTHER_EFFECT, {
      rules: [
        {
          match: { effects: ["OTHER_EFFECT"] },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    });

    expect(snapshot.alerts).toMatchObject([{ severity }]);
  });

  it("pushes once when a notice grows to three trips and then names more", async () => {
    const reads = await Promise.all([2, 3, 5].map((count) => read(trips("a", count))));

    expect(await pushedRoutes(...reads)).toEqual([[], ["A"], []]);
  });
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

  it("holds the all-clear while the same ID stays published below three trips", async () => {
    expect(await shrink(ids["the same ID"])).toMatchObject([pushed(1), quiet, quiet, cleared]);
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

    it("delays the all-clear when it replaces the pushed notice", async () => {
      const reads = await Promise.all(
        [[morning(3)], [beside], []].map((notices) => readNotices(notices)),
      );

      expect(await replayFor([rider("A")], ...reads)).toMatchObject([pushed(1), quiet, cleared]);
    });
  });

  it.each([
    { beside: "two unresolved trips", selectors: trips("unknown", 2) },
    {
      beside: "a partly resolved notice below three trips",
      selectors: [...trips("b", 1), ...trips("unknown", 1)],
    },
    { beside: "a fully resolved notice on another route", selectors: trips("b", 3) },
  ])("sends the all-clear beside $beside", async ({ selectors }) => {
    const other = { ...unplaced(0), selectors };
    const reads = await Promise.all(
      [[morning(3), other], [other]].map((notices) => readNotices(notices)),
    );

    expect((await replayFor([rider("A")], ...reads))[1]).toMatchObject(cleared);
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

  it("stay on the server", async () => {
    const snapshot = await read([...trips("a", 3), ...trips("unknown", 1)]);

    expect(snapshot.alerts[0]!.unresolvedTrips).toBe(true);
    expect(toWireSnapshot(snapshot).alerts[0]).not.toHaveProperty("unresolvedTrips");
  });

  it("stay on the server when a severe copy carries them", () => {
    const alert = {
      id: "merged",
      kind: "information" as const,
      severity: "degraded" as const,
      lifecycle: "active" as const,
      scope: "route" as const,
      title: "Service notice",
      startsAt: 0,
      updatedAt: 0,
      severeCopies: [
        {
          kind: "suspension" as const,
          scope: "trip" as const,
          title: "Trips",
          unresolvedTrips: true as const,
        },
      ],
    };
    const snapshot = Schema.decodeUnknownSync(ServerAgencySnapshotSchema)({
      agencyId: "fictional",
      generatedAt: 0,
      freshness: "live",
      alerts: [alert],
    });

    expect((snapshot.alerts[0] as AgencyAlert).severeCopies?.[0]).toMatchObject({
      unresolvedTrips: true,
    });
    expect(JSON.stringify(toWireSnapshot(snapshot))).not.toContain("unresolvedTrips");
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
