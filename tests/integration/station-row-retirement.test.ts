vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert, AgencySnapshot, SchematicStationId } from "~/agencies/types";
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
  FAST_ALERT_SOURCE_TYPES,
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
  restoreEnvChannels();
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  notifications.current = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Behind the real clock, so subscription retention never prunes the fixture.
const BASE = Date.now() - 30 * DAY;
const schematic = makeStationSchematic(["Elm Street"], "1");

/** Closes the Elm Street card for a rider who follows only the station. */
const lift: AgencyAlert = {
  id: "lift",
  title: "Elm Street elevator closed",
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
  copyStationScopes: [
    {
      station: { stationId: "elm-street" as SchematicStationId, stationName: "Elm Street" },
      routeIds: ["1"],
      equipmentTitle: true,
    },
  ],
};

const everyDay = {
  id: "all-day",
  label: "All day",
  enabled: true,
  days: [0, 1, 2, 3, 4, 5, 6],
  start: "00:00",
  end: "23:59",
};
const follower: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://example.test/rider",
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: [],
  favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [everyDay],
  timezone: "UTC",
  createdAt: BASE,
  updatedAt: BASE,
};

interface Read {
  /** Minutes after the first read. */
  readonly at: number;
  readonly alerts: readonly AgencyAlert[];
  /** One source covers only part of the agency, so no read is ever complete. */
  readonly partial?: boolean;
  /** How the push service answers station sends, until it answers them all again. */
  readonly stationSend?: "503" | "429" | "503 with Retry-After" | "gone";
  /** The feed takes so long that the run is past the time it may start station work. */
  readonly slow?: boolean;
  /** The rider's saved preferences from this read on. */
  readonly saves?: Partial<PushSubscriptionRecord>;
}

/** Runs one scheduled Workers tick per read and returns the pushes each one sent. */
async function runWith(store: "memory" | "SQL", reads: readonly Read[]) {
  let index = 0;
  let elapsed = 0;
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
        alerts: [{ type: "json", parser: "generic-alert-feed", url: "https://example.test/alpha" }],
      },
      schematic,
    ),
  );
  const runtimeModule = await import("~/services/AgencyRuntime");
  const createRuntime = runtimeModule.createAgencyRuntime;
  vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
    ...createRuntime(provider, options),
    hasSnapshot: true,
    getSnapshot: async (): Promise<AgencySnapshot> => {
      if (reads[index]!.slow) elapsed = 50_000;
      return {
        agencyId: "alpha",
        generatedAt: Date.now(),
        ...(reads[index]!.partial
          ? { freshness: "stale", partialRead: true, partialCoverage: true }
          : { freshness: "live" }),
        alerts: reads[index]!.alerts,
      };
    },
  }));
  const storage = await import("~/infrastructure/storage/SubscriptionRepository");
  const { AlertEvaluatorService, createLiveAlertEvaluatorService } =
    await import("~/services/notifications/AlertEvaluatorService");
  const { createMockVapidClient } = await import("~/infrastructure/notifications/VapidClient");
  const repository =
    store === "SQL"
      ? storage.makeD1SubscriptionRepositoryService(await createMemoryD1(), {
          fallbackTimezone: "UTC",
        })
      : await Effect.runPromise(
          storage.SubscriptionRepository.pipe(
            Effect.provide(storage.createMemorySubscriptionRepository({ now: () => Date.now() })),
          ),
        );
  notifications.current = repository;
  let sent: string[] = [];
  const evaluator = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* AlertEvaluatorService;
    }).pipe(
      Effect.provide(
        createLiveAlertEvaluatorService().pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(storage.SubscriptionRepository, repository),
              createMockVapidClient(async (_subscription, payload) => {
                const isAlert = payload.data!.url!.startsWith("/?alert=");
                const answer = payload.tag!.endsWith("-title")
                  ? reads[index]!.stationSend
                  : undefined;
                if (answer === "gone") return { success: false, statusCode: 410, expired: true };
                if (answer === "503" || answer === "429")
                  return { success: false, statusCode: Number(answer), expired: false };
                if (answer === "503 with Retry-After")
                  return {
                    success: false,
                    statusCode: 503,
                    expired: false,
                    retryAfterAt: Date.now() + 10 * MINUTE,
                  };
                sent.push(isAlert ? `alert ${payload.data!.alertId}` : "clear");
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
  vi.spyOn(Date, "now").mockImplementation(() => BASE + (reads[index]?.at ?? 0) * MINUTE + elapsed);
  let preferences = follower;
  await Effect.runPromise(repository.upsertSubscription(preferences));
  const sends: string[][] = [];
  for (; index < reads.length; index += 1) {
    elapsed = 0;
    if (reads[index]!.saves !== undefined) {
      preferences = { ...preferences, ...reads[index]!.saves };
      await Effect.runPromise(repository.upsertSubscription(preferences));
    }
    await runEvaluationCycle({
      presenceTypes: FAST_ALERT_SOURCE_TYPES,
      onAggregate: "swallow+debug",
    });
    sends.push(sent.splice(0));
  }
  const rows = await Effect.runPromise(
    repository.getDeliveriesForSubscriptions("alpha", [follower.id]),
  );
  const subscribers = (await Effect.runPromise(repository.getActiveSubscriptions())).length;
  return { sends, outstanding: rows.length, subscribers };
}

describe.each(["memory", "SQL"] as const)("a station row nothing else reads (%s)", (store) => {
  const run = (reads: readonly Read[]) => runWith(store, reads);

  const quiet = (...minutes: number[]) =>
    minutes.map((at): Read => ({ at, alerts: [], partial: true }));

  it("retires after a long absence from partial reads, so the notice pushes again", async () => {
    const { sends } = await run([
      { at: 0, alerts: [lift], partial: true },
      ...quiet(1, 30, 70, 140, 600),
      { at: 24 * 60, alerts: [lift], partial: true },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], [], [], [], ["alert lift"]]);
  });

  it("retires a row left in the rider's earlier language", async () => {
    const { sends } = await run([
      { at: 0, alerts: [lift], partial: true },
      { at: 1, alerts: [], partial: true, saves: { locale: "fr-CA" } },
      ...quiet(30, 70, 140),
      { at: 24 * 60, alerts: [], partial: true, saves: { locale: "en-CA" } },
      { at: 24 * 60 + 1, alerts: [lift], partial: true },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], [], [], [], ["alert lift"]]);
  });

  it("stays while partial reads keep listing its notice", async () => {
    const listed = [1, 70, 140].map((at): Read => ({ at, alerts: [lift], partial: true }));

    const { sends, outstanding } = await run([{ at: 0, alerts: [lift], partial: true }, ...listed]);

    expect(sends).toEqual([["alert lift"], [], [], []]);
    expect(outstanding).toBe(1);
  });

  it("closes once its rider leaves every station there, so following again pushes", async () => {
    const { sends } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [lift], saves: { favouriteStations: [] } },
      { at: 2, alerts: [] },
      { at: 24 * 60, alerts: [], saves: { favouriteStations: follower.favouriteStations } },
      { at: 24 * 60 + 1, alerts: [lift] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], [], ["alert lift"]]);
  });

  it.each([
    { run: "past its cutoff", slow: true, left: 1 },
    { run: "inside it", slow: false, left: 0 },
  ])("leaves $left unfollowed rows after a run $run", async ({ slow, left }) => {
    // A line favourite elsewhere keeps the agency polled.
    const saves = {
      favouriteStations: [],
      favouriteLines: [{ agencyId: "alpha", lineId: "9" }],
    };

    const { outstanding } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], saves, slow },
    ]);

    expect(outstanding).toBe(left);
  });

  it("stays for a rider whose window is merely closed, and clears when it opens", async () => {
    const hour = (new Date(BASE).getUTCHours() + 12) % 23;
    const clock = (value: number) => `${String(value).padStart(2, "0")}:00`;
    const later = { ...everyDay, start: clock(hour), end: clock(hour + 1) };
    // The same time on a later day, moved into the window.
    const open = 9 * 24 * 60 + ((hour - new Date(BASE).getUTCHours() + 24) % 24) * 60 + 5;

    const { sends } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], saves: { commuteSchedules: [later] } },
      { at: 9 * 24 * 60, alerts: [] },
      { at: open - new Date(BASE).getUTCMinutes(), alerts: [] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], ["clear"]]);
  });

  it.each([
    { schedules: "no", commuteSchedules: [] },
    { schedules: "only disabled", commuteSchedules: [{ ...everyDay, enabled: false }] },
    { schedules: "dayless", commuteSchedules: [{ ...everyDay, days: [] }] },
  ])(
    "closes after eight days for a rider with $schedules schedules",
    async ({ commuteSchedules }) => {
      const never = { at: 1, alerts: [], saves: { commuteSchedules } };

      const early = await run([{ at: 0, alerts: [lift] }, never, { at: 7 * 24 * 60, alerts: [] }]);

      expect(early.outstanding).toBe(1);

      vi.restoreAllMocks();
      await resetSchedulerForTests();
      dangerouslyResetProviders();
      const { sends } = await run([
        { at: 0, alerts: [lift] },
        never,
        { at: 9 * 24 * 60, alerts: [] },
        { at: 9 * 24 * 60 + 1, alerts: [lift], saves: { commuteSchedules: [everyDay] } },
      ]);

      expect(sends).toEqual([["alert lift"], [], [], ["alert lift"]]);
    },
  );
});

describe.each(["memory", "SQL"] as const)("a rejected station send (%s)", (store) => {
  const closure: AgencyAlert = {
    ...lift,
    id: "closure",
    title: "Line 9 suspended",
    affectedLineIds: ["9"],
    copyStationScopes: undefined,
  };

  /** A rider who follows the station and line 9, so only the station push is extra. */
  const replay = (reads: readonly Read[]) =>
    runWith(store, [
      {
        ...reads[0]!,
        saves: { favouriteLines: [{ agencyId: "alpha", lineId: "9" }], ...reads[0]!.saves },
      },
      ...reads.slice(1),
    ]);

  it("holds that rider's station sends for two minutes, then tries again", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift], stationSend: "503" },
      { at: 1, alerts: [lift] },
      { at: 3, alerts: [lift] },
    ]);

    expect(sends).toEqual([[], [], ["alert lift"]]);
  });

  it.each(["503", "429"] as const)(
    "leaves the rider's next push alone after repeated %s answers",
    async (stationSend) => {
      const { sends } = await replay([
        { at: 0, alerts: [lift], stationSend },
        { at: 3, alerts: [lift], stationSend },
        { at: 4, alerts: [lift, closure] },
      ]);

      expect(sends).toEqual([[], [], ["alert closure"]]);
    },
  );

  it("treats a rejected station all-clear the same way", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], stationSend: "503" },
      { at: 3, alerts: [], stationSend: "503" },
      { at: 4, alerts: [closure] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], ["alert closure"]]);
  });

  it("delays the rider's other pushes when the push service sends a Retry-After", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift], stationSend: "503 with Retry-After" },
      { at: 1, alerts: [lift, closure] },
      { at: 11, alerts: [lift, closure] },
    ]);

    expect(sends).toEqual([[], [], ["alert closure", "alert lift"]]);
  });

  it("removes the subscription when the endpoint is gone", async () => {
    const { sends, subscribers } = await replay([
      { at: 0, alerts: [lift], stationSend: "gone" },
      { at: 5, alerts: [lift, closure] },
    ]);

    expect(sends).toEqual([[], []]);
    expect(subscribers).toBe(0);
  });
});
