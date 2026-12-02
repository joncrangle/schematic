vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert, SchematicStationId } from "~/agencies/types";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";
import {
  createNodeSqliteBinding,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
  resetSchedulerForTests,
} from "~/services/notifications/ProductionScheduler";

const { notificationDb } = vi.hoisted(() => ({
  notificationDb: { current: undefined as D1DatabaseBinding | undefined },
}));
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: (
      options: Parameters<typeof actual.createLiveNotificationsRepositoryLayer>[0],
    ) =>
      Layer.succeed(
        actual.SubscriptionRepository,
        actual.makeD1SubscriptionRepositoryService(notificationDb.current!, {
          fallbackTimezone: "UTC",
          queryBudget: options?.queryBudget,
        }),
      ),
  };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLevel: () => "none" },
}));
const DatabaseSync = await loadDatabaseSync();
const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
afterEach(async () => {
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notificationDb.current = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const BASE = Date.parse("2026-10-14T12:00:00Z");
const schematic = makeStationSchematic(["Elm Street"], "1");

const suspension: AgencyAlert = {
  id: "closure",
  title: "Line 1 suspended",
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
};
/** Closes the Elm Street card for riders who follow only the station, not the line. */
const lift: AgencyAlert = {
  ...suspension,
  id: "lift",
  title: "Elm Street elevator closed",
  copyStationScopes: [
    {
      station: { stationId: "elm-street" as SchematicStationId, stationName: "Elm Street" },
      routeIds: ["1"],
      equipmentTitle: true,
    },
  ],
};

const rider = (
  id: string,
  favourites: Partial<PushSubscriptionRecord>,
  window: { start: string; end: string } = { start: "00:00", end: "23:59" },
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  ...favourites,
  commuteSchedules: [
    { id: "window", label: "Window", enabled: true, days: [0, 1, 2, 3, 4, 5, 6], ...window },
  ],
  timezone: "UTC",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const numbered = (count: number, name: string) =>
  Array.from({ length: count }, (_, index) => `${name}-${String(index).padStart(2, "0")}`);
const stationRiders = (count: number, window?: { start: string; end: string }) =>
  numbered(count, "station").map((id) =>
    rider(id, { favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }] }, window),
  );
// The line notice names no station and the elevator notice is on the line, so a line rider
// is matched the usual way.
const lineRider = rider("zz-line", { favouriteLines: [{ agencyId: "beta", lineId: "1" }] });

describe.skipIf(!DatabaseSync)("station-title pushes within a Workers query budget", () => {
  /** Runs scheduled ticks over fixed reads and returns every push each tick sent. */
  async function run(
    reads: (tick: number) => Readonly<Record<string, readonly AgencyAlert[]>>,
    subscribers: readonly PushSubscriptionRecord[],
    ticks: number,
    /** Station pushes already accepted, each owing an all-clear. */
    delivered: readonly string[] = [],
  ) {
    // A second run must wrap the real runtime, not the previous run's stub.
    vi.restoreAllMocks();
    await resetSchedulerForTests();
    dangerouslyResetProviders();
    let tick = 0;
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "fictional-public",
      VAPID_PRIVATE_KEY: "fictional-private",
    });
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    for (const id of ["alpha", "beta"])
      dangerouslyRegisterProvider(
        makeTestProvider(
          {
            id,
            alerts: [
              { type: "json", parser: "generic-alert-feed", url: `https://example.test/${id}` },
            ],
          },
          schematic,
        ),
      );
    const runtimeModule = await import("~/services/AgencyRuntime");
    const createRuntime = runtimeModule.createAgencyRuntime;
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async () => ({
        agencyId: provider.manifest.id,
        generatedAt: 0,
        freshness: "live",
        alerts: reads(tick)[provider.manifest.id] ?? [],
      }),
    }));
    const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService, incidentKeyForAlert } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
    const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
    for (const subscription of subscribers)
      await Effect.runPromise(repository.upsertSubscription(subscription));
    for (const subscriptionId of delivered)
      await Effect.runPromise(
        repository.recordDelivery({
          id: `seed-${subscriptionId}`,
          agencyId: "alpha",
          alertId: "title:lift",
          incidentKey: `${incidentKeyForAlert("alpha", lift)}-title`,
          subscriptionId,
          lineId: "1",
          status: "active_sent",
          deliveredAt: BASE,
        }),
      );
    notificationDb.current = db;
    let sent: string[] = [];
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(SubscriptionRepository, repository),
                createMockVapidClient(async (subscription, payload) => {
                  sent.push(`${subscription.id} ${payload.data!.alertId}`);
                  return { success: true, statusCode: 201, expired: false };
                }),
              ),
            ),
          ),
        ),
      ),
    );
    vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockReturnValue(
      Effect.succeed({ evaluator }),
    );
    vi.spyOn(Date, "now").mockImplementation(() => BASE + tick * 60_000);
    const sends: string[][] = [];
    for (; tick < ticks; tick += 1) {
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      });
      sends.push(sent.splice(0).sort());
    }
    return sends;
  }

  const lineSends = (sends: readonly string[][]) =>
    sends.map((tick) => tick.filter((push) => push.startsWith(lineRider.id)));

  it("pushes a later agency's suspension while an earlier one has station pushes pending", async () => {
    const sends = await run(
      () => ({ alpha: [lift], beta: [suspension] }),
      [...stationRiders(20), lineRider],
      6,
    );

    expect(lineSends(sends)[0]).toEqual(["zz-line closure"]);
    expect(new Set(sends.flat().filter((push) => push.endsWith(" lift"))).size).toBe(20);
  });

  it("pushes it while an earlier agency has station all-clears pending", async () => {
    const riders = stationRiders(20);

    const sends = await run(
      () => ({ alpha: [], beta: [suspension] }),
      [...riders, lineRider],
      6,
      riders.map(({ id }) => id),
    );

    expect(lineSends(sends)[0]).toEqual(["zz-line closure"]);
    expect(new Set(sends.flat().filter((push) => push.endsWith(" lift"))).size).toBe(20);
  });

  it("gives a rider with only station rows no place ahead of a due recipient", async () => {
    // The commute window of every seeded station rider is closed at the tick.
    const riders = stationRiders(50, { start: "01:00", end: "02:00" });

    const sends = await run(
      () => ({ alpha: [], beta: [suspension] }),
      [...riders, lineRider],
      1,
      riders.map(({ id }) => id),
    );

    expect(sends).toEqual([["zz-line closure"]]);
  });
});
