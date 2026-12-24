import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyProvider, AgencySnapshot } from "~/agencies/types";
import { AgencyTaskRunner, type AgencyTaskStack } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import {
  SubscriptionRepository,
  createMemorySubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";

const resolveBinding = vi.hoisted(() => vi.fn(async () => Promise.reject(new Error("no binding"))));
vi.mock("~/infrastructure/storage/RuntimeBindings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/infrastructure/storage/RuntimeBindings")>()),
  resolveRuntimeBinding: resolveBinding,
}));

function provider(id: string, snapshot = true): AgencyProvider {
  return {
    manifest: { id } as AgencyProvider["manifest"],
    staticTopology: {},
    ...(snapshot
      ? {
          snapshot: {
            get: vi.fn(async () => ({
              agencyId: id,
              generatedAt: 0,
              freshness: "live" as const,
              alerts: [],
            })),
          },
        }
      : {}),
  } as AgencyProvider;
}

const summary = {
  activeAlertsEvaluated: 0,
  subscriptionsChecked: 0,
  activePushesSent: 0,
  clearedPushesSent: 0,
  expiredSubscriptionsPruned: 0,
  rejectedSubscriptionsPruned: 0,
};

function stack(): AgencyTaskStack {
  return {
    evaluator: {
      getRequiredLocales: (_agencyId: string) => Effect.succeed(["en-CA"] as const),
      evaluateAndDispatch: () => Effect.succeed(summary),
    },
  };
}

describe("AgencyTaskRunner public seams", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares concurrent layer builds and evicts a rejected build", async () => {
    const agency = provider("alpha");
    let attempts = 0;
    const buildStack = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary build failure");
      return stack();
    });
    const runner = new AgencyTaskRunner({
      providers: () => [agency],
      buildStack,
      getVapidConfig: () => ({
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:test",
      }),
    });

    const first = runner.getEvaluationStack(agency);
    expect(runner.getEvaluationStack(agency)).toBe(first);
    await expect(first).rejects.toThrow("temporary build failure");

    await expect(runner.getEvaluationStack(agency)).resolves.toBeDefined();
    expect(buildStack).toHaveBeenCalledTimes(2);
  });

  it("rotates provider starts between bounded jobs without losing agencies", async () => {
    const agencies = [provider("alpha"), provider("beta"), provider("gamma")];
    const runner = new AgencyTaskRunner({ providers: () => agencies });
    const order: string[] = [];
    await runner.runJob({
      name: "bounded",
      cron: "* * * * *",
      onAggregate: "propagate",
      providerOffset: 1,
      run: (agency) =>
        Effect.sync(() => {
          order.push(agency.manifest.id);
        }),
    });
    expect(order).toEqual(["beta", "gamma", "alpha"]);
  });

  it("runs descriptor providers with concurrency one by default and aggregates failures", async () => {
    const providers = [provider("first"), provider("second"), provider("third")];
    let active = 0;
    let peak = 0;
    const runner = new AgencyTaskRunner({ providers: () => providers });

    const result = await runner.runJob({
      name: "test-job",
      cron: "test",
      onAggregate: "swallow+debug",
      run: (current) =>
        Effect.promise(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active -= 1;
          if (current.manifest.id === "second") throw new Error("second failed");
        }),
    });

    expect(peak).toBe(1);
    expect(result.failedIds).toEqual(["second"]);
  });

  it("places the agency's stations so a closed one holds its line's all-clear", async () => {
    const now = Date.now();
    const agency = makeTestProvider({}, makeStationSchematic(["Sample Quay"], "R2"));
    const titles: string[] = [];
    const repository = createMemorySubscriptionRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_subscription, payload) => {
        titles.push(payload.title);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SubscriptionRepository).upsertSubscription({
          id: "sub",
          endpoint: "https://push.example.com/sub",
          p256dh: "key",
          auth: "auth",
          favouriteLines: [{ agencyId: "sample", lineId: "R2" }],
          favouriteStations: [],
          favouriteSurfaceRoutes: [],
          commuteSchedules: [
            {
              id: "always",
              label: "Always",
              enabled: true,
              days: [0, 1, 2, 3, 4, 5, 6],
              start: "00:00",
              end: "23:59",
            },
          ],
          timezone: "UTC",
          createdAt: now,
          updatedAt: now,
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
    const runner = new AgencyTaskRunner({
      buildStack: async () => ({ evaluator }),
      vapidConfig: () => ({ publicKey: "public", privateKey: "private", subject: "mailto:test" }),
    });
    const evaluate = (alerts: readonly ReturnType<typeof makeAgencyAlert>[]) =>
      runner.evaluateSnapshot(agency, {
        agencyId: "sample",
        generatedAt: now,
        freshness: "live",
        alerts,
      });

    await evaluate([
      makeAgencyAlert({ severity: "severe", affectedLineIds: ["R2"], startsAt: now - 1_000 }),
    ]);
    await evaluate([
      makeAgencyAlert({
        id: "quay",
        title: "Stop closed",
        severity: "severe",
        scope: "station",
        affectedLineIds: undefined,
        affectedRouteIds: undefined,
        affectedStations: [{ stationId: "sample-quay", stationName: "Sample Quay" }],
        startsAt: now - 1_000,
      }),
    ]);

    expect(titles).toHaveLength(1);
  });

  describe("push text names the agency", () => {
    const metro = (id: string, shortName: string, serviceArea: string) =>
      makeTestProvider({ id, name: `${id} Transit`, shortName, serviceArea });
    const agencies = [
      metro("omaha", "Metro", "Omaha"),
      metro("seattle", "METRO", "Seattle and King County, Washington"),
      metro("columbus-oh", "COTA", "Columbus, Ohio"),
      metro("columbus-ga", "Cota", "Columbus, Georgia"),
      metro("solo", "Solo", "Elsewhere, Ohio"),
    ];

    async function harness(followed: readonly string[], locale?: PushSubscriptionRecord["locale"]) {
      const now = Date.now();
      const pushes: PushPayload[] = [];
      const dependencies = Layer.merge(
        createMemorySubscriptionRepository(),
        createMockVapidClient(async (_subscription, payload) => {
          pushes.push(payload);
          return { success: true, statusCode: 201, expired: false };
        }),
      );
      const evaluator = await Effect.runPromise(
        Effect.gen(function* () {
          yield* (yield* SubscriptionRepository).upsertSubscription({
            id: "sub",
            endpoint: "https://push.example.com/sub",
            p256dh: "key",
            auth: "auth",
            locale,
            favouriteLines: followed.map((agencyId) => ({ agencyId, lineId: "2" })),
            favouriteStations: [],
            favouriteSurfaceRoutes: [],
            commuteSchedules: [
              {
                id: "always",
                label: "Always",
                enabled: true,
                days: [0, 1, 2, 3, 4, 5, 6],
                start: "00:00",
                end: "23:59",
              },
            ],
            timezone: "UTC",
            createdAt: now,
            updatedAt: now,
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
      const runner = new AgencyTaskRunner({
        providers: () => agencies,
        buildStack: async () => ({ evaluator }),
        vapidConfig: () => ({ publicKey: "public", privateKey: "private", subject: "mailto:test" }),
      });
      const snapshot = (agencyId: string, alerts: AgencySnapshot["alerts"]): AgencySnapshot => ({
        agencyId,
        generatedAt: now,
        freshness: "live",
        alerts,
      });
      return {
        pushes,
        read: (agencyId: string, alerts: AgencySnapshot["alerts"]) =>
          runner.evaluateSnapshot(
            agencies.find(({ manifest }) => manifest.id === agencyId)!,
            snapshot(agencyId, alerts),
            { locale },
          ),
        /** An evaluation by a build whose text named no agency. */
        readBefore: (agencyId: string, alerts: AgencySnapshot["alerts"]) =>
          Effect.runPromise(evaluator.evaluateAndDispatch(snapshot(agencyId, alerts), now)),
      };
    }

    const lineNotice = makeAgencyAlert({
      severity: "severe",
      scope: "line",
      affectedLineIds: ["2"],
      title: "No service at Main St",
      description: "Use shuttle buses.",
    });
    const networkNotice = makeAgencyAlert({
      id: "storm",
      kind: "suspension",
      severity: "severe",
      scope: "network",
      title: "All service suspended",
      description: "Severe weather.",
    });

    it("without pushing again or stranding the notification an earlier build sent", async () => {
      const { pushes, read, readBefore } = await harness(["solo"]);
      await readBefore("solo", [lineNotice, networkNotice]);
      const sentBefore = pushes.splice(0);
      expect(sentBefore.map(({ body }) => body).sort()).toEqual([
        "Severe weather.",
        "Use shuttle buses.",
      ]);

      await read("solo", [lineNotice, networkNotice]);
      expect(pushes).toEqual([]);

      await read("solo", []);
      expect(pushes.map(({ tag }) => tag).sort()).toEqual(sentBefore.map(({ tag }) => tag).sort());
      expect(pushes.map(({ title, body }) => `${title} / ${body}`).sort()).toEqual([
        "✅ Service Resumed: Line 2 / Solo · Normal service has resumed on Line 2.",
        "✅ Service Resumed: Transit service / Solo · Normal service has resumed on Transit service.",
      ]);
    });

    it("beside the line, or in the title when no line is named", async () => {
      const { pushes, read } = await harness(["solo"], "fr-CA");
      await read("solo", [lineNotice, networkNotice]);
      expect(pushes.map(({ title, body }) => `${title} / ${body}`).sort()).toEqual([
        "🚨 Ligne 2 : No service at Main St / Solo · Use shuttle buses.",
        "🚨 Solo : All service suspended / Severe weather.",
      ]);
    });

    it.each([
      { followed: ["omaha"], name: "Metro" },
      { followed: ["omaha", "seattle"], name: "Metro (Omaha)" },
      { followed: ["seattle", "omaha"], name: "METRO (Seattle and King County)" },
      { followed: ["columbus-oh", "columbus-ga"], name: "COTA (Columbus, Ohio)" },
      { followed: ["omaha", "withdrawn"], name: "Metro" },
    ])("as $name to a rider following $followed", async ({ followed, name }) => {
      const { pushes, read } = await harness(followed);
      await read(followed[0]!, [lineNotice]);
      expect(pushes.map(({ body }) => body)).toEqual([`${name} · Use shuttle buses.`]);
    });
  });

  it("debounces repeated credential rejection invalidations across scheduler ticks", async () => {
    vi.useFakeTimers();
    const alpha = provider("alpha");
    const beta = provider("beta");
    const callbacks = new Map<string, () => void>();
    let builds = 0;
    const runner = new AgencyTaskRunner({
      providers: () => [alpha, beta],
      getVapidConfig: () => ({
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:test",
      }),
      buildStack: vi.fn(async (agency, onUnauthorized) => {
        builds += 1;
        callbacks.set(agency.manifest.id, onUnauthorized);
        return stack();
      }),
    });

    await runner.getEvaluationStack(alpha);
    await runner.getEvaluationStack(beta);
    callbacks.get("alpha")!();
    await runner.getEvaluationStack(alpha);
    callbacks.get("beta")!();
    vi.setSystemTime(Date.now() + 4 * 60_000);
    callbacks.get("alpha")!();
    await runner.getEvaluationStack(alpha);

    expect(builds).toBe(3);

    vi.setSystemTime(Date.now() + 60_000);
    callbacks.get("alpha")!();
    await runner.getEvaluationStack(alpha);
    expect(builds).toBe(4);
  });

  it.each([
    ["a drawn line", "90001", "Harbour Line"],
    ["no drawn line", "90002", "Route 90002"],
  ])("names a recovery for %s without a transit database read", async (_label, routeId, name) => {
    resolveBinding.mockClear();
    const now = Date.now();
    const schematic = makeStationSchematic(["Elm", "Oak"], "EX");
    const agency = makeTestProvider(
      { id: "sample", alertInterpretation: { routeLineMap: { "90001": "EX" } } },
      { ...schematic, lines: schematic.lines.map((line) => ({ ...line, name: "Harbour Line" })) },
    );
    const titles: string[] = [];
    const subscription: PushSubscriptionRecord = {
      id: "sub",
      endpoint: "https://push.example.com/sub",
      p256dh: "key",
      auth: "auth",
      favouriteLines: [],
      favouriteStations: [],
      favouriteSurfaceRoutes: [{ agencyId: "sample", routeId }],
      commuteSchedules: [
        {
          id: "always",
          label: "Always",
          enabled: true,
          days: [0, 1, 2, 3, 4, 5, 6],
          start: "00:00",
          end: "23:59",
        },
      ],
      timezone: "UTC",
      createdAt: now,
      updatedAt: now,
    };
    const repository = createMemorySubscriptionRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_subscription, payload) => {
        titles.push(payload.title);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const evaluator = await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SubscriptionRepository).upsertSubscription(subscription);
        return yield* AlertEvaluatorService;
      }).pipe(
        Effect.provide(
          Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
            Layer.provide(dependencies),
          ),
        ),
      ),
    );
    const runner = new AgencyTaskRunner({
      buildStack: async () => ({ evaluator }),
      vapidConfig: () => ({ publicKey: "public", privateKey: "private", subject: "mailto:test" }),
    });
    const snapshot = {
      agencyId: "sample",
      generatedAt: now,
      freshness: "live" as const,
      alerts: [
        makeAgencyAlert({
          severity: "severe",
          affectedRouteIds: [routeId],
          startsAt: now - 1_000,
        }),
      ],
    };
    await runner.evaluateSnapshot(agency, snapshot);
    await runner.evaluateSnapshot(agency, { ...snapshot, alerts: [] });

    expect(titles).toHaveLength(2);
    expect(titles[1]).toContain(name);
    expect(resolveBinding).not.toHaveBeenCalled();
  });
});
