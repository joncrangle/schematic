import { afterEach, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import { getAgencyById } from "~/agencies";
import type { AgencyAlert, AlertSource } from "~/agencies/types";
import { readStationCard, stationRoutes } from "~/domain/stationAlerts";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { AgencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

const NOW = Date.now();
const MINUTE = 60_000;
const agency = getAgencyById("njt-bus")!;
afterEach(() => vi.restoreAllMocks());

/** One notice as the feed lists it: again, under a new ID, for every route. */
interface Notice {
  readonly text: string;
  readonly routes: readonly string[];
  /** Minutes from now to its end. */
  readonly ends?: number;
}

const entitiesOf = (notices: readonly Notice[]) =>
  notices.flatMap(({ text, routes, ends = 600 }, notice) =>
    routes.map((routeId) => ({
      id: `${notice}-${routeId}`,
      alert: {
        header_text: { translation: [{ text: routeId, language: "en" }] },
        description_text: { translation: [{ text, language: "en" }] },
        active_period: [{ start: NOW / 1_000 - 3_600, end: NOW / 1_000 + ends * 60 }],
        informed_entity: [{ route_id: routeId }],
      },
    })),
  );

const atStation = (stationName: string): PushSubscriptionRecord => ({
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "key",
  auth: "auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: [{ agencyId: "njt-bus", stationName }],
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
});

const readNotices = (notices: readonly Notice[], now: () => number, keepFailedPages?: true) =>
  fetchAgencyAlerts({
    agencyId: "njt-bus",
    sources: agency.alerts!.map(
      (source) => ({ ...source, format: "json", auth: { type: "none" } }) as AlertSource,
    ),
    manifest: agency.manifest,
    timeZone: agency.manifest.timezone,
    stationIndex: agency.schematic?.stationIndex,
    schematic: agency.schematic,
    now,
    keepFailedPages,
    fetch: async () =>
      Response.json({
        header: { gtfs_realtime_version: "2.0", timestamp: now() / 1_000 },
        entity: entitiesOf(notices),
      }),
  });

/** Reads the feed as a rider's screen does. */
const onScreen = (notices: readonly Notice[]) =>
  Effect.runPromise(readNotices(notices, () => NOW, true));

function cardStatus(alerts: readonly AgencyAlert[], stationName: string) {
  const { stations, stationIndex } = agency.schematic!;
  const station = stations.find(({ name }) => name === stationName)!;
  const naming = { alertInterpretation: agency.manifest.alertInterpretation };
  const routes = stationRoutes(station, stationIndex, naming);
  return readStationCard(alerts, station, stationName, routes).status.text;
}

/** Reads and evaluates the feed once a minute as the scheduler does, and lists each read's pushes. */
async function pushes(reads: readonly (readonly Notice[])[], rider: PushSubscriptionRecord) {
  const sent: string[][] = reads.map(() => []);
  let read = 0;
  const clock = () => NOW + read * MINUTE;
  vi.spyOn(Date, "now").mockImplementation(clock);
  const repository = createMemorySubscriptionRepository();
  const vapid = createMockVapidClient(async (_subscription, payload) => {
    sent[read]!.push(payload.title);
    return { success: true, statusCode: 201, expired: false };
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const evaluator = yield* AlertEvaluatorService;
      const runner = new AgencyTaskRunner({
        buildStack: () => Effect.succeed({ evaluator }),
        vapidConfig: () => ({ publicKey: "key", privateKey: "key", subject: "mailto:a@b.test" }),
      });
      yield* (yield* SubscriptionRepository).upsertSubscription(rider);
      for (const notices of reads) {
        const snapshot = yield* readNotices(notices, clock);
        yield* Effect.promise(() => runner.evaluateSnapshot(agency, snapshot));
        read += 1;
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          repository,
          createLiveAlertEvaluatorService().pipe(Layer.provide(Layer.merge(repository, vapid))),
        ),
      ),
    ),
  );
  return sent;
}

it("agrees with the station card on a stretch that a route's own stations lie outside", async () => {
  const text = "Service is suspended between Newark Penn Station and Elizabeth.";
  const notices = [{ text, routes: ["62", "10", "87"] }];
  const { alerts } = await onScreen(notices);
  for (const stationName of ["JFK Blvd / 30th St", "JFK Blvd / 54th St"]) {
    const [first] = await pushes([notices], atStation(stationName));
    expect(first).toHaveLength(1);
    expect(first![0]).toContain(text);
    expect(cardStatus(alerts, stationName)).toBe("No Service");
  }
});

it("shows a rider one notice for all its routes", async () => {
  const text = "Service is suspended due to flooding.";
  const { alerts } = await onScreen([{ text, routes: ["62", "7", "10"] }]);
  expect(alerts.map(({ affectedRouteIds }) => affectedRouteIds)).toEqual([["62", "7", "10"]]);
});

it("clears a route when its notice ends, though another route's copy stays", async () => {
  const text = "Service is suspended due to flooding.";
  const flood = (routes: readonly string[]) => [
    { text, routes },
    { text, routes, ends: 300 },
  ];
  const [, second] = await pushes(
    [flood(["62", "7"]), flood(["7"])],
    atStation("Elizabeth Broad St"),
  );
  expect(second).toHaveLength(1);
  expect(second![0]).toMatch(/^✅ Service Resumed: 62/u);
});
