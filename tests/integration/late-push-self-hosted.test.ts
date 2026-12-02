vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLevel: () => "none" },
}));
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  incidentKeyForAlert,
} from "~/services/notifications/AlertEvaluatorService";
import {
  resetSchedulerForTests,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";
import { makeTestProvider } from "../helpers/agency-fixtures";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";

const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
afterEach(async () => {
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  vi.restoreAllMocks();
});

const BASE = Date.parse("2026-10-14T12:00:00Z");

const notice = (id: string, severity: "severe" | "degraded"): AgencyAlert => ({
  id,
  title: `Service ${id}`,
  kind: severity === "severe" ? "suspension" : "delay",
  severity,
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
});

const rider = (id: string, agencyId: string): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: [{ agencyId, lineId: "1" }],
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
  timezone: "UTC",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

describe("late pushes on a self-hosted scheduler", () => {
  it("go out after every agency's current alerts", async () => {
    clearServerEnvChannels(vapidVarNames);
    setGlobalEnvChannel({
      VAPID_PUBLIC_KEY: "fictional-public",
      VAPID_PRIVATE_KEY: "fictional-private",
    });
    for (const id of ["alpha", "beta"])
      dangerouslyRegisterProvider(
        makeTestProvider({
          id,
          alerts: [
            { type: "json", parser: "generic-alert-feed", url: `https://example.test/${id}` },
          ],
        }),
      );
    const slow = notice("slow", "degraded");
    const feeds: Record<string, readonly AgencyAlert[]> = {
      alpha: [slow],
      beta: [notice("closure", "severe")],
    };
    vi.spyOn(Date, "now").mockImplementation(() => BASE);
    const runtimeModule = await import("~/services/AgencyRuntime");
    const createRuntime = runtimeModule.createAgencyRuntime;
    vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
      ...createRuntime(provider, options),
      hasSnapshot: true,
      getSnapshot: async () => ({
        agencyId: provider.manifest.id,
        generatedAt: BASE,
        freshness: "live",
        alerts: feeds[provider.manifest.id] ?? [],
      }),
    }));
    const sent: string[] = [];
    const dependencies = Layer.merge(
      createMemorySubscriptionRepository({ now: () => BASE }),
      createMockVapidClient(async (subscription, payload) => {
        sent.push(`${subscription.id} ${payload.data!.alertId}`);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* SubscriptionRepository;
        yield* repository.upsertSubscription(rider("alpha-rider", "alpha"));
        yield* repository.upsertSubscription(rider("beta-rider", "beta"));
        const incidentKey = incidentKeyForAlert("alpha", slow);
        yield* repository.recordDelivery({
          id: "owed",
          agencyId: "alpha",
          alertId: `owed:${incidentKey}:slow`,
          incidentKey,
          subscriptionId: "alpha-rider",
          lineId: "1",
          status: "push_owed",
          locale: "en-CA",
          deliveredAt: BASE - 60_000,
        });
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
            Layer.provide(dependencies),
          ),
        ),
      ),
    );
    vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockReturnValue(
      Effect.succeed({ evaluator }),
    );

    await runEvaluationCycle();

    // Registration order runs alpha first, yet its late push waits for beta's current alert.
    expect(sent).toEqual(["beta-rider closure", "alpha-rider slow"]);
  });
});
