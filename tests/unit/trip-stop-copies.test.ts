import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyAlert, GenericAlert } from "~/agencies/types";
import { foldTripStopCopies } from "~/domain/alerts/tripStopCopies";
import { toWireSnapshot } from "~/domain/snapshotWire";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  doesAlertMatchSubscription,
} from "~/services/notifications/AlertEvaluatorService";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-03-03T12:00:00Z");
const TEXT = "The 9:03 departure on route 41 is cancelled";

type Copy = GenericAlert & { readonly affectedStations: readonly string[] };

const copy = (stopId: string, overrides: Partial<GenericAlert> = {}): Copy => ({
  id: `entity-${stopId}`,
  title: TEXT,
  startsAt: NOW - 60_000,
  endsAt: NOW + 3_600_000,
  routeIds: ["41"],
  tripIds: ["t1"],
  tripScoped: true,
  targets: [{ routeId: "41", stopId }],
  effect: "NO_SERVICE",
  cause: "TECHNICAL_PROBLEM",
  updatedAt: NOW,
  ...overrides,
  affectedStations: [stopId],
});

const fold = (alerts: readonly GenericAlert[]) =>
  foldTripStopCopies(alerts, { severityOf: () => "degraded", stationStopIds: new Set() });

describe("folding a notice repeated per stop", () => {
  it("lists every stop, target and published ID once", () => {
    const folded = fold([copy("1477"), copy("A"), copy("B")]);

    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({
      title: TEXT,
      tripIds: ["t1"],
      tripScoped: true,
      routeIds: ["41"],
      affectedStations: ["1477", "A", "B"],
      targets: [
        { routeId: "41", stopId: "1477" },
        { routeId: "41", stopId: "A" },
        { routeId: "41", stopId: "B" },
      ],
      copyIds: ["entity-1477", "entity-A", "entity-B"],
    });
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["could rate severe", { tripIds: ["t1", "t2", "t3"] }],
  ])("leaves copies as published when the notice %s", (_reason, shape) => {
    const copies = [copy("A", shape), copy("B", shape)];

    expect(fold(copies)).toEqual(copies);
  });

  it("leaves copies apart while a wider notice names the same trips", () => {
    const wider: GenericAlert = { ...copy("A"), id: "wider", tripScoped: undefined };
    const published = [copy("A"), copy("B"), wider];

    expect(fold(published)).toEqual(published);
  });

  it("keeps one ID across languages and for a notice publishing no start", () => {
    const read = (title: string, at: number) =>
      fold(
        ["A", "B"].map((stopId) =>
          copy(stopId, {
            title,
            startsAt: at,
            endsAt: undefined,
            updatedAt: at,
            sourceTranslations: [
              { field: "title", text: TEXT, language: "en" },
              { field: "title", text: "Départ annulé", language: "fr" },
            ],
          }),
        ),
      ).map(({ id }) => id);

    expect(read("Départ annulé", NOW + 60_000)).toEqual(read(TEXT, NOW));
  });
});

const entity = (
  id: string,
  stopId: string | undefined,
  { headline = TEXT, tripId = "t1" as string | null, routeId = "41", effect = 1 } = {},
) =>
  encodeAlertEntity({
    id,
    effect,
    headline,
    startSec: NOW / 1000 - 60,
    selectors: [{ routeId, tripId: tripId ?? undefined, stopId }],
  });

const read = (
  entities: readonly Uint8Array[],
  at = NOW,
  options: Partial<Parameters<typeof fetchAgencyAlerts>[0]> = {},
) =>
  fetchAgencyAlerts({
    agencyId: "sample",
    sources: [{ type: "gtfs-rt", url: "https://transit.example.test/alerts" }],
    fetch: async () => new Response(new Uint8Array(encodeFeed(at / 1000, [...entities]))),
    now: () => at,
    timeZone: "UTC",
    stationIndex: [
      {
        id: "central",
        schematicId: "central" as never,
        name: "Central",
        platformIds: ["C1", "C2"],
        lines: ["41"],
      } as never,
    ],
    ...options,
  });

const rider: PushSubscriptionRecord = {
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
};

describe("a folded notice after interpretation", () => {
  it("stays about its trip, reaches each stop's riders and hides its copies from pages", async () => {
    const snapshot = await Effect.runPromise(read([entity("a", "1477"), entity("b", "C1")]));

    expect(snapshot.alerts).toHaveLength(1);
    const alert = snapshot.alerts[0] as AgencyAlert;
    expect(alert).toMatchObject({
      scope: "trip",
      severity: "degraded",
      affectedRouteIds: ["41"],
      affectedStations: [
        { stationName: "1477", unresolvedStopId: true },
        { stationName: "Central" },
      ],
      copyIds: ["a", "b"],
    });
    const stationRider = {
      ...rider,
      favouriteSurfaceRoutes: [],
      favouriteStations: [{ agencyId: "sample", stationName: "Central" }],
    } as PushSubscriptionRecord;
    expect(doesAlertMatchSubscription(alert, rider, "sample").matches).toBe(true);
    expect(doesAlertMatchSubscription(alert, stationRider, "sample").matches).toBe(true);
    expect(toWireSnapshot(snapshot).alerts[0]).not.toHaveProperty("copyIds");
  });

  it("never rates milder than one of its copies", async () => {
    // One platform of two reads as a partial closure; both together would read as normal.
    const quiet = { headline: "The 9:03 bus on route 41 leaves from the street", effect: 7 };
    const snapshot = await Effect.runPromise(
      read([entity("a", "C1", quiet), entity("b", "C2", quiet)]),
    );

    expect(snapshot.alerts.map(({ severity }) => severity)).toContain("degraded");
  });
});

/** What the rider receives as each read, ten minutes apart, is evaluated. */
function deliver(reads: readonly (readonly Uint8Array[])[]) {
  let pushed: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (_subscription, payload) => {
      pushed.push(payload.title.startsWith("🚨") ? `alert ${payload.data?.alertId}` : "clear");
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription(rider);
      const ticks: string[][] = [];
      for (const [index, entities] of reads.entries()) {
        const at = NOW + index * 600_000;
        yield* evaluator.evaluateAndDispatch(yield* read(entities, at), at);
        ticks.push(pushed);
        pushed = [];
      }
      return ticks;
    }).pipe(
      Effect.provide(
        Layer.merge(
          dependencies,
          createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
        ),
      ),
    ),
  );
}

describe("pushes beside a folded notice", () => {
  const closure = (id: string) =>
    entity(id, undefined, { headline: "No service on route 41", tripId: null });
  // More copies than a delivery row can record.
  const copies = Array.from({ length: 40 }, (_, index) => entity(`copy-${index}`, `S${index}`));

  it("sends nothing for the notice itself, and still pushes and clears a closure", async () => {
    expect(
      await deliver([
        copies,
        [...copies].reverse(),
        [...copies.slice(1), closure("closed")],
        [...copies, closure("closed")],
        copies,
      ]),
    ).toEqual([[], [], ["alert closed"], [], ["clear"]]);
  });
});
