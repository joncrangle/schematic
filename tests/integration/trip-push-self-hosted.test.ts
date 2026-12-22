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
} from "~/services/notifications/AlertEvaluatorService";
import {
  resetSchedulerForTests,
  runEvaluationCycle,
  stopSelfHostedScheduler,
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

const notice = (id: string, scope: "trip" | "line", lineId = "1"): AgencyAlert => ({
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

const rider = (id: string): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: ["1", "2", "3"].map((lineId) => ({ agencyId: "fictional", lineId })),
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

/** A self-hosted scheduler whose trips-only sends can be left unanswered. */
async function selfHosted(riderCount: number) {
  clearServerEnvChannels(vapidVarNames);
  setGlobalEnvChannel({
    VAPID_PUBLIC_KEY: "fictional-public",
    VAPID_PRIVATE_KEY: "fictional-private",
  });
  dangerouslyRegisterProvider(
    makeTestProvider({
      id: "fictional",
      alerts: [{ type: "json", parser: "generic-alert-feed", url: "https://example.test/feed" }],
    }),
  );
  let alerts: readonly AgencyAlert[] = [];
  let now = BASE;
  const sent: string[] = [];
  const unanswered: (() => void)[] = [];
  let isHeld: (push: string) => boolean = () => false;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const runtimeModule = await import("~/services/AgencyRuntime");
  const createRuntime = runtimeModule.createAgencyRuntime;
  vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, options) => ({
    ...createRuntime(provider, options),
    hasSnapshot: true,
    getSnapshot: async () => ({
      agencyId: provider.manifest.id,
      generatedAt: now,
      freshness: "live",
      alerts: provider.manifest.id === "fictional" ? alerts : [],
    }),
  }));
  let isDown = false;
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => BASE }),
    createMockVapidClient(async (_subscription, payload) => {
      const prefix = payload.title.startsWith("🚨") ? "" : "clear ";
      const push = `${prefix}${payload.data!.alertId!}`;
      sent.push(push);
      if (isDown) throw new DOMException("The operation timed out.", "TimeoutError");
      if (payload.tag.endsWith("-t") && isHeld(push))
        await new Promise<void>((resolve) => unanswered.push(resolve));
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const evaluator = await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      for (let index = 0; index < riderCount; index += 1)
        yield* repository.upsertSubscription(rider(`rider-${index}`));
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
  return {
    sent,
    unanswered,
    /** Starts a tick without waiting for it, as the interval timer does. */
    tick: (minutes: number, listed: readonly AgencyAlert[]) => {
      now = BASE + minutes * 60_000;
      alerts = listed;
      return runEvaluationCycle();
    },
    /** Leaves matching trips-only sends unanswered. */
    hold: (matches: (push: string) => boolean = () => true) => {
      isHeld = matches;
    },
    /** While down, no send of any kind is answered in time. */
    outage: (down: boolean) => {
      isDown = down;
    },
    answer: () => {
      isHeld = () => false;
      unanswered.splice(0).forEach((resolve) => resolve());
    },
    /** Lets everything already started finish. */
    settle: (ms = 100) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

describe("trips-only sends on a self-hosted scheduler", () => {
  it("leave the next tick free to send a route suspension to every rider", async () => {
    const f = await selfHosted(20);
    const trips = [1, 2, 3].map((index) => notice(`trips-${index}`, "trip"));
    f.hold();
    const first = f.tick(0, trips);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));
    // The cycle ends while the send is still waiting, so the next tick starts its own.
    await first;

    const second = f.tick(10, [...trips, notice("closure", "line")]);

    await vi.waitFor(() => expect(f.sent.filter((push) => push === "closure")).toHaveLength(20), {
      timeout: 10_000,
    });
    f.answer();
    await Promise.all([first, second]);
    await f.settle();
  }, 30_000);

  it("never send a queued all-clear once its notice is listed again", async () => {
    const f = await selfHosted(1);
    const earlier = notice("earlier", "trip");
    // On another line, so the first notice's all-clear queues behind this one's push.
    const later = notice("later", "trip", "2");
    await f.tick(0, [earlier]);
    await vi.waitFor(() => expect(f.sent).toEqual(["earlier"]));
    f.hold();
    const second = f.tick(1, [later]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));

    const third = f.tick(2, [earlier, later]);
    await f.settle();
    f.answer();
    await Promise.all([second, third]);
    await f.settle();

    expect(f.sent.filter((push) => push.startsWith("clear"))).toEqual([]);
  });

  it("say a line has resumed once, though a later send of that run is unanswered", async () => {
    const f = await selfHosted(1);
    await f.tick(0, [
      notice("first", "trip"),
      notice("second", "trip"),
      notice("other", "trip", "3"),
    ]);
    await vi.waitFor(() => expect(f.sent).toHaveLength(3));
    f.hold((push) => push === "clear other");
    const earlier = f.tick(1, []);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));

    // Soon enough that the unanswered send still holds its claim.
    const later = f.tick(1.2, []);
    await f.settle();
    f.answer();
    await Promise.all([earlier, later]);
    await f.settle();

    expect(f.sent.slice(3)).toEqual(["clear first", "clear other"]);
  });

  it.each([
    { outage: 15, listed: 10 },
    { outage: 31, listed: 20 },
  ])(
    "deliver a closure listed $listed minutes after $outage minutes without an answer",
    async ({ outage, listed }) => {
      const f = await selfHosted(1);
      const trips = notice("trips", "trip");
      f.outage(true);
      for (let minute = 0; minute < outage; minute += 1) {
        await f.tick(minute, [trips]);
        await f.settle(5);
      }
      // One trips-only attempt every other minute, however long it lasts.
      expect(f.sent).toHaveLength(Math.ceil(outage / 2));
      f.outage(false);
      f.sent.length = 0;

      const delivered: number[] = [];
      for (let minute = outage; minute < outage + listed; minute += 1) {
        await f.tick(minute, [trips, notice("closure", "line")]);
        await f.settle(5);
        if (f.sent.includes("closure")) delivered.push(minute);
      }

      expect(delivered[0]).toBe(outage);
      expect(f.sent.filter((push) => push === "closure")).toHaveLength(1);
    },
  );

  it("send nothing further once the scheduler stops", async () => {
    const f = await selfHosted(1);
    f.hold();
    // Stopping interrupts a check that is still running, which rejects its tick.
    const run = Promise.allSettled([
      f.tick(0, [notice("first", "trip"), notice("second", "trip", "2")]),
    ]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));

    await stopSelfHostedScheduler();
    f.answer();
    await run;
    await f.settle();

    expect(f.sent).toEqual(["first"]);
  });

  it("send a queued all-clear once the send ahead of it is answered", async () => {
    const f = await selfHosted(1);
    await f.tick(0, [notice("earlier", "trip")]);
    await vi.waitFor(() => expect(f.sent).toEqual(["earlier"]));
    f.hold();
    const second = f.tick(1, [notice("later", "trip", "2")]);
    await vi.waitFor(() => expect(f.unanswered).toHaveLength(1));
    f.answer();
    await second;

    await vi.waitFor(() => expect(f.sent).toEqual(["earlier", "later", "clear earlier"]));
  });
});
