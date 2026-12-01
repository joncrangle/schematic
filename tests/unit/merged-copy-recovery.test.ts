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
import { makeStationSchematic } from "../helpers/agency-fixtures";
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

const dayName = (time: number) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto",
    month: "long",
    day: "numeric",
  }).format(time);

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
  const routeCopy: Notice = { id: "merged", title: "Route 1 detour", routeIds: ["1"] };
  const equipmentCopy: Notice = {
    id: "merged",
    title: "Elevator out at Oak",
    affectedStations: ["oak-1"],
    effect: "ACCESSIBILITY_ISSUE",
  };

  it.each([
    ["a route copy", routeCopy, "All service suspended"],
    ["a route copy", routeCopy, "Buses are parked today"],
    ["an equipment copy", equipmentCopy, "All service suspended"],
  ])("waits when %s shares its ID with '%s'", async (_, shown, title) => {
    const merged = [shown, { id: "merged", title, effect: "NO_SERVICE" }];

    const [first, second] = await replay(rider, [[routeClosure, ...merged], merged]);

    expect(first).not.toEqual([]);
    expect(second).toEqual([]);
    expect(snapshotOf(merged, START).alerts).toMatchObject([{ scope: "network" }]);
  });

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

  it.each(["Bay work", "Transit Alert"])(
    "waits while a '%s' copy closes every bay another copy leaves out",
    async (title) => {
      const merged: Notice[] = [
        { id: "merged", title: "Bay work", affectedStations: ["oak-1"], effect: "DETOUR" },
        { id: "merged", title, targets: elmBays, effect: "NO_SERVICE" },
      ];
      const subscription = {
        ...rider,
        favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
        favouriteSurfaceRoutes: [],
      };

      const [, second] = await replay(subscription, [[elmClosure, ...merged], merged]);

      expect(second).toEqual([]);
      expect(snapshotOf(merged, START).alerts).toMatchObject([{ severity: "severe" }]);
    },
  );

  const elmAndRouteRider: PushSubscriptionRecord = {
    ...rider,
    favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
  };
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

  it.each<[string, Partial<Notice>, string | undefined]>([
    ["starts next week", { startsAt: START + 7 * DAY }, undefined],
    ["ended last week", { startsAt: START - 10 * DAY, endsAt: START - 5 * DAY }, undefined],
    [
      "is dated next week",
      { title: `${dayName(START + 7 * DAY)}: All service suspended` },
      "America/Toronto",
    ],
    [
      "was dated last week",
      { title: `${dayName(START - 7 * DAY)}: All service suspended` },
      "America/Toronto",
    ],
  ])(
    "sends later all-clears beside a system-wide copy that %s",
    async (_, timing, titleDateTimezone) => {
      const merged: Notice[] = [
        routeCopy,
        { id: "merged", title: "All service suspended", effect: "NO_SERVICE", ...timing },
      ];

      const [, second, third, fourth] = await replay(
        rider,
        [[routeClosure, ...merged], merged, [{ ...routeClosure, id: "again" }, ...merged], merged],
        titleDateTimezone,
      );

      expect(second).toEqual([expect.stringContaining("Service Resumed")]);
      expect(third).not.toEqual([]);
      expect(fourth).toEqual([expect.stringContaining("Service Resumed")]);
      expect(snapshotOf(merged, START, titleDateTimezone).alerts).toMatchObject([
        { scope: "route" },
      ]);
    },
  );

  const zone = "America/Toronto";
  it.each<[string, string, Partial<Notice>]>([
    ["planned title", `${dayName(START + 7 * DAY)}: All service suspended`, {}],
    ["ended title", `${dayName(START - 7 * DAY)}: All service suspended`, {}],
    [
      "planned title beside a copy naming a station",
      `${dayName(START + 7 * DAY)}: All service suspended`,
      { title: "Delays at Oak" },
    ],
  ])(
    "sends route all-clears as before when a %s shows a notice another copy keeps current",
    async (_, shown, current) => {
      const merged: Notice[] = [
        { id: "merged", title: shown, effect: "NO_SERVICE" },
        { id: "merged", title: "Network delays", effect: "SIGNIFICANT_DELAYS", ...current },
      ];
      const again = { ...routeClosure, id: "again" };

      const reads = await replay(
        rider,
        [[routeClosure, ...merged], merged, [again, ...merged], merged],
        zone,
      );

      expect(reads[0]).toEqual([expect.stringContaining("Route 3 closed")]);
      // The live delays copy only qualifies the wording: delays may remain.
      expect(reads[1]).toEqual([expect.stringMatching(/Service (Resumed|Update)/)]);
      expect(reads[3]).toEqual([expect.stringMatching(/Service (Resumed|Update)/)]);
      expect(snapshotOf(merged, START, zone).alerts).toMatchObject([
        { lifecycle: "active", scope: "network", severity: "degraded" },
      ]);
    },
  );

  it("sends a station all-clear as before when a planned route suspension is shown", async () => {
    const merged: Notice[] = [
      {
        id: "merged",
        title: `${dayName(START + 7 * DAY)}: Route 3 suspended`,
        routeIds: ["3"],
        effect: "NO_SERVICE",
      },
      { id: "merged", title: "Route 1 delays", routeIds: ["1"], effect: "SIGNIFICANT_DELAYS" },
    ];

    const reads = await replay(elmAndRouteRider, [[elmClosure, ...merged], merged], zone);

    expect(reads[0]).toEqual([expect.stringContaining("Elm closed")]);
    expect(reads[1]).toEqual([expect.stringMatching(/Service (Resumed|Update)/)]);
  });

  it("sends an untargeted all-clear beside a suspension that has not started", async () => {
    const merged: Notice[] = [
      { ...routeCopy, effect: "DETOUR" },
      {
        id: "merged",
        title: "Route 3 suspended",
        routeIds: ["3"],
        effect: "NO_SERVICE",
        startsAt: START + 7 * DAY,
      },
    ];

    const [, second] = await replay(elmAndRouteRider, [[elmClosure, ...merged], merged]);

    expect(second).toEqual([expect.stringContaining("Service Resumed")]);
    expect(snapshotOf(merged, START).alerts).toMatchObject([{ severity: "normal" }]);
  });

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

  it("keeps the station scope a severe copy states only for equipment", () => {
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: START },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          { title: "Route 3 detour", routeIds: ["3"] },
          { title: "Elm elevator closed", effect: "NO_SERVICE" },
        ].map((notice) => ({
          id: "merged",
          stopScoped: false,
          startsAt: START - MINUTE,
          updatedAt: START,
          ...notice,
        })),
      },
      {
        agencyId: "sample",
        now: START,
        stationIndex,
        schematic: makeStationSchematic(["Oak", "Elm"], "3"),
      },
    );

    expect(snapshot.alerts[0]?.severeCopies).toMatchObject([
      { copyStationScopes: [{ station: { stationName: "Elm" } }] },
    ]);
  });

  it("keeps severe copies off the snapshot wire", () => {
    const snapshot = snapshotOf(hiddenRoute, START);

    expect(snapshot.alerts[0]?.severeCopies).toHaveLength(2);
    expect(() =>
      Schema.decodeUnknownSync(PreviousSnapshotSchema)(
        JSON.parse(JSON.stringify(toWireSnapshot(snapshot))),
      ),
    ).not.toThrow();
  });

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

  it.each<[string, Notice[]]>([
    [
      "an equipment notice holds a suspended route",
      [
        equipmentCopy,
        { id: "merged", title: "Route 3 suspended", routeIds: ["3"], effect: "NO_SERVICE" },
      ],
    ],
    [
      "a severe equipment notice names the route",
      [
        {
          ...equipmentCopy,
          affectedStations: undefined,
          routeIds: ["3"],
          raisingEffects: ["NO_SERVICE"],
        },
      ],
    ],
  ])("waits on an untargeted row while %s", async (_, merged) => {
    const subscription = {
      ...rider,
      favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
    };

    const [first, second] = await replay(subscription, [[elmClosure, ...merged], merged]);

    expect(first).not.toEqual([]);
    expect(second).toEqual([]);
  });
});
