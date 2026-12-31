import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { SchematicStationId } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { toWireSnapshot } from "~/domain/snapshotWire";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { PreviousSnapshotSchema } from "../helpers/previous-snapshot-schema";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Behind the real clock, which times delivery claims.
const START = Date.now() - DAY;

const stationIndex = ["Oak", "Elm"].map((name) => ({
  id: name.toLowerCase(),
  schematicId: name.toLowerCase() as SchematicStationId,
  name,
  lines: [],
  platformIds: [`${name.toLowerCase()}-1`, `${name.toLowerCase()}-2`],
  lat: 43.5,
  lon: -79.5,
}));
const elmBays = [{ stopId: "elm-1" }, { stopId: "elm-2" }];

type Notice = Partial<GenericAlert> & Pick<GenericAlert, "id" | "title">;

function snapshotOf(notices: readonly Notice[], now: number, titleDateTimezone?: string) {
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: notices.map((notice) => ({
        startsAt: START - MINUTE,
        updatedAt: START,
        ...notice,
      })),
    },
    { agencyId: "sample", now, stationIndex, interpretation: { titleDateTimezone } },
  );
}

const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "3" }],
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
  createdAt: START,
  updatedAt: START,
};

/** The push titles each read had accepted. */
function replay(
  subscription: PushSubscriptionRecord,
  reads: readonly (readonly Notice[])[],
  titleDateTimezone?: string,
  locales: readonly UiLocale[] = [],
): Promise<string[][]> {
  const pushed: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository(),
    createMockVapidClient(async (_subscription, payload: PushPayload) => {
      pushed.push(payload.title);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    dependencies,
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription(subscription);
      const results: string[][] = [];
      for (const [index, notices] of reads.entries()) {
        const now = START + index * MINUTE;
        const locale = locales[index];
        if (locale) yield* repository.upsertSubscription({ ...subscription, locale });
        yield* evaluator.evaluateAndDispatch(snapshotOf(notices, now, titleDateTimezone), now);
        results.push(pushed.splice(0));
      }
      return results;
    }).pipe(Effect.provide(layer)),
  );
}

const routeClosure: Notice = {
  id: "closure",
  title: "Route 3 closed",
  routeIds: ["3"],
  effect: "NO_SERVICE",
};
const elmClosure: Notice = {
  id: "closure",
  title: "Elm closed",
  targets: elmBays,
  effect: "NO_SERVICE",
};

describe("an all-clear beside a merged notice with a severe copy", () => {
  const equipmentCopy: Notice = {
    id: "merged",
    title: "Elevator out at Oak",
    affectedStations: ["oak-1"],
    effect: "ACCESSIBILITY_ISSUE",
  };

  it("waits while an undated severe copy is open beside a future dated one", async () => {
    const zone = "America/Toronto";
    const nextWeek = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      month: "long",
      day: "numeric",
    }).format(START + 7 * DAY);
    const copy = { id: "merged", routeIds: ["3"], effect: "NO_SERVICE" };
    const merged = [
      { ...copy, title: `${nextWeek}: Route 3 suspended` },
      { ...copy, title: "Transit Alert" },
    ];

    const [, second] = await replay(rider, [[routeClosure, ...merged], merged], zone);

    expect(second).toEqual([]);
    expect(snapshotOf(merged, START, zone).alerts).toMatchObject([
      { lifecycle: "active", severity: "severe" },
    ]);
  });

  it("waits while a 'Bay work' copy closes every bay another copy leaves out", async () => {
    const merged: Notice[] = [
      { id: "merged", title: "Bay work", affectedStations: ["oak-1"], effect: "DETOUR" },
      { id: "merged", title: "Bay work", targets: elmBays, effect: "NO_SERVICE" },
    ];
    const subscription = {
      ...rider,
      favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
      favouriteSurfaceRoutes: [],
    };

    const [, second] = await replay(subscription, [[elmClosure, ...merged], merged]);

    expect(second).toEqual([]);
    expect(snapshotOf(merged, START).alerts).toMatchObject([{ severity: "severe" }]);
  });
  const hiddenRoute: Notice[] = [
    { id: "merged", title: "Route 1 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
    { id: "merged", title: "Route 3 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
  ];
  const oneBay: Notice[] = [
    { id: "merged", title: "Bay work", affectedStations: ["elm-1"], effect: "DETOUR" },
    { id: "merged", title: "Bay work", targets: [{ stopId: "elm-1" }], effect: "NO_SERVICE" },
  ];
  const elmRider: PushSubscriptionRecord = {
    ...rider,
    favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
    favouriteSurfaceRoutes: [],
  };

  it.each<[string, PushSubscriptionRecord, Notice, Notice[]]>([
    ["names the route only in its hidden text", rider, routeClosure, hiddenRoute],
    ["reads degraded once merged", elmRider, elmClosure, oneBay],
  ])(
    "holds the all-clear until a severe copy that %s leaves",
    async (_, subscription, closure, merged) => {
      const [first, second, third] = await replay(subscription, [
        [closure, ...merged],
        merged,
        [merged[0]!],
      ]);

      expect(first).not.toEqual([]);
      expect(second).toEqual([]);
      expect(third).toEqual([expect.stringContaining("Service Resumed")]);
    },
  );

  it("carries a held all-clear into the rider's new language", async () => {
    const merged: Notice[] = [
      { id: "merged", title: "Route 1 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
      { id: "merged", title: "Route 3 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
    ];

    const [, held, switched, released] = await replay(
      rider,
      [[routeClosure, ...merged], merged, merged, [merged[0]!]],
      undefined,
      ["en-CA", "en-CA", "fr-CA", "fr-CA"],
    );

    expect([held, switched]).toEqual([[], []]);
    expect(released).toHaveLength(1);
  });

  it("sends one all-clear for a route told of two notices before a change of language", async () => {
    const closed = (id: string, title: string): Notice => ({
      id,
      title,
      routeIds: ["3"],
      effect: "NO_SERVICE",
    });
    const first = closed("first", "Route 3 suspended by flooding");
    const second = closed("second", "Route 3 suspended by a strike");
    const translated = closed("second", "Ligne 3 interrompue par une grève");

    const [, , , ended, after] = await replay(
      rider,
      [[first], [first, second], [translated], [], []],
      undefined,
      ["en-CA", "en-CA", "fr-CA", "fr-CA", "fr-CA"],
    );

    expect(ended).toEqual([expect.stringContaining("Service rétabli")]);
    expect(after).toEqual([]);
  });

  it("keeps severe copies, closed days and closed stops off the snapshot wire", () => {
    const snapshot = snapshotOf(hiddenRoute, START);
    const { severeCopies, ...alert } = snapshot.alerts[0]!;
    const closed = { ...snapshot, alerts: [{ ...alert, closedDay: "2026-12-25" }] };
    const atStops = { ...snapshot, alerts: [{ ...alert, leavesRoutesRunning: true as const }] };

    expect(severeCopies).toHaveLength(2);
    for (const sent of [snapshot, closed, atStops])
      expect(() =>
        Schema.decodeUnknownSync(PreviousSnapshotSchema)(
          JSON.parse(JSON.stringify(toWireSnapshot(sent))),
        ),
      ).not.toThrow();
  });

  it.each([["an equipment copy", equipmentCopy, "All service suspended"]])(
    "waits when %s shares its ID with '%s'",
    async (_, shown, title) => {
      const merged = [shown, { id: "merged", title, effect: "NO_SERVICE" }];

      const [first, second] = await replay(rider, [[routeClosure, ...merged], merged]);

      expect(first).not.toEqual([]);
      expect(second).toEqual([]);
      expect(snapshotOf(merged, START).alerts).toMatchObject([{ scope: "network" }]);
    },
  );

  it("sends an all-clear held for an equipment notice once that notice leaves", async () => {
    const equipment: Notice = {
      id: "lift",
      title: "Lift out on Route 3",
      routeIds: ["3"],
      effect: "ACCESSIBILITY_ISSUE",
      raisingEffects: ["NO_SERVICE"],
    };
    const subscription = {
      ...rider,
      favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
    };

    const [, second, third] = await replay(subscription, [
      [elmClosure, equipment],
      [equipment],
      [],
    ]);

    expect(second).toEqual([]);
    expect(third).toEqual([expect.stringContaining("Service Resumed")]);
  });
});
