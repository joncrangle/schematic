import { describe, expect, it, vi } from "vitest";
import { Effect, Layer, Schema } from "effect";
import {
  isScheduleActive,
  doesAlertMatchSubscription,
  createLiveAlertEvaluatorService,
  AlertEvaluatorService,
  incidentKeyForAlert,
} from "~/services/notifications/AlertEvaluatorService";
import type {
  AgencyAlert,
  AgencySnapshot,
  AlertSource,
  RouteIdNormalization,
} from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { deriveLineStatuses } from "~/domain/interpretSnapshot";
import type { CommuteSchedule } from "~/domain/preferences/UserPreferences";
import type {
  AlertDeliveryRecord,
  PushSubscriptionRecord,
  PushPayload,
} from "~/domain/notifications/types";
import {
  SubscriptionRepository,
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  SubscriptionStorageError,
} from "~/infrastructure/storage/SubscriptionRepository";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { createMemoryD1 } from "../helpers/memoryD1";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { logger } from "~/infrastructure/logging/logger";

// Fixtures date between August and October 2026; a fixed clock keeps retention from expiring them.
const memoryRepository = () =>
  createMemorySubscriptionRepository({ now: () => Date.parse("2026-09-15T12:00:00Z") });

describe("Commute Schedule Time Evaluation (isScheduleActive)", () => {
  const overnightSchedule: CommuteSchedule = {
    id: "night_shift",
    label: "Night Shift",
    enabled: true,
    days: [3],
    start: "22:00",
    end: "02:00",
  };

  it("overnight window before midnight", () => {
    const schedule = overnightSchedule;

    expect(
      isScheduleActive(schedule, "America/Toronto", new Date("2026-08-20T03:00:00Z").getTime()),
    ).toBe(true);
  });

  it.each([
    {
      label: "overnight window after midnight",
      schedule: overnightSchedule,
      now: "2026-08-20T05:30:00Z",
      expected: true,
    },
  ])("$label", ({ schedule, now, expected }) => {
    expect(isScheduleActive(schedule, "America/Toronto", new Date(now).getTime())).toBe(expected);
  });
});

describe("Alert Matching to Subscriptions (doesAlertMatchSubscription)", () => {
  const baseSub: PushSubscriptionRecord = {
    id: "sub_1",
    endpoint: "https://push.example.com/sub_1",
    p256dh: "key_p256dh",
    auth: "key_auth",
    favouriteLines: [
      { agencyId: "ttc", lineId: "1" },
      { agencyId: "ttc", lineId: "2" },
    ],
    favouriteStations: [
      { agencyId: "ttc", stationName: "Bloor-Yonge" },
      { agencyId: "ttc", stationName: "Union" },
    ],
    favouriteSurfaceRoutes: [
      { agencyId: "ttc", routeId: "504" },
      { agencyId: "ttc", routeId: "91" },
    ],
    commuteSchedules: [],
    timezone: "America/Toronto",
    createdAt: 1000,
    updatedAt: 1000,
  };

  const fixedNow = 1700000000000;

  it("scopes line favorites by agency when route numbers are reused", () => {
    const alert: AgencyAlert = {
      id: "kingston-line-number-2",
      kind: "suspension",
      affectedLineIds: ["2"],
      scope: "line",
      title: "Route 2 service suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const ttcLineTwoOnly = {
      ...baseSub,
      favouriteLines: [{ agencyId: "ttc", lineId: "2" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, ttcLineTwoOnly, "kingston").matches).toBe(false);
    expect(doesAlertMatchSubscription(alert, ttcLineTwoOnly, "ttc").matches).toBe(true);
  });

  it("matches a favourite station named in the title", () => {
    const alert: AgencyAlert = {
      id: "station-evidence",
      kind: "suspension",
      scope: "route",
      title: "Buses bypass Woodbine Station",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const subscription = {
      ...baseSub,
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName: "Woodbine" }],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, subscription, "metro").matches).toBe(true);
  });

  describe("a letters-only route id in notice text", () => {
    const fixedNow = 1700000000000;
    const reaches = (
      title: string,
      followed: string,
      attributedTo: readonly string[] | undefined,
      routeIdNormalization?: RouteIdNormalization,
    ) => {
      const alert: AgencyAlert = {
        id: "alert_text_route",
        kind: "suspension",
        severity: "severe",
        lifecycle: "active",
        affectedRouteIds: attributedTo,
        scope: "route",
        title,
        startsAt: fixedNow,
        updatedAt: fixedNow,
      };
      const rider = {
        ...baseSub,
        favouriteLines: [],
        favouriteStations: [],
        favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: followed }],
      };
      return doesAlertMatchSubscription(alert, rider, "fictional", routeIdNormalization).matches;
    };

    const declared: RouteIdNormalization = { caseSensitiveRouteIds: ["AT"] };

    it.each([
      ["Change at Orchard Station", ["9"], false],
      ["Routes 15 and AT detoured", ["15"], true],
    ])(
      'reaches a rider following a declared AT through "%s" (attributed %j): %s',
      (title, attributed, expected) => {
        expect(reaches(title, "AT", attributed, declared)).toBe(expected);
      },
    );

    it.each([
      ["Loop", "The Loop is closed"],
      ["EPX", "Delays on EPX"],
    ])(
      'still reaches a rider following %s through "%s" on a notice naming another route',
      (id, title) => {
        expect(reaches(title, id, ["9"])).toBe(true);
      },
    );
  });

  it("scopes station-name favorites by agency", () => {
    const alert: AgencyAlert = {
      id: "kingston-union",
      kind: "accessibility",
      scope: "network",
      title: "Union station elevator outage",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const ttcStationOnly = {
      ...baseSub,
      favouriteLines: [],
      favouriteStations: [{ agencyId: "ttc", stationName: "Union" }],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, ttcStationOnly, "kingston").matches).toBe(false);
    expect(doesAlertMatchSubscription(alert, ttcStationOnly, "ttc").matches).toBe(true);
  });

  it.each([
    { title: "No service at Woodbine Station", stationName: "Woodbine Station", expected: true },
  ])("uses station evidence for $title", ({ title, stationName, expected }) => {
    const alert: AgencyAlert = {
      id: "station-evidence",
      kind: "suspension",
      scope: "route",
      title,
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const subscription = {
      ...baseSub,
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName }],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, subscription, "metro").matches).toBe(expected);
  });
});

describe("AlertEvaluatorService Evaluation & Deduplication", () => {
  it("keeps delivery deduplication isolated when agencies reuse an alert id", async () => {
    const sentPushes: PushPayload[] = [];
    const mockVapidLayer = createMockVapidClient(async (_sub, payload) => {
      sentPushes.push(payload);
      return { success: true, statusCode: 201, expired: false };
    });
    const memorySubLayer = memoryRepository();
    const evaluatorLayer = createLiveAlertEvaluatorService();
    const layer = Layer.merge(evaluatorLayer, Layer.merge(memorySubLayer, mockVapidLayer)).pipe(
      Layer.provide(Layer.merge(memorySubLayer, mockVapidLayer)),
    );
    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();
    const testSub: PushSubscriptionRecord = {
      id: "sub_shared-alert-id",
      endpoint: "https://push.example.com/shared-alert-id",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [
        { agencyId: "ttc", lineId: "2" },
        { agencyId: "kingston", lineId: "2" },
      ],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        {
          id: "morn",
          label: "Morning",
          enabled: true,
          days: [1, 2, 3, 4, 5],
          start: "07:30",
          end: "09:30",
        },
      ],
      timezone: "America/Toronto",
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };
    const snapshot = (agencyId: string): AgencySnapshot => ({
      agencyId,
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [
        {
          id: "shared-provider-alert-id",
          kind: "suspension",
          affectedLineIds: ["2"],
          scope: "line",
          title: "Route 2 service suspended",
          severity: "severe",
          lifecycle: "active",
          startsAt: fixedNow,
          updatedAt: fixedNow,
        },
      ],
    });

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      expect(
        (yield* evaluator.evaluateAndDispatch(snapshot("ttc"), fixedNow)).activePushesSent,
      ).toBe(1);
      expect(
        (yield* evaluator.evaluateAndDispatch(snapshot("kingston"), fixedNow)).activePushesSent,
      ).toBe(1);
      expect(
        (yield* evaluator.evaluateAndDispatch(snapshot("ttc"), fixedNow)).activePushesSent,
      ).toBe(0);
      expect(sentPushes).toHaveLength(2);
      expect(sentPushes[0]?.tag).not.toBe(sentPushes[1]?.tag);
      expect(sentPushes.map((payload) => payload.data?.agencyId).sort()).toEqual([
        "kingston",
        "ttc",
      ]);
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("evaluates severe alerts, dispatches pushes, and deduplicates subsequent runs", async () => {
    const sentPushes: Array<{ subId: string; title: string }> = [];

    const mockVapidLayer = createMockVapidClient(async (sub, payload) => {
      sentPushes.push({ subId: sub.id, title: payload.title });
      return { success: true, statusCode: 201, expired: false };
    });

    const memorySubLayer = memoryRepository();
    const evaluatorLayer = createLiveAlertEvaluatorService();

    const layer = Layer.merge(evaluatorLayer, Layer.merge(memorySubLayer, mockVapidLayer)).pipe(
      Layer.provide(Layer.merge(memorySubLayer, mockVapidLayer)),
    );

    // 08:00 EDT on Wednesday (active morning commute)
    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();

    const testSub: PushSubscriptionRecord = {
      id: "sub_alice",
      endpoint: "https://push.example.com/alice",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [{ agencyId: "ttc", lineId: "1" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        {
          id: "morn",
          label: "Morning",
          enabled: true,
          days: [1, 2, 3, 4, 5],
          start: "07:30",
          end: "09:30",
        },
      ],
      timezone: "America/Toronto",
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };

    const snapshot: AgencySnapshot = {
      agencyId: "ttc",
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [
        {
          id: "severe_line_1",
          kind: "suspension",
          affectedLineIds: ["1"],
          scope: "line",
          title: "Line 1: St Clair to Finch Suspended",
          description: "Signal failure",
          severity: "severe",
          lifecycle: "active",
          startsAt: fixedNow,
          updatedAt: fixedNow,
        },
      ],
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;

      // 1. Seed subscription
      yield* subRepo.upsertSubscription(testSub);

      // 2. First evaluation run: should dispatch push
      const res1 = yield* evaluator.evaluateAndDispatch(snapshot, fixedNow);
      expect(res1.activePushesSent).toBe(1);
      expect(sentPushes.length).toBe(1);
      expect(sentPushes[0].title).toContain("Line 1");

      // 3. Second evaluation run with same alert: should DEDUPLICATE (0 pushes sent)
      const res2 = yield* evaluator.evaluateAndDispatch(snapshot, fixedNow);
      expect(res2.activePushesSent).toBe(0);
      expect(sentPushes.length).toBe(1); // No new push sent!

      // 4. Third evaluation run with cleared alert: should dispatch RECOVERY notification
      const clearedSnapshot: AgencySnapshot = {
        ...snapshot,
        alerts: [], // Disruption cleared!
      };
      const res3 = yield* evaluator.evaluateAndDispatch(clearedSnapshot, fixedNow);
      expect(res3.clearedPushesSent).toBe(1);
      expect(sentPushes.length).toBe(2);
      expect(sentPushes[1].title).toContain("Service Resumed");
      expect(sentPushes[1].title).toContain("Line 1");
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("does not send expired severe alerts and recovers a previously active alert", async () => {
    const sentPushes: PushPayload[] = [];

    const mockVapidLayer = createMockVapidClient(async (_sub, payload) => {
      sentPushes.push(payload);
      return { success: true, statusCode: 201, expired: false };
    });

    const memorySubLayer = memoryRepository();
    const evaluatorLayer = createLiveAlertEvaluatorService();
    const layer = Layer.merge(evaluatorLayer, Layer.merge(memorySubLayer, mockVapidLayer)).pipe(
      Layer.provide(Layer.merge(memorySubLayer, mockVapidLayer)),
    );
    const fixedNow = new Date("2026-09-08T12:00:00Z").getTime();
    const testSub: PushSubscriptionRecord = {
      id: "sub_expired_alert",
      endpoint: "https://push.example.com/expired-alert",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [{ agencyId: "ttc", lineId: "2" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        {
          id: "morn",
          label: "Morning",
          enabled: true,
          days: [1, 2, 3, 4, 5],
          start: "07:30",
          end: "09:30",
        },
      ],
      timezone: "America/Toronto",
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };
    const alert: AgencySnapshot["alerts"][number] = {
      id: "line-2-broadview-victoria-park",
      kind: "suspension",
      affectedLineIds: ["2"],
      scope: "line",
      title: "Line 2: No service between Broadview and Victoria Park stations",
      description: "Shuttle buses are running.",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow - 60_000,
      updatedAt: fixedNow,
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      const activeResult = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [alert],
        },
        fixedNow,
      );
      expect(activeResult.activePushesSent).toBe(1);

      const endedResult = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...alert, lifecycle: "expired", endsAt: fixedNow - 1 }],
        },
        fixedNow,
      );
      expect(endedResult.activePushesSent).toBe(0);
      expect(endedResult.clearedPushesSent).toBe(1);
      expect(sentPushes).toHaveLength(2);
      expect(sentPushes[1]?.title).toContain("Service Resumed");
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("prunes expired subscriptions when push service returns 404/410", async () => {
    const mockVapidLayer = createMockVapidClient(async () => {
      return { success: false, statusCode: 410, expired: true, error: "Gone" };
    });

    const memorySubLayer = memoryRepository();
    const evaluatorLayer = createLiveAlertEvaluatorService();

    const layer = Layer.merge(evaluatorLayer, Layer.merge(memorySubLayer, mockVapidLayer)).pipe(
      Layer.provide(Layer.merge(memorySubLayer, mockVapidLayer)),
    );

    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();

    const expiredSub: PushSubscriptionRecord = {
      id: "sub_expired",
      endpoint: "https://push.example.com/expired",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [{ agencyId: "ttc", lineId: "1" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        {
          id: "morn",
          label: "Morning",
          enabled: true,
          days: [1, 2, 3, 4, 5],
          start: "07:30",
          end: "09:30",
        },
      ],
      timezone: "America/Toronto",
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };

    const snapshot: AgencySnapshot = {
      agencyId: "ttc",
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [
        {
          id: "severe_1",
          kind: "suspension",
          affectedLineIds: ["1"],
          title: "Suspension",
          description: "Major incident",
          severity: "severe",
          lifecycle: "active",
          scope: "line",
          startsAt: fixedNow,
          updatedAt: fixedNow,
        },
      ],
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;

      yield* subRepo.upsertSubscription(expiredSub);
      expect((yield* subRepo.getActiveSubscriptions()).length).toBe(1);

      const res = yield* evaluator.evaluateAndDispatch(snapshot, fixedNow);
      expect(res.expiredSubscriptionsPruned).toBe(1);

      // Subscription should be pruned from repository
      expect((yield* subRepo.getActiveSubscriptions()).length).toBe(0);
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("pushes again when identical content recurs after clearing", async () => {
    const sentPushes: PushPayload[] = [];
    const mockVapidLayer = createMockVapidClient(async (_sub, payload) => {
      sentPushes.push(payload);
      return { success: true, statusCode: 201, expired: false };
    });
    const memorySubLayer = memoryRepository();
    const evaluatorLayer = createLiveAlertEvaluatorService();
    const layer = Layer.merge(evaluatorLayer, Layer.merge(memorySubLayer, mockVapidLayer)).pipe(
      Layer.provide(Layer.merge(memorySubLayer, mockVapidLayer)),
    );
    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();
    const testSub: PushSubscriptionRecord = {
      id: "sub_recurrence",
      endpoint: "https://push.example.com/recurrence",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [{ agencyId: "ttc", lineId: "1" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        {
          id: "morn",
          label: "Morning",
          enabled: true,
          days: [1, 2, 3, 4, 5],
          start: "07:30",
          end: "09:30",
        },
      ],
      timezone: "America/Toronto",
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };
    const recurrence = {
      kind: "suspension" as const,
      affectedLineIds: ["1"],
      scope: "line" as const,
      title: "Line 1: St Clair to Finch suspended",
      description: "Signal failure",
      severity: "severe" as const,
      lifecycle: "active" as const,
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const live = (id: string): AgencySnapshot => ({
      agencyId: "ttc",
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [{ ...recurrence, id }],
    });
    const cleared: AgencySnapshot = {
      agencyId: "ttc",
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [],
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      expect(
        (yield* evaluator.evaluateAndDispatch(live("feed-first"), fixedNow)).activePushesSent,
      ).toBe(1);
      expect((yield* evaluator.evaluateAndDispatch(cleared, fixedNow)).clearedPushesSent).toBe(1);

      // Same content months later under a new upstream id: a new edge, a new push.
      const again = yield* evaluator.evaluateAndDispatch(live("feed-second"), fixedNow);
      expect(again.activePushesSent).toBe(1);
      expect(sentPushes).toHaveLength(3);
      expect(sentPushes[2]?.title).toContain("Line 1");
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });
});

describe("notification recovery regressions", () => {
  const now = Date.parse("2026-10-14T12:00:00Z");
  const schedule: CommuteSchedule = {
    id: "all-day",
    label: "All day",
    enabled: true,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "00:00",
    end: "23:59",
  };
  const makeSubscription = (
    id: string,
    lineId = "A",
    locale: PushSubscriptionRecord["locale"] = "en-CA",
  ): PushSubscriptionRecord => ({
    id,
    endpoint: `https://push.example.test/${id}`,
    p256dh: "fictional-key",
    auth: "fictional-auth",
    locale,
    timezone: "UTC",
    favouriteLines: [{ agencyId: "fictional", lineId }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [schedule],
    createdAt: now,
    updatedAt: now,
  });
  const makeDelivery = (
    subscriptionId: string,
    lineId = "A",
    locale: AlertDeliveryRecord["locale"] = "en-CA",
  ): AlertDeliveryRecord => ({
    id: `delivery-${subscriptionId}`,
    agencyId: "fictional",
    alertId: "ended-alert",
    incidentKey: "ended-incident",
    subscriptionId,
    lineId,
    status: "active_sent",
    deliveredAt: now - 60_000,
    locale,
  });
  const emptyLiveSnapshot: AgencySnapshot = {
    agencyId: "fictional",
    generatedAt: now,
    freshness: "live",
    alerts: [],
  };

  const lineASuspension: AgencyAlert = {
    id: "current-alert",
    kind: "suspension",
    scope: "line",
    affectedLineIds: ["A"],
    title: "Line A suspended",
    severity: "severe",
    lifecycle: "active",
    startsAt: now,
    updatedAt: now,
  };
  const partialSnapshot = (alerts: AgencyAlert[]): AgencySnapshot => ({
    ...emptyLiveSnapshot,
    freshness: "stale",
    partialRead: true,
    partialCoverage: true,
    alerts,
  });
  const evaluatorHarness = (repository = memoryRepository()) => {
    const sent: PushPayload[] = [];
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_subscription, payload) => {
        sent.push(payload);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );
    return { sent, layer };
  };

  it("words an all-clear with the seeded route name and keeps the delivery's identity", async () => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repository.upsertSubscription(makeSubscription("seeded-name", "16-KAM"));
        yield* repository.recordDelivery(makeDelivery("seeded-name", "16-KAM"));
        yield* evaluator.evaluateAndDispatch(emptyLiveSnapshot, now, {
          seededShortName: (routeId) => (routeId === "16-KAM" ? "16" : undefined),
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toMatchObject([
      {
        title: expect.stringContaining("Line 16"),
        tag: "transit-alert-fictional-ended-incident",
        data: { lineId: "16-KAM" },
      },
    ]);
  });

  it("sends and records a severe alert from a partial read once", async () => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));

        yield* evaluator.evaluateAndDispatch(partialSnapshot([lineASuspension]), now);
        yield* evaluator.evaluateAndDispatch(partialSnapshot([lineASuspension]), now + 60_000);

        expect((yield* repo.getDelivery("fictional", "current-alert", "rider"))?.status).toBe(
          "active_sent",
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(sent.map((payload) => payload.data?.alertId)).toEqual(["current-alert"]);
  });

  const partialSourceNotice: AgencyAlert = {
    ...lineASuspension,
    id: "page-notice",
    title: "Line A page notice",
    partialSourceOnly: true,
  };

  it("reads no recipient state for a partial read with only partial-source notices", async () => {
    const { sent, layer } = evaluatorHarness();

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));
        return yield* evaluator.evaluateAndDispatch(partialSnapshot([partialSourceNotice]), now, {
          repository: {
            ...repo,
            getActiveSubscriptions: () => Effect.die("subscriptions read"),
            getDeliveriesForSubscriptions: () => Effect.die("deliveries read"),
          },
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(summary.activePushesSent).toBe(0);
    expect(sent).toEqual([]);
  });

  it("sends nothing from a stale read", async () => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(
          { ...emptyLiveSnapshot, freshness: "stale", alerts: [lineASuspension] },
          now,
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toEqual([]);
  });

  const advisoryPage = (cards: string) =>
    `<!doctype html><html><body><div class="accordion"><h2 class="widget-title">Sample Advisories</h2>${cards}</div></body></html>`;
  const advisoryCard = (caption: string) =>
    `<div class="card"><div class="card-header"><button>${caption}</button></div><div class="card-body"><h3>Pier detour</h3></div></div>`;
  const supplementaryPage: AlertSource = {
    type: "web",
    parser: "current-advisory-accordion",
    url: "https://sample.test/advisories",
    coverage: "partial",
    partialOnFailure: true,
    retireWhileFailed: true,
  };

  it.each<{ failure: string; page: () => Response }>([
    {
      failure: "holds only archived cards",
      page: () => new Response(advisoryPage(advisoryCard("Completed Advisories"))),
    },
    { failure: "holds no card", page: () => new Response(advisoryPage("")) },
    { failure: "answers 503", page: () => new Response(null, { status: 503 }) },
  ])(
    "pushes the feed alert and clears nothing when a supplementary page $failure",
    async ({ page }) => {
      const { sent, layer } = evaluatorHarness();
      const sources: AlertSource[] = [
        { type: "json", parser: "generic-alert-feed", url: "https://sample.test/feed" },
        supplementaryPage,
      ];
      const read = (alerts: unknown[]) =>
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources,
          fetch: async (input) =>
            String(input).endsWith("/feed") ? new Response(JSON.stringify(alerts)) : page(),
          now: () => now,
          timeZone: "UTC",
          manifest: { alertInterpretation: { routeLineMap: { A: "A" } } },
          hostingTarget: "cloudflare",
        });
      const suspended = await Effect.runPromise(
        read([{ id: "current-alert", title: "No service", route: "A", effect: "NO_SERVICE" }]),
      );
      const empty = await Effect.runPromise(read([]));

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(makeSubscription("rider"));
          yield* repo.recordDelivery(makeDelivery("rider"));

          const first = yield* evaluator.evaluateAndDispatch(suspended, now);
          const second = yield* evaluator.evaluateAndDispatch(empty, now + 60_000);

          expect([first.clearedPushesSent, second.clearedPushesSent]).toEqual([0, 0]);
          for (const alertId of ["ended-alert", "current-alert"]) {
            expect((yield* repo.getDelivery("fictional", alertId, "rider"))?.status).toBe(
              "active_sent",
            );
          }
        }).pipe(Effect.provide(layer)),
      );

      expect(sent.map((payload) => payload.data?.alertId)).toEqual(["current-alert"]);
    },
  );

  it("sends one all-clear only once a partial read is followed by an empty live read", async () => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));
        const reads = [
          partialSnapshot([lineASuspension]),
          { ...emptyLiveSnapshot, alerts: [lineASuspension] },
          emptyLiveSnapshot,
          emptyLiveSnapshot,
        ];

        const pushes: [number, number][] = [];
        for (const [tick, snapshot] of reads.entries()) {
          const summary = yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
          pushes.push([summary.activePushesSent, summary.clearedPushesSent]);
        }

        expect(pushes).toEqual([
          [1, 0],
          [0, 0],
          [0, 1],
          [0, 0],
        ]);
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toHaveLength(2);
  });

  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  const sqlRepository = async () =>
    createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" });
  // The SQL adapter prunes against the real clock, so its rider must be fresh.
  const freshSubscription = (id: string) => ({
    ...makeSubscription(id),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const emptyBoardSnapshot: AgencySnapshot = {
    ...emptyLiveSnapshot,
    freshness: "stale",
    emptyBoard: true,
  };

  it("holds each delivered row once across repeated empty reads", async () => {
    const { layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        let held = 0;
        const repository = {
          ...repo,
          recordDeliveries: (...args: Parameters<typeof repo.recordDeliveries>) => {
            held += args[0].length;
            return repo.recordDeliveries(...args);
          },
        };
        yield* repo.upsertSubscription(makeSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(
          { ...emptyLiveSnapshot, alerts: [lineASuspension] },
          now,
        );
        for (const offset of [60_000, 120_000])
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + offset, { repository });
        expect(held).toBe(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  /** Fictional staff notices on a bare list, read with a line, a route and two stations. */
  const readStaffNotices = (
    notices: readonly (readonly [
      id: number | string,
      text: string,
      selectors: readonly unknown[],
      published?: Readonly<Record<string, unknown>>,
    ])[],
  ) =>
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "gtfs-rt",
          url: "https://sample.test/list",
          format: "json",
          jsonKeys: "pascal-case",
          entityList: true,
          emptyIsStale: true,
        },
      ],
      manifest: {
        alertInterpretation: {
          lineIds: ["A", "B"],
          routeLineMap: { R1: "A", R2: "B" },
          standingNotices: ["Mind the gap."],
          rules: [
            {
              priority: 2,
              match: { textPatterns: ["\\b(?:suspend\\w*|closed)\\b"] },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 1,
              match: { effects: ["UNKNOWN_EFFECT"] },
              result: { kind: "delay", severity: "degraded" },
            },
          ],
        },
      },
      // Each station has two platforms, so one listed alone is part of its station.
      stationIndex: makeStationSchematic(["Hub", "Pier"], "A").stationIndex!.map((station) => ({
        ...station,
        platformIds: [...station.platformIds, `${station.schematicId}-2`],
      })),
      fetch: async () =>
        new Response(
          JSON.stringify(
            notices.map(([id, text, selectors, published]) => ({
              Id: id,
              Alert: {
                ...published,
                InformedEntity: selectors,
                DescriptionText: { Translation: [{ Text: text, Language: "en" }] },
              },
            })),
          ),
        ),
      now: () => now,
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    });
  const operator = { AgencyId: "x" };
  const hubStop = { AgencyId: "x", StopId: "hub" };

  const platform = { AgencyId: "x", StopId: "platform-hub" };
  const rider = (favourite: "line" | "route" | "station"): PushSubscriptionRecord => ({
    ...freshSubscription(favourite),
    favouriteLines: favourite === "line" ? [{ agencyId: "fictional", lineId: "A" }] : [],
    favouriteSurfaceRoutes: favourite === "route" ? [{ agencyId: "fictional", routeId: "R1" }] : [],
    favouriteStations:
      favourite === "station" ? [{ agencyId: "fictional", stationName: "Hub" }] : [],
  });

  type StaffNotices = Parameters<typeof readStaffNotices>[0];
  /** Always listed, so a removed notice leaves a complete, non-empty read. */
  const reminder = [90, "Mind the gap.", [{ AgencyId: "x" }]] as const;
  const closure: StaffNotices[number] = [1, "Hub closed.", [hubStop]];

  /** Replays reads of listed notices for one rider, keeping what each read sent. */
  const replaySent = async (
    store: string,
    favourite: "line" | "route" | "station",
    reads: readonly StaffNotices[],
    rider_: PushSubscriptionRecord = rider(favourite),
  ) => {
    const { layer, sent } = evaluatorHarness(
      store === "SQL" ? await sqlRepository() : memoryRepository(),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(rider_);
        const titles: string[][] = [];
        for (const [tick, notices] of reads.entries()) {
          const before = sent.length;
          const snapshot = yield* readStaffNotices([...notices, reminder]);
          yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
          titles.push(sent.slice(before).map((payload) => payload.title));
        }
        return titles;
      }).pipe(Effect.provide(layer)),
    );
  };

  /** What a rider read in each read: pushes, plain all-clears and all-clears warning of delays. */
  const heard = (reads: readonly string[][]) =>
    reads.map((titles) =>
      titles.map((title) =>
        title.includes("Service Resumed")
          ? "resumed"
          : title.includes("Service Update")
            ? "update"
            : "push",
      ),
    );
  const hubRider = (favouriteLine = false): PushSubscriptionRecord => ({
    ...rider("station"),
    favouriteLines: favouriteLine ? [{ agencyId: "fictional", lineId: "A" }] : [],
  });
  const hubDelayed = [2, "Hub trains delayed.", [hubStop]] as const;

  // Notices read as a numbered list change their id with every edit.
  describe.each(["memory", "SQL"])("after a numbered notice is edited or leaves (%s)", (store) => {
    const heardBy = async (
      favourite: "line" | "route" | "station",
      reads: readonly StaffNotices[],
      subscription?: PushSubscriptionRecord,
    ) => heard(await replaySent(store, favourite, reads, subscription));

    it("gives a station rider who also follows the line no plain all-clear for a delay edit", async () => {
      const heardTitles = await heardBy(
        "station",
        [[closure], [hubDelayed], [hubDelayed], []],
        hubRider(true),
      );

      expect(heardTitles.flat()).toEqual(["push", "update"]);
    });
  });

  it("sends no all-clear while a pushed notice is listed as normal", async () => {
    const { sent, layer } = evaluatorHarness();
    // The same notice, rated lower by a changed rule rather than by its publisher.
    const lowered: AgencyAlert = { ...lineASuspension, kind: "information", severity: "normal" };
    const read = (alerts: AgencyAlert[]): AgencySnapshot => ({ ...emptyLiveSnapshot, alerts });

    const sentAfter = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        const counts: number[] = [];
        for (const [tick, alerts] of [
          [lineASuspension],
          [lowered],
          [lowered],
          [lineASuspension],
          [],
        ].entries()) {
          yield* evaluator.evaluateAndDispatch(read(alerts), now + tick * 60_000);
          counts.push(sent.length);
        }
        return counts;
      }).pipe(Effect.provide(layer)),
    );

    // It pushes again if it turns severe, and clears once it is gone.
    expect(sentAfter).toEqual([1, 1, 1, 2, 3]);
  });

  it.each([
    { order: "first", effect: 1, selectors: [operator, platform] },
    { order: "last", effect: undefined, selectors: [platform, operator] },
  ])(
    "pushes an operator-wide notice listing one platform, operator $order (effect $effect)",
    async ({ effect, selectors }) => {
      const { sent, layer } = evaluatorHarness();

      const statuses = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          for (const favourite of ["line", "route", "station"] as const)
            yield* repo.upsertSubscription(rider(favourite));
          const snapshot = yield* readStaffNotices([
            [1, "All trains are suspended.", selectors, { Effect: effect }],
          ]);
          yield* evaluator.evaluateAndDispatch(snapshot, now);
          return deriveLineStatuses(snapshot.alerts, ["A", "B"]);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(3);
      expect([statuses.A?.severity, statuses.B?.severity]).toEqual(["severe", "severe"]);
    },
  );

  it("neither repeats a push nor recovers when a notice is renumbered (memory)", async () => {
    const { sent, layer } = evaluatorHarness(memoryRepository());

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        for (const [tick, id] of [41, 9300].entries()) {
          const snapshot = yield* readStaffNotices([[id, "Hub closed.", [hubStop, operator]]]);
          yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
        }
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toHaveLength(1);
  });

  const absentRow: AlertDeliveryRecord = {
    id: "absent-delivery",
    agencyId: "fictional",
    alertId: "current-alert",
    incidentKey: "incident",
    subscriptionId: "rider",
    status: "active_sent",
    deliveredAt: now,
    absentSince: now,
  };

  it.each([
    { store: "memory", change: "reset" },
    { store: "SQL", change: "re-recorded" },
  ])("ignores a stale retirement of a row $change since it was read ($store)", async (row) => {
    const repository = row.store === "SQL" ? await sqlRepository() : memoryRepository();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        yield* repo.recordDelivery(absentRow);
        const read = (yield* repo.getDelivery("fictional", "current-alert", "rider"))!;
        if (row.change === "reset")
          yield* repo.updateDeliveryAbsence([{ delivery: read, change: "present" }], now + 1);
        else yield* repo.recordDelivery({ ...absentRow, absentSince: undefined });
        yield* repo.updateDeliveryAbsence([{ delivery: read, change: "retire" }], now + day);

        expect((yield* repo.getDelivery("fictional", "current-alert", "rider"))?.status).toBe(
          "active_sent",
        );
      }).pipe(Effect.provide(repository)),
    );
  });

  it.each(["line", "route"] as const)(
    "silently clears recovery history when its %s is no longer a favourite",
    async (target) => {
      const sent: PushPayload[] = [];
      const repository = memoryRepository();
      const dependencies = Layer.merge(
        repository,
        createMockVapidClient(async (_subscription, payload) => {
          sent.push(payload);
          return { success: true, statusCode: 201, expired: false };
        }),
      );
      const layer = Layer.merge(
        dependencies,
        createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
      );
      const subscriptionId = `removed-${target}`;
      const subscription =
        target === "line"
          ? makeSubscription(subscriptionId, "B")
          : {
              ...makeSubscription(subscriptionId),
              favouriteLines: [],
              favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "43" }],
            };
      const delivery =
        target === "line"
          ? makeDelivery(subscriptionId, "A")
          : { ...makeDelivery(subscriptionId), lineId: undefined, routeId: "42" };

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(subscription);
          yield* repo.recordDelivery(delivery);

          const summary = yield* evaluator.evaluateAndDispatch(emptyLiveSnapshot, now);

          expect(summary.clearedPushesSent).toBe(0);
          expect(sent).toHaveLength(0);
          expect(
            (yield* repo.getDelivery("fictional", "ended-alert", subscriptionId))?.status,
          ).toBe("cleared_silent");
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it("gates a route all-clear on a held notice naming the route in Han text", async () => {
    const { sent, layer } = evaluatorHarness();
    const held: AgencyAlert = {
      ...lineASuspension,
      id: "held-alert",
      scope: "route",
      affectedLineIds: undefined,
      affectedRouteIds: ["C"],
      title: "地铁D线暂停",
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription({
          ...makeSubscription("route-d-rider"),
          favouriteLines: [],
          favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "D" }],
        });
        yield* repo.recordDelivery({
          ...makeDelivery("route-d-rider"),
          lineId: undefined,
          routeId: "D",
        });

        const summary = yield* evaluator.evaluateAndDispatch(
          { ...emptyLiveSnapshot, alerts: [held] },
          now,
        );

        expect(summary.clearedPushesSent).toBe(0);
        expect((yield* repo.getDelivery("fictional", "ended-alert", "route-d-rider"))?.status).toBe(
          "active_sent",
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(sent.some((payload) => payload.data?.alertId === "held-alert")).toBe(true);
  });

  it("logs a recipient storage failure and continues with other recipients", async () => {
    const repository = Layer.effect(
      SubscriptionRepository,
      Effect.gen(function* () {
        const memory = yield* SubscriptionRepository;
        return {
          ...memory,
          completeDeliveryClaim: (claim, delivery) =>
            claim.subscriptionId === "storage-failure"
              ? Effect.fail(
                  new SubscriptionStorageError({ message: "Subscription was removed mid-run" }),
                )
              : memory.completeDeliveryClaim(claim, delivery),
        } satisfies typeof memory;
      }).pipe(Effect.provide(memoryRepository())),
    );
    const sentTo: string[] = [];
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (subscription) => {
        sentTo.push(subscription.id);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );
    const alert: AgencyAlert = {
      id: "current-alert",
      kind: "suspension",
      scope: "line",
      affectedLineIds: ["A"],
      title: "Line A suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const incidentKey = incidentKeyForAlert("fictional", alert);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(makeSubscription("storage-failure", "A", "fr-CA"));
          yield* repo.upsertSubscription(makeSubscription("healthy-recipient"));
          yield* repo.recordDelivery({
            ...makeDelivery("storage-failure", "A", "en-CA"),
            id: "prior-delivery",
            alertId: "prior-alert",
            incidentKey,
          });

          const summary = yield* evaluator.evaluateAndDispatch(
            { ...emptyLiveSnapshot, alerts: [alert] },
            now,
          );

          expect(summary.activePushesSent).toBe(2);
          expect(
            (yield* repo.getDelivery("fictional", "current-alert", "healthy-recipient"))?.status,
          ).toBe("active_sent");
          expect(
            (yield* repo.getDelivery("fictional", "prior-alert", "storage-failure"))?.status,
          ).toBe("active_sent");
        }).pipe(Effect.provide(layer)),
      );

      expect(sentTo).toEqual(["storage-failure", "healthy-recipient"]);
      expect(warn).toHaveBeenCalledWith(
        "AlertEvaluator: subscription storage failed",
        expect.objectContaining({ subscriptionId: "storage-failure" }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("same-ID copies that split into their own ids", () => {
  const now = Date.parse("2026-10-14T12:00:00Z");
  const TICK = 10 * 60_000;
  const schedule: CommuteSchedule = {
    id: "all-day",
    label: "All day",
    enabled: true,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "00:00",
    end: "23:59",
  };
  const rider: PushSubscriptionRecord = {
    id: "rider",
    endpoint: "https://push.example.test/rider",
    p256dh: "fictional-key",
    auth: "fictional-auth",
    locale: "en-CA",
    timezone: "UTC",
    favouriteLines: [{ agencyId: "fictional", lineId: "1" }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [schedule],
    createdAt: now,
    updatedAt: now,
  };
  const copy = (direction: number, effect: string): GenericAlert => ({
    id: "shared",
    title: "Route 1 service notice",
    routeIds: ["1"],
    effect,
    startsAt: now - 3_600_000,
    endsAt: now + 86_400_000,
    updatedAt: now,
    targets: [{ routeId: "1", directionId: direction }],
  });
  const severe = (direction: number) => copy(direction, "NO_SERVICE");
  const mild = (direction: number) => copy(direction, "SIGNIFICANT_DELAYS");

  // Reads each feed in turn and returns the pushes it sent per read: [active, all-clear].
  async function replay(reads: readonly (readonly GenericAlert[])[]) {
    const dependencies = Layer.merge(
      createMemorySubscriptionRepository({ now: () => now }),
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SubscriptionRepository).upsertSubscription(rider);
        const evaluator = yield* AlertEvaluatorService;
        const sent: [number, number][] = [];
        for (const [tick, alerts] of reads.entries()) {
          const at = now + tick * TICK;
          // The read is validated as the feed read validates it, so a bad one never evaluates.
          const snapshot = Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(
            interpretSnapshot(
              {
                header: { version: "2.0", timestamp: at },
                tripUpdates: [],
                vehiclePositions: [],
                alerts: alerts.map((alert) => ({ ...alert, updatedAt: at })),
              },
              { agencyId: "fictional", now: at, lineIds: ["1"] },
            ),
          );
          const summary = yield* evaluator.evaluateAndDispatch(snapshot, at);
          sent.push([summary.activePushesSent, summary.clearedPushesSent]);
        }
        return sent;
      }).pipe(Effect.provide(layer)),
    );
  }

  it("holds the all-clear while a severe copy stays when a milder copy leaves", async () => {
    const both = [mild(0), severe(1), mild(2)];
    const after = [mild(0), severe(1)];

    const sent = await replay([[mild(0)], both, after, after, [], []]);

    // The severe copy ends the read it leaves, so the rider is told only then.
    expect(sent.map(([, cleared]) => cleared)).toEqual([0, 0, 0, 0, 1, 0]);
  });
});
