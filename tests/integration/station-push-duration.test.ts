vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert, SchematicStationId } from "~/agencies/types";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { createMemoryD1 } from "../helpers/memoryD1";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "../helpers/env-channels";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import type { SubscriptionRepositoryService } from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  ALERT_EVALUATION_CRON,
  FAST_ALERT_SOURCE_TYPES,
  SLOW_ALERT_EVALUATION_CRON,
  handleScheduledEvent,
  runEvaluationCycle,
  resetSchedulerForTests,
} from "~/services/notifications/ProductionScheduler";

const { notifications } = vi.hoisted(() => ({
  notifications: { current: undefined as SubscriptionRepositoryService | undefined },
}));
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: () =>
      Layer.sync(actual.SubscriptionRepository, () => notifications.current!),
  };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLevel: () => "none" },
}));
const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);
afterEach(async () => {
  vi.useRealTimers();
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notifications.current = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const SECOND = 1_000;
const MINUTE = 60_000;
const SEND_TIMEOUT = 10_000;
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
      id: "all-day",
      label: "All day",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  timezone: "UTC",
  createdAt: BASE,
  updatedAt: BASE,
});

/**
 * Two Workers or self-hosted agencies under a fake clock. Twelve riders follow a station whose
 * push is never answered; one follows a line whose suspension is listed only while
 * \`isListed(elapsedMs)\` says so.
 */
async function arrange(
  hosting: "Workers" | "self-hosted",
  { feedMs, isListed }: { feedMs: number; isListed: (elapsedMs: number) => boolean },
) {
  vi.useFakeTimers({ now: BASE, toFake: ["Date", "setTimeout", "clearTimeout"] });
  clearServerEnvChannels(vapidVarNames);
  setGlobalEnvChannel({
    VAPID_PUBLIC_KEY: "fictional-public",
    VAPID_PRIVATE_KEY: "fictional-private",
  });
  if (hosting === "Workers") vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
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
    getSnapshot: async () => {
      await new Promise((resolve) => setTimeout(resolve, feedMs));
      return {
        agencyId: provider.manifest.id,
        generatedAt: Date.now(),
        freshness: "live" as const,
        alerts:
          provider.manifest.id === "alpha"
            ? [lift]
            : isListed(Date.now() - BASE)
              ? [suspension]
              : [],
      };
    },
  }));
  const storage = await import("~/infrastructure/storage/SubscriptionRepository");
  const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
    await import("~/services/notifications/AlertEvaluatorService");
  const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
  const repository = storage.makeD1SubscriptionRepositoryService(await createMemoryD1(), {
    fallbackTimezone: "UTC",
  });
  notifications.current = repository;
  const followers = Array.from({ length: 12 }, (_, index) =>
    rider(`station-${index}`, {
      favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
    }),
  );
  const lineRider = rider("zz-line", {
    favouriteLines: [{ agencyId: "beta", lineId: "1" }],
  });
  for (const subscription of [...followers, lineRider])
    await Effect.runPromise(repository.upsertSubscription(subscription));
  const unanswered: number[] = [];
  const accepted: { push: string; at: number }[] = [];
  const evaluator = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* AlertEvaluatorService;
    }).pipe(
      Effect.provide(
        createLiveAlertEvaluatorService().pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(storage.SubscriptionRepository, repository),
              createMockVapidClient(async (subscription, payload) => {
                if (!payload.tag!.endsWith("-title")) {
                  accepted.push({
                    push: `${subscription.id} ${payload.data!.alertId}`,
                    at: Date.now() - BASE,
                  });
                  return { success: true, statusCode: 201, expired: false };
                }
                unanswered.push((Date.now() - BASE) % MINUTE);
                await new Promise((resolve) => setTimeout(resolve, SEND_TIMEOUT));
                return { success: false, statusCode: 0, expired: false };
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
  return { accepted, unanswered };
}

describe.each(["Workers", "self-hosted"] as const)("unanswered station pushes (%s)", (hosting) => {
  it("end their run before the next tick, which sends a suspension listed only then", async () => {
    const { accepted, unanswered } = await arrange(hosting, {
      feedMs: 0,
      // The suspension is listed for the second tick alone.
      isListed: (elapsed) => elapsed >= MINUTE && elapsed < 2 * MINUTE,
    });
    const cycles: Promise<number>[] = [];
    for (let tick = 0; tick < 3; tick += 1) {
      const startedAt = Date.now();
      cycles.push(
        runEvaluationCycle({
          presenceTypes: FAST_ALERT_SOURCE_TYPES,
          onAggregate: "swallow+debug",
        }).then(() => Date.now() - startedAt),
      );
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const durations = await Promise.all(cycles);

    expect(accepted.map(({ push }) => push)).toContain("zz-line closure");
    expect(unanswered.length).toBeGreaterThan(3);
    expect(Math.max(...unanswered)).toBeLessThan(45_000);
    expect(Math.max(...durations)).toBeLessThan(MINUTE);
  });
});

describe("a station push at the run's cutoff", () => {
  it.each([
    { passes: "before its claim", cutoff: -1, claims: 0 },
    { passes: "while it is being claimed", cutoff: 1_000, claims: 1 },
  ])("is not sent when the cutoff passes $passes", async ({ cutoff, claims }) => {
    let now = BASE;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const storage = await import("~/infrastructure/storage/SubscriptionRepository");
    const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
      await import("~/services/notifications/AlertEvaluatorService");
    const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
    const memory = await Effect.runPromise(
      storage.SubscriptionRepository.pipe(
        Effect.provide(storage.createMemorySubscriptionRepository({ now: () => now })),
      ),
    );
    const claimed = vi.fn(memory.claimDelivery);
    const repository: SubscriptionRepositoryService = {
      ...memory,
      // A slow claim: the cutoff is a second away when it starts.
      claimDelivery: (claim) =>
        claimed(claim).pipe(Effect.tap(() => Effect.sync(() => (now += 2_000)))),
    };
    await Effect.runPromise(
      repository.upsertSubscription(
        rider("station", {
          favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
        }),
      ),
    );
    const send = vi.fn(async () => ({ success: true, statusCode: 201, expired: false }));

    await Effect.runPromise(
      Effect.gen(function* () {
        const evaluator = yield* AlertEvaluatorService;
        yield* evaluator.evaluateAndDispatch(
          { agencyId: "alpha", generatedAt: now, freshness: "live", alerts: [lift] },
          now,
          { stationNetwork: schematic, titleWorkCutoff: now + cutoff },
        );
      }).pipe(
        Effect.provide(
          createLiveAlertEvaluatorService().pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(storage.SubscriptionRepository, repository),
                createMockVapidClient(send),
              ),
            ),
          ),
        ),
      ),
    );

    expect(send).not.toHaveBeenCalled();
    expect(claimed).toHaveBeenCalledTimes(claims);
  });
});

describe("unanswered station pushes at a quarter-hour", () => {
  it.each(["fast first", "slow first"] as const)(
    "leave the lease to the other cron and the next tick, dispatched %s",
    async (order) => {
      const f = await arrange("Workers", {
        feedMs: SECOND,
        // A minute-long suspension that starts ten seconds into the quarter-hour.
        isListed: (elapsed) => elapsed >= 10 * SECOND && elapsed < 70 * SECOND,
      });
      const runs: Promise<unknown>[] = [];
      const fire = (cron: string) =>
        handleScheduledEvent(
          { cron, scheduledTime: Date.now() },
          {},
          {
            waitUntil: (run) => runs.push(run),
          },
        );

      for (const cron of order === "fast first"
        ? [ALERT_EVALUATION_CRON, SLOW_ALERT_EVALUATION_CRON]
        : [SLOW_ALERT_EVALUATION_CRON, ALERT_EVALUATION_CRON])
        fire(cron);
      await vi.advanceTimersByTimeAsync(MINUTE);
      fire(ALERT_EVALUATION_CRON);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await Promise.all(runs);

      // Read on the tick (a second per agency's feed), as `main` reads it.
      expect(f.accepted).toEqual([{ push: "zz-line closure", at: MINUTE + 2 * SECOND }]);
      expect(f.unanswered.length).toBeGreaterThan(3);
    },
  );
});
