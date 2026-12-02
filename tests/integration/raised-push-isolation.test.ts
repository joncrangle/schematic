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

// Not at a quarter hour, where the slow cron shares the tick and no deferred send starts.
const BASE = Date.parse("2026-10-14T12:01:00Z");
const schematic = makeStationSchematic(["Elm Street"], "1");

const notice = (id: string, scope: AgencyAlert["scope"], lineId: string): AgencyAlert => ({
  id,
  title: `Service cancelled ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope,
  affectedLineIds: [lineId],
  startsAt: 0,
  updatedAt: 0,
});
/** Closes the Elm Street card for riders who follow only the station. */
const lift: AgencyAlert = {
  ...notice("lift", "line", "1"),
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
    {
      id: "window",
      label: "Window",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  timezone: "UTC",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

describe.skipIf(!DatabaseSync)(
  "a rule-raised row, a trip row, a debt and a station row in one run",
  () => {
    /** Runs scheduled ticks over successive reads; returns each tick's pushes and ledger rows. */
    async function run(reads: readonly (readonly AgencyAlert[])[]) {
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
      dangerouslyRegisterProvider(
        makeTestProvider(
          {
            id: "alpha",
            alerts: [
              { type: "json", parser: "generic-alert-feed", url: "https://example.test/alpha" },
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
          alerts: reads[tick] ?? [],
        }),
      }));
      const { SubscriptionRepository, makeD1SubscriptionRepositoryService } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
        await import("~/services/notifications/AlertEvaluatorService");
      const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
      const db = await createNodeSqliteBinding(":memory:", DatabaseSync!);
      const repository = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC" });
      // Follows lines 2, 3 and 4 but not 1, so the station notice, which sits on line 1, reaches
      // this rider by no usual push.
      await Effect.runPromise(
        repository.upsertSubscription(
          rider("lines", {
            favouriteLines: ["2", "3", "4", "5"].map((lineId) => ({ agencyId: "alpha", lineId })),
          }),
        ),
      );
      // Follows only the station, so only a station push reaches this rider.
      await Effect.runPromise(
        repository.upsertSubscription(
          rider("station", {
            favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
          }),
        ),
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
                    const kind = payload.title.startsWith("🚨") ? "push" : "clear";
                    const target = payload.data!.lineId ?? "-";
                    sent.push(`${subscription.id} ${kind} line ${target}`);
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
      const ledger: string[][] = [];
      for (; tick < reads.length; tick += 1) {
        await runEvaluationCycle({
          presenceTypes: FAST_ALERT_SOURCE_TYPES,
          onAggregate: "swallow+debug",
          scheduledTime: BASE + tick * 60_000,
        });
        sends.push(sent.splice(0));
        const rows = await Effect.runPromise(
          repository.getDeliveriesForSubscriptions("alpha", ["lines", "station"]),
        );
        ledger.push(
          rows
            .filter(({ status }) => status === "active_sent")
            .map(
              ({ subscriptionId, alertId, lineId }) =>
                `${subscriptionId} ${alertId.replace("\u001f", "~")} line ${lineId ?? "-"}`,
            )
            .sort(),
        );
      }
      return { sends, ledger };
    }

    const trips = (id: string, lineId: string) => notice(id, "trip", lineId);
    /** Severe only because a rule raised it. */
    const raised = (id: string, lineId: string): AgencyAlert => ({
      ...notice(id, "line", lineId),
      raisedFrom: "degraded",
    });
    const isDebt = (row: string) => row.includes("~");

    it("sends and clears each kind apart, the rule-raised one last", async () => {
      // The closure moves from line 3 to line 4, which leaves line 3's all-clear owed as a debt.
      const { sends } = await run([
        [notice("closure", "line", "3"), trips("trips", "2"), raised("raise", "5"), lift],
        [notice("closure", "line", "4"), trips("trips", "2"), raised("raise", "5"), lift],
        [],
        [],
      ]);

      expect(sends[0]).toEqual([
        "lines push line 3",
        "lines push line 2",
        "lines push line 5",
        "station push line 1",
      ]);
      expect(sends[1]).toEqual(["lines push line 4"]);
      expect([...sends[2]!].sort()).toEqual([
        "lines clear line 2",
        "lines clear line 3",
        "lines clear line 4",
        "lines clear line 5",
        "station clear line 1",
      ]);
      // Ordinary row, then the debt, then the trip-only and rule-raised rows, in that order.
      const at = (push: string) => sends[2]!.indexOf(push);
      expect(at("lines clear line 4")).toBeLessThan(at("lines clear line 3"));
      expect(at("lines clear line 2")).toBeLessThan(at("lines clear line 5"));
      expect(at("lines clear line 3")).toBeLessThan(at("lines clear line 5"));
      expect(sends[3]).toEqual([]);
    });

    it("neither pays, carries nor holds the others' rows on its own target", async () => {
      // Line 2 holds an ordinary closure that moves to line 3 and leaves a debt, a trips-only
      // row and a rule-raised row. Each ends alone, and each says so once.
      const { sends } = await run([
        [notice("closure", "line", "2"), trips("trips", "2"), raised("raise", "2")],
        [notice("closure", "line", "3"), trips("trips", "2"), raised("raise", "2")],
        [],
        [],
      ]);

      // One all-clear for each of the debt, the trip-only row and the rule-raised row.
      expect(sends[2]!.filter((push) => push === "lines clear line 2")).toHaveLength(3);
      expect(sends[2]!.filter((push) => push === "lines clear line 3")).toHaveLength(1);
      expect(sends[3]).toEqual([]);
    });

    it("lets a trips-only notice end while a rule-raised one stays, and then it", async () => {
      const { sends } = await run([
        [trips("trips", "2"), raised("raise", "2")],
        [raised("raise", "2")],
        [],
        [],
      ]);

      expect(sends[1]).toEqual(["lines clear line 2"]);
      expect(sends[2]).toEqual(["lines clear line 2"]);
      expect(sends[3]).toEqual([]);
    });

    it("lets a rule-raised notice end while a trips-only one stays, and then it", async () => {
      // The trips-only row still stands, which neither holds the all-clear nor takes its turn.
      const { sends } = await run([
        [trips("trips", "2"), raised("raise", "2")],
        [trips("trips", "2")],
        [],
        [],
      ]);

      expect(sends[1]).toEqual(["lines clear line 2"]);
      expect(sends[2]).toEqual(["lines clear line 2"]);
      expect(sends[3]).toEqual([]);
    });

    it("sends a rule-raised all-clear beside a trips-only notice with a trip on no known route", async () => {
      const unplaced: AgencyAlert = { ...trips("trips", "2"), unresolvedTrips: true };

      const { sends } = await run([[raised("raise", "2")], [unplaced], [unplaced], []]);

      expect(sends[1]).toContain("lines clear line 2");
    });

    it("leaves no debt when a rule-raised notice moves to another line under the same ID", async () => {
      const { sends, ledger } = await run([[raised("move", "2")], [raised("move", "3")], [], []]);

      expect(sends[1]).toEqual(["lines push line 3"]);
      // Only the line it stands on now has an all-clear owed.
      expect(sends[2]).toEqual(["lines clear line 3"]);
      expect(ledger.flat().some(isDebt)).toBe(false);
    });

    it("creates no debt when a push replaces a rule-raised row's notice ID", async () => {
      const { ledger } = await run([
        [raised("edit", "2")],
        // The same upstream ID, now an ordinary notice of line 3.
        [notice("edit", "line", "3"), raised("edit", "2")],
        [raised("edit", "2")],
        [],
      ]);

      expect(ledger[1]).toEqual(["lines edit line 3", "lines raised:edit line 2"]);
      expect(ledger.flat().some(isDebt)).toBe(false);
      expect(ledger[3]).toEqual([]);
    });
  },
);
