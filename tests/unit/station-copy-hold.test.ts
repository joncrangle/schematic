import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  type StationNetwork,
} from "~/services/notifications/AlertEvaluatorService";

const MINUTE = 60_000;
// Behind the real clock, which times delivery claims.
const START = Date.now() - 24 * 60 * MINUTE;

const stationIndex = [
  {
    id: "feed-elm",
    schematicId: "elm",
    name: "Elm",
    lat: 43.5,
    lon: -79.5,
    lines: ["B"],
    platformIds: ["elm-1", "elm-2"],
    departureRouteIds: ["B"],
  },
];
const network: StationNetwork = { stations: [], stationIndex };

const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [{ agencyId: "sample", lineId: "B" }],
  favouriteStations: [{ agencyId: "sample", stationName: "Elm" }],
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
  createdAt: START,
  updatedAt: START,
};

type Notice = Partial<GenericAlert> & Pick<GenericAlert, "id" | "title">;

it("waits on a line while a severe copy closes a bay of a followed station", async () => {
  const line: Notice = {
    id: "line",
    title: "Line B closed",
    routeIds: ["B"],
    effect: "NO_SERVICE",
  };
  // One bay of two, so the notice reads degraded, but the second copy alone reads severe.
  const bay: Notice[] = [
    { id: "bay", title: "Bay work", affectedStations: ["elm-1"], effect: "DETOUR" },
    { id: "bay", title: "Bay work", targets: [{ stopId: "elm-1" }], effect: "NO_SERVICE" },
  ];
  const sent: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository(),
    createMockVapidClient(async (_subscription, payload) => {
      sent.push(payload.title);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    dependencies,
  );

  const reads = await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription(rider);
      const results: string[][] = [];
      for (const [index, notices] of [[line, ...bay], bay].entries()) {
        const now = START + index * MINUTE;
        const snapshot = interpretSnapshot(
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
          { agencyId: "sample", now, lineIds: ["B"], stationIndex },
        );
        yield* evaluator.evaluateAndDispatch(snapshot, now, { stationNetwork: network });
        results.push(sent.splice(0));
      }
      return results;
    }).pipe(Effect.provide(layer)),
  );

  expect(reads[0]).not.toEqual([]);
  expect(reads[1]).toEqual([]);
});
