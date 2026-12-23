import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { renderableSegments } from "~/components/map/renderableSegments";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { deriveLineStatuses, interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { filterStationAlerts, getStationOverallStatus } from "~/domain/stationAlerts";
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

  it("shows on station cards", () => {
    expect(stationCard(alerts)).toEqual({ ids: ["storm"], status: "No Service" });
  });

  it("shows on route cards that its text never names", () => {
    expect(matchAlertsForRoute("42", alerts).map(({ id }) => id)).toEqual(["storm"]);
  });
});

describe("severe network notices at a shared station", () => {
  const station = model.stationList[0]!;
  const [named] = interpret({
    ...suspension,
    affectedStations: ["feed-north"],
    routeIds: ["R1"],
    targets: [{ stopId: "feed-north" }, { routeId: "R1" }],
  }).alerts;
  const unnamed = { ...named!, affectedStations: undefined, targets: undefined };
  const status = (alert: NonNullable<typeof named>) =>
    getStationOverallStatus([alert], ["R1", "R2"], station.id, station.name).text;

  const reference = { stationId: station.id, stationName: station.name };

  it("stays station-wide where it names the station without a route", () => {
    expect(named).toMatchObject({ scope: "network", severity: "severe" });
    expect(status(named!)).toBe("No Service");
  });

  it("reads Service Delay for a target at another station only", () => {
    const alert = {
      ...unnamed,
      targets: [
        {
          station: { stationId: model.stationList[1]!.id, stationName: "Campus" },
          routeId: "R1",
        },
      ],
    };

    expect(status(alert)).toBe("Service Delay");
  });

  it.each([
    {
      case: "its own route and a target's there",
      alert: { ...unnamed, targets: [{ station: reference, routeId: "R2" }] },
      text: "No Service",
    },
  ])("reads $text for $case", ({ alert, text }) => {
    expect(status(alert)).toBe(text);
  });
});

describe("degraded network-scope alerts", () => {
  const { alerts } = interpret(delay);

  it("shows on route cards but not station cards", () => {
    expect(matchAlertsForRoute("42", alerts).map(({ id }) => id)).toEqual(["weather"]);
    expect(stationCard(alerts)).toEqual({ ids: [], status: "Normal Service" });
  });
});

describe("network overlays beside other alerts", () => {
  it("draws the newest of two equally severe network alerts", () => {
    const older: Notice = { ...delay, id: "older", updatedAt: NOW - 500 };
    const newer: Notice = { ...slowdown, id: "newer", updatedAt: NOW };

    const projection = deriveMapProjection(interpret(older, newer), model);

    expect(projection.statusOverlaySegments.map(({ id }) => id)).toEqual(["newer:R1", "newer:R2"]);
  });

  it.each([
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

  /** The alert behind every push, tick by tick, for a rider who favourites one line. */
  const pushedAlerts = async (...snapshots: Parameters<typeof evaluate>[1]) =>
    (await evaluate([riders[0]!], snapshots)).map((tick) =>
      tick.map(({ payload }) => payload.data?.alertId),
    );

  it("keeps a line's all-clear until a network suspension ends", async () => {
    expect(await pushedAlerts(interpret(onLine), interpret(suspension), interpret())).toEqual([
      ["local"],
      ["storm"],
      ["local", "storm"],
    ]);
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
});
