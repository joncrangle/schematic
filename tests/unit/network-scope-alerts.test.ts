import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { renderableSegments } from "~/components/map/renderableSegments";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { deriveLineStatuses, interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import {
  filterStationAlerts,
  getStationOverallStatus,
  getUniqueServiceAlerts,
} from "~/domain/stationAlerts";
import { matchAlertsForRoute } from "~/domain/surface/surfaceAlerts";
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

const NOW = Date.parse("2026-09-15T12:00:00Z");
const LINE_IDS = ["R1", "R2"];

const north = makeStationSchematic(["North", "Campus", "South"], "R1");
const east = makeStationSchematic(["East", "Market", "West"], "R2");
const schematic = {
  ...north,
  lines: [...north.lines, ...east.lines],
  stations: [...north.stations, ...east.stations],
  sequences: { ...north.sequences, ...east.sequences },
  stationIndex: [...north.stationIndex!, ...east.stationIndex!],
};
const model = buildMapModel(schematic);

type Notice = Partial<GenericAlert> & Pick<GenericAlert, "id">;

function interpret(...notices: readonly Notice[]) {
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: notices.map((notice) => ({
        title: "All service suspended",
        startsAt: NOW - 1_000,
        updatedAt: NOW,
        ...notice,
      })),
    },
    {
      agencyId: "sample",
      now: NOW,
      lineIds: LINE_IDS,
      schematic,
      stationIndex: schematic.stationIndex,
      rules: [
        {
          match: { textIncludes: ["all elevators"] },
          result: { kind: "accessibility", severity: "severe" },
        },
      ],
    },
  );
}

const suspension: Notice = { id: "storm", effect: "NO_SERVICE" };
const delay: Notice = {
  id: "weather",
  title: "Delays across the system",
  effect: "SIGNIFICANT_DELAYS",
};

const slowdown: Notice = {
  id: "slowdown",
  title: "Reduced speed across the system",
  effect: "REDUCED_SERVICE",
};

const lineSeverities = (alerts: ReturnType<typeof interpret>["alerts"]) =>
  Object.values(deriveLineStatuses(alerts, LINE_IDS)).map(({ severity }) => severity);

const stationCard = (alerts: ReturnType<typeof interpret>["alerts"]) => {
  const station = model.stationList[0]!;
  const shown = filterStationAlerts(alerts, station.id, station.name, station.lines);
  return {
    ids: shown.map(({ id }) => id),
    status: getStationOverallStatus(shown, station.lines, station.id).text,
  };
};

describe("severe network-scope alerts", () => {
  const { alerts } = interpret(suspension);

  it("marks every line status severe", () => {
    expect(alerts[0]).toMatchObject({ scope: "network", severity: "severe" });
    expect(lineSeverities(alerts)).toEqual(["severe", "severe"]);
  });

  it("overlays every drawn line without marking each station", () => {
    const projection = deriveMapProjection({ alerts }, model);

    expect(projection.statusOverlaySegments.map(({ lineId, kind }) => [lineId, kind])).toEqual([
      ["R1", "severe"],
      ["R2", "severe"],
    ]);
    expect(projection.stationSeverities.size).toBe(0);
  });

  it("shows on station cards", () => {
    expect(stationCard(alerts)).toEqual({ ids: ["storm"], status: "No Service" });
  });

  it("shows on station cards when its source denies stop scope", () => {
    const denied = interpret({
      ...suspension,
      stopScoped: false,
      affectedStations: ["feed-market"],
    }).alerts;

    expect(stationCard(denied)).toEqual({ ids: ["storm"], status: "No Service" });
  });

  it.each([
    { first: "network", reversed: false },
    { first: "station", reversed: true },
  ])(
    "reads No Service beside a station notice with the same text, $first first",
    ({ reversed }) => {
      // Wording naming all service would widen the station copy.
      const title = "Service suspended";
      const local: Notice = {
        id: "stop",
        title,
        effect: "SIGNIFICANT_DELAYS",
        affectedStations: ["North"],
      };
      const network = { ...suspension, title };
      const notices = reversed ? [local, network] : [network, local];
      const both = interpret(...notices).alerts;
      const station = model.stationList[0]!;
      const listed = getUniqueServiceAlerts(
        filterStationAlerts(both, station.id, station.name, station.lines),
      );

      expect(listed.map(({ id }) => id).sort()).toEqual(["stop", "storm"]);
      expect(stationCard(both).status).toBe("No Service");
    },
  );

  it("shows on route cards that its text never names", () => {
    expect(matchAlertsForRoute("42", alerts).map(({ id }) => id)).toEqual(["storm"]);
  });
});

describe("severe network notices at a shared station", () => {
  const station = model.stationList[0]!;
  const reference = { stationId: station.id, stationName: station.name };
  const [named] = interpret({
    ...suspension,
    affectedStations: ["feed-north"],
    routeIds: ["R1"],
    targets: [{ stopId: "feed-north" }, { routeId: "R1" }],
  }).alerts;
  const unnamed = { ...named!, affectedStations: undefined, targets: undefined };
  const status = (alert: NonNullable<typeof named>) =>
    getStationOverallStatus([alert], ["R1", "R2"], station.id, station.name).text;

  it("stays station-wide where it names the station without a route", () => {
    expect(named).toMatchObject({ scope: "network", severity: "severe" });
    expect(status(named!)).toBe("No Service");
  });

  it("reads a delay where no station is selected and one line is suspended", () => {
    const oneLine = { ...unnamed, scope: "line" as const };

    expect(getStationOverallStatus([oneLine], ["R1", "R2"]).text).toBe("Service Delay");
  });

  it.each([
    {
      case: "its own route and a target's there",
      alert: { ...unnamed, targets: [{ station: reference, routeId: "R2" }] },
      text: "No Service",
    },
    {
      case: "its own route and a merged copy's there",
      alert: { ...unnamed, copyStationScopes: [{ station: reference, routeIds: ["R2"] }] },
      text: "No Service",
    },
    {
      case: "no route of its own and a target's there",
      alert: {
        ...unnamed,
        affectedLineIds: undefined,
        affectedRouteIds: undefined,
        targets: [{ station: reference, routeId: "R2" }],
      },
      text: "No Service",
    },
    { case: "only its own route elsewhere", alert: unnamed, text: "Service Delay" },
    {
      case: "a target at another station only",
      alert: {
        ...unnamed,
        targets: [
          {
            station: { stationId: model.stationList[1]!.id, stationName: "Campus" },
            routeId: "R1",
          },
        ],
      },
      text: "Service Delay",
    },
  ])("reads $text for $case", ({ alert, text }) => {
    expect(status(alert)).toBe(text);
  });
});

describe("degraded network-scope alerts", () => {
  const { alerts } = interpret(delay);

  it("marks every line status degraded", () => {
    expect(alerts[0]).toMatchObject({ scope: "network", severity: "degraded" });
    expect(lineSeverities(alerts)).toEqual(["degraded", "degraded"]);
  });

  it.each([
    { notice: delay, kind: "delay" },
    { notice: slowdown, kind: "slow-service" },
  ])(
    "keeps a $kind notice on the map when slow zones are hidden, without station marks",
    ({ notice, kind }) => {
      const interpreted = interpret(notice).alerts;
      const projection = deriveMapProjection({ alerts: interpreted }, model);

      expect(interpreted[0]).toMatchObject({ scope: "network", kind });
      expect(
        renderableSegments(projection, { showReducedSpeedZones: false }).map((segment) => [
          segment.lineId,
          segment.kind,
        ]),
      ).toEqual([
        ["R1", "delay"],
        ["R2", "delay"],
      ]);
      expect(projection.stationSeverities.size).toBe(0);
    },
  );

  it("shows on route cards but not station cards", () => {
    expect(matchAlertsForRoute("42", alerts).map(({ id }) => id)).toEqual(["weather"]);
    expect(stationCard(alerts)).toEqual({ ids: [], status: "Normal Service" });
  });
});

describe("network overlays beside other alerts", () => {
  it("draws one overlay per line, for the most severe network alert", () => {
    const projection = deriveMapProjection(interpret(delay, suspension), model);

    expect(projection.statusOverlaySegments.map(({ id, kind }) => [id, kind])).toEqual([
      ["storm:R1", "severe"],
      ["storm:R2", "severe"],
    ]);
  });

  it("draws the newest of two equally severe network alerts", () => {
    const older: Notice = { ...delay, id: "older", updatedAt: NOW - 500 };
    const newer: Notice = { ...slowdown, id: "newer", updatedAt: NOW };

    const projection = deriveMapProjection(interpret(older, newer), model);

    expect(projection.statusOverlaySegments.map(({ id }) => id)).toEqual(["newer:R1", "newer:R2"]);
  });

  it.each([
    { network: suspension, effect: "NO_SERVICE", order: ["storm:R1", "storm:R2", "local"] },
    { network: delay, effect: "REDUCED_SERVICE", order: ["weather:R1", "weather:R2", "local"] },
  ])("draws a $network.id overlay beneath a line's own alert", ({ network, effect, order }) => {
    const projection = deriveMapProjection(
      interpret({ id: "local", title: "R1 notice", routeIds: ["R1"], effect }, network),
      model,
    );

    expect(
      renderableSegments(projection, { showReducedSpeedZones: true }).map(({ id }) => id),
    ).toEqual(order);
  });
});

describe("network alerts that disrupt nothing now", () => {
  it.each([
    { label: "upcoming", notice: { ...suspension, startsAt: NOW + 60_000 } },
    { label: "expired", notice: { ...suspension, endsAt: NOW - 1 } },
    { label: "informational", notice: { id: "info", title: "New fare cards are on sale" } },
    { label: "about accessibility", notice: { id: "lifts", title: "All elevators are closed" } },
  ])("leaves lines, cards and push alone while $label", async ({ notice }) => {
    const snapshot = interpret(notice);
    const { alerts } = snapshot;

    expect(lineSeverities(alerts)).toEqual(["normal", "normal"]);
    expect(deriveMapProjection({ alerts }, model).statusOverlaySegments).toEqual([]);
    expect(stationCard(alerts).ids).toEqual([]);
    expect(await evaluate(riders, [snapshot])).toEqual([[]]);
  });
});

const subscriber = (
  id: string,
  favourites: Partial<
    Pick<PushSubscriptionRecord, "favouriteLines" | "favouriteStations" | "favouriteSurfaceRoutes">
  >,
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://push.example.test/${id}`,
  p256dh: "fictional-key",
  auth: "fictional-auth",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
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
  ...favourites,
});

const manyLines = Array.from({ length: 40 }, (_, index) => ({
  agencyId: "sample",
  lineId: `L${index}`,
}));

const riders = [
  subscriber("line", { favouriteLines: [{ agencyId: "sample", lineId: "R2" }] }),
  subscriber("route", { favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "42" }] }),
  subscriber("station", {
    favouriteStations: [{ agencyId: "sample", stationName: "Market" }],
  }),
  subscriber("many", { favouriteLines: manyLines }),
  subscriber("elsewhere", { favouriteLines: [{ agencyId: "other", lineId: "R2" }] }),
];

/** Evaluates each snapshot in turn and returns the pushes it sent. */
function evaluate(
  subscribers: readonly PushSubscriptionRecord[],
  snapshots: readonly ReturnType<typeof interpret>[],
) {
  const sent: { to: string; payload: PushPayload }[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (sub, payload) => {
      sent.push({ to: sub.id, payload });
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
    Layer.provide(dependencies),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      for (const sub of subscribers) yield* repository.upsertSubscription(sub);
      const ticks: (typeof sent)[] = [];
      for (const snapshot of snapshots) {
        yield* evaluator.evaluateAndDispatch(snapshot, NOW);
        ticks.push(sent.splice(0));
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

describe("network-scope push delivery", () => {
  it("sends each favouriting rider one push per alert", async () => {
    const [first, repeat] = await evaluate(riders, [interpret(suspension), interpret(suspension)]);

    expect(first!.map(({ to }) => to).sort()).toEqual(["line", "many", "route", "station"]);
    expect(repeat).toEqual([]);
  });

  it("names no single line or route, then sends one all-clear", async () => {
    const [active, cleared] = await evaluate(
      [
        subscriber("both", {
          favouriteLines: manyLines,
          favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "42" }],
        }),
      ],
      [interpret(suspension), interpret()],
    );

    expect(active).toHaveLength(1);
    expect(active![0]!.payload.data).toMatchObject({ lineId: undefined, routeId: undefined });
    expect(cleared).toHaveLength(1);
  });

  it("does not push a degraded network alert", async () => {
    expect(await evaluate(riders, [interpret(delay)])).toEqual([[]]);
  });

  const onLine: Notice = {
    id: "local",
    title: "R2 suspended",
    routeIds: ["R2"],
    effect: "NO_SERVICE",
  };
  const flood: Notice = { id: "flood", title: "Flooding stops all service", effect: "NO_SERVICE" };

  /** The alert behind every push, tick by tick, for a rider who favourites one line. */
  const pushedAlerts = async (...snapshots: Parameters<typeof evaluate>[1]) =>
    (await evaluate([riders[0]!], snapshots)).map((tick) =>
      tick.map(({ payload }) => payload.data?.alertId),
    );

  it("silences a line's all-clear that a network suspension covers", async () => {
    expect(await pushedAlerts(interpret(onLine), interpret(suspension), interpret())).toEqual([
      ["local"],
      ["storm"],
      ["storm"],
    ]);
  });

  it("sends no network all-clear while a favourite line is still severe", async () => {
    expect(
      await pushedAlerts(
        interpret(onLine),
        interpret(onLine, suspension),
        interpret(onLine),
        interpret(),
      ),
    ).toEqual([["local"], ["storm"], [], ["local"]]);
  });

  it("holds the all-clear while a network suspension eases to delays", async () => {
    const eased = interpret({ ...delay, id: "storm" });

    expect(await pushedAlerts(interpret(suspension), eased, eased, interpret())).toEqual([
      ["storm"],
      [],
      [],
      ["storm"],
    ]);
  });

  it.each([
    {
      incident: "line",
      snapshots: [
        interpret(onLine),
        interpret(suspension),
        interpret(suspension, { ...onLine, id: "local-again" }),
      ],
      expected: [["local"], ["storm"], ["local-again"]],
    },
    {
      incident: "second network",
      snapshots: [
        interpret(suspension),
        interpret(suspension, flood),
        interpret(suspension),
        interpret(suspension, { ...flood, id: "flood-again" }),
      ],
      expected: [["storm"], ["flood"], [], ["flood-again"]],
    },
  ])(
    "pushes a $incident incident that recurs under a network suspension",
    async ({ snapshots, expected }) => {
      expect(await pushedAlerts(...snapshots)).toEqual(expected);
    },
  );
});
