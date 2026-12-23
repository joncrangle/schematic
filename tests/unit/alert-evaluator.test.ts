import { createCloudflareInvocationIo } from "~/infrastructure/http/InvocationIo";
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
  SubscriptionStorageError,
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { logger } from "~/infrastructure/logging/logger";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { createMemoryD1 } from "../helpers/memoryD1";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { concatBuffers, encodeFeed, encodeMessage, encodeString } from "../helpers/gtfs-rt-binary";

// Fixtures date between August and October 2026; a fixed clock keeps retention from expiring them.
const memoryRepository = () =>
  createMemorySubscriptionRepository({ now: () => Date.parse("2026-09-15T12:00:00Z") });

describe("Commute Schedule Time Evaluation (isScheduleActive)", () => {
  const weekdaySchedule: CommuteSchedule = {
    id: "morning_commute",
    label: "Morning Commute",
    enabled: true,
    days: [1, 2, 3, 4, 5],
    start: "07:30",
    end: "09:30",
  };
  const overnightSchedule: CommuteSchedule = {
    id: "night_shift",
    label: "Night Shift",
    enabled: true,
    days: [3],
    start: "22:00",
    end: "02:00",
  };

  it.each([
    {
      label: "matching weekday inside the daytime window",
      schedule: weekdaySchedule,
      now: "2026-08-19T12:00:00Z",
      expected: true,
    },
    {
      label: "matching weekday outside the daytime window",
      schedule: weekdaySchedule,
      now: "2026-08-19T15:00:00Z",
      expected: false,
    },
    {
      label: "day omitted from the weekday window",
      schedule: weekdaySchedule,
      now: "2026-08-23T12:00:00Z",
      expected: false,
    },
    {
      label: "disabled matching window",
      schedule: { ...weekdaySchedule, id: "disabled", enabled: false },
      now: "2026-08-19T12:00:00Z",
      expected: false,
    },
    {
      label: "overnight window before midnight",
      schedule: overnightSchedule,
      now: "2026-08-20T03:00:00Z",
      expected: true,
    },
    {
      label: "overnight window after midnight",
      schedule: overnightSchedule,
      now: "2026-08-20T05:30:00Z",
      expected: true,
    },
    {
      label: "overnight window after its end time",
      schedule: overnightSchedule,
      now: "2026-08-20T06:30:00Z",
      expected: false,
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

  it("matches alert for favourite subway line", () => {
    const alert: AgencyAlert = {
      id: "alert_line_1",
      kind: "suspension",
      affectedLineIds: ["1"],
      scope: "line",
      title: "Line 1: St Clair to Finch suspended",
      description: "Track work",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").matches).toBe(true);
    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").lineId).toBe("1");
  });

  it("matches a favourited line when it is not the first affected line", () => {
    const alert: AgencyAlert = {
      id: "alert_multi_line",
      kind: "suspension",
      affectedLineIds: ["1", "2"],
      scope: "line",
      title: "Lines 1 and 2 service suspended",
      description: "Shuttle buses are operating",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const lineTwoOnly = {
      ...baseSub,
      favouriteLines: [{ agencyId: "ttc", lineId: "2" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
    };

    const result = doesAlertMatchSubscription(alert, lineTwoOnly, "ttc");

    expect(result.matches).toBe(true);
    expect(result.lineId).toBe("2");
  });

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

  it("does not dispatch a same-number alert from an unrelated agency", async () => {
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
      ...baseSub,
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
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      const result = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "kingston",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [
            {
              id: "kingston-route-2",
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
        },
        fixedNow,
      );

      expect(result.activePushesSent).toBe(0);
      expect(sentPushes).toHaveLength(0);
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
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
    { label: "the canonical station", stationName: "Central", agencyId: "metro", expected: true },
    { label: "another agency", stationName: "Central", agencyId: "other-metro", expected: false },
    { label: "another station", stationName: "Uptown", agencyId: "metro", expected: false },
  ])("matches translated station alerts against $label", ({ stationName, agencyId, expected }) => {
    const alert: AgencyAlert = {
      id: "central-fr",
      kind: "accessibility",
      affectedStations: [{ stationName }],
      scope: "network",
      title: "Perturbation du service",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const stationOnly = {
      ...baseSub,
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName: "Central" }],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, stationOnly, agencyId).matches).toBe(expected);
  });

  it("does not match a station favourite against a racetrack bus stop", () => {
    const alert: AgencyAlert = {
      id: "bus-stop-closure",
      kind: "suspension",
      affectedRouteIds: ["37A"],
      scope: "route",
      title:
        "37A Islington: Buses are not stopping near WOODBINE RACETRACK LOOP (MAIN ENTRANCE) due to a blocked road.",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const subscription = {
      ...baseSub,
      favouriteLines: [{ agencyId: "metro", lineId: "2" }],
      favouriteStations: [{ agencyId: "metro", stationName: "Woodbine" }],
      favouriteSurfaceRoutes: [],
    };

    expect(doesAlertMatchSubscription(alert, subscription, "metro").matches).toBe(false);
  });

  it.each([
    { title: "Buses diverted via Woodbine Avenue", expected: false },
    { title: "Buses bypass Woodbine Station", expected: true },
    { title: "Buses bypass Woodbine Stationary Market", expected: false },
    { title: "Buses bypass EastWoodbine Station", expected: false },
    { title: "Buses bypass WOODBINE STATION", expected: true },
    {
      title: "No service between York and York University stations",
      stationName: "University",
      affectedStations: [
        { stationId: "york", stationName: "York" },
        { stationId: "york-university", stationName: "York University" },
      ],
      expected: false,
    },
    {
      title: "No service between College and Humber College stations",
      stationName: "Humber College",
      affectedStations: [{ stationId: "college", stationName: "College" }],
      expected: false,
    },
    {
      title: "No service between College and Humber College stations",
      stationName: "College",
      affectedStations: [{ stationId: "humber-college", stationName: "Humber College" }],
      expected: false,
    },
    {
      title: "No service between Duncanwoods and Humber College stations",
      stationName: "Humber College",
      affectedStations: [{ stationId: "humber-college", stationName: "Humber College" }],
      expected: true,
    },
    {
      title: "Line 6 Finch West: No service between Duncanwoods and Humber College stations",
      stationName: "College",
      affectedStations: [{ stationId: "humber-college", stationName: "Humber College" }],
      expected: false,
    },
    { title: "No service between Woodbine and Coxwell stations.", expected: true },
    { title: "No service between Coxwell and Woodbine stations.", expected: true },
    { title: "No service between Woodbine Racetrack and Islington stations.", expected: false },
    { title: "Service interrompu à la station Woodbine", expected: true },
    { title: "No service at Woodbine Station", stationName: "Woodbine Station", expected: true },
    { title: "No service at École Station", stationName: "École", expected: true },
    {
      title: "Line 2: No service at Woodbine Station",
      affectedStations: [{ stationName: "Line 2" }],
      expected: true,
    },
    {
      title: "Buses are not stopping near Woodbine Racetrack",
      affectedStations: [{ stationName: "Woodbine" }],
      expected: true,
    },
  ])(
    "uses station evidence for $title",
    ({ title, affectedStations, stationName = "Woodbine", expected }) => {
      const alert: AgencyAlert = {
        id: "station-evidence",
        kind: "suspension",
        scope: "route",
        title,
        affectedStations,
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
    },
  );

  it("matches alert for favourite station in description", () => {
    const alert: AgencyAlert = {
      id: "alert_station",
      kind: "accessibility",
      scope: "network",
      title: "Elevator Outage",
      description: "Elevator out of service at Bloor-Yonge station",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").matches).toBe(true);
  });

  it("matches alert for favourite surface route", () => {
    const alert: AgencyAlert = {
      id: "alert_surface",
      kind: "delay",
      scope: "route",
      title: "504 King: Detour via Queen",
      description: "Construction on King St",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").matches).toBe(true);
    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").routeId).toBe("504");
  });

  it("matches a surface favourite only within its associated agency", () => {
    const alert: AgencyAlert = {
      id: "alert_501",
      kind: "delay",
      affectedRouteIds: ["501"],
      scope: "route",
      title: "501 delayed",
      severity: "degraded",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };
    const kingstonOnly = {
      ...baseSub,
      favouriteLines: [],
      favouriteStations: [],
      favouriteSurfaceRoutes: [{ agencyId: "kingston", routeId: "501" }],
    };

    expect(doesAlertMatchSubscription(alert, kingstonOnly, "ttc").matches).toBe(false);
    expect(doesAlertMatchSubscription(alert, kingstonOnly, "kingston").matches).toBe(true);
  });

  it("rejects non-matching alerts", () => {
    const alert: AgencyAlert = {
      id: "alert_other",
      kind: "delay",
      affectedLineIds: ["4"],
      scope: "line",
      title: "Line 4: Single train operation",
      description: "Maintenance on Line 4",
      severity: "severe",
      lifecycle: "active",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    expect(doesAlertMatchSubscription(alert, baseSub, "ttc").matches).toBe(false);
  });

  it("still matches a favourited surface route via title text when structured attribution omits it", () => {
    // Ingest attributed this severe suspension to route 999 only; the user's
    // favourited 504 appears solely in the alert's title. Structured
    // attribution is consulted first, but a miss must not silently discard
    // the text safety net.
    const attributedElsewhere: AgencyAlert = {
      id: "alert_attributed_elsewhere",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      affectedRouteIds: ["999"],
      scope: "route",
      title: "504 King: Service suspended both directions",
      description: "Shuttle buses are operating",
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    const result = doesAlertMatchSubscription(attributedElsewhere, baseSub, "ttc");
    expect(result.matches).toBe(true);
    expect(result.routeId).toBe("504");
  });

  it.each([
    ["the attributed route", "Route C suspended", "C", true],
    ["a letter inside the word suspended", "Route C suspended", "D", false],
    ["a letter inside the word Buses", "Buses cancelled", "B", false],
    ["a genuine mention beside a wrong attribution", "Route D suspended", "D", true],
    ["a route in a slashed pair", "D/E trains suspended", "E", true],
  ])("reaches a letter-route rider by %s", (_label, title, followed, reaches) => {
    const alert: AgencyAlert = {
      id: "alert_letter_route",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      affectedRouteIds: ["C"],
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

    expect(doesAlertMatchSubscription(alert, rider, "fictional").matches).toBe(reaches);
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

    it.each([
      ["Loop", "The Loop is closed"],
      ["Loop", "Service on the Loop is suspended"],
      ["Express", "Express service suspended"],
      ["Link", "Link light rail delayed"],
      ["Blue", "Blue: no service"],
      ["Red", "Routes 9 and Red delayed"],
      ["RED", "Red Line delays"],
      ["Red", "RED LINE delays"],
      ["EPX", "Delays on EPX"],
      ["AT", "AT service suspended"],
    ])(
      'still reaches a rider following %s through "%s" on a notice naming another route',
      (id, title) => {
        expect(reaches(title, id, ["9"])).toBe(true);
      },
    );

    const declared: RouteIdNormalization = { caseSensitiveRouteIds: ["AT"] };

    it.each([
      ["AT service suspended", ["9"], true],
      ["Routes 15 and AT detoured", ["15"], true],
      ["Change at Orchard Station", ["9"], false],
      ["Board at E. Colfax", ["9"], false],
      ["Change at Orchard Station", undefined, false],
      ["AT service suspended", undefined, true],
    ])(
      'reaches a rider following a declared AT through "%s" (attributed %j): %s',
      (title, attributed, expected) => {
        expect(reaches(title, "AT", attributed, declared)).toBe(expected);
      },
    );

    it("leaves ids the agency did not declare matching in any case", () => {
      expect(reaches("Red Line delays", "RED", ["9"], declared)).toBe(true);
      expect(reaches("Service on the loop is suspended", "Loop", ["9"], declared)).toBe(true);
    });
  });
});

describe("incidentKeyForAlert (content-hash incident identity)", () => {
  const fixedNow = 1700000000000;
  const baseAlert: AgencyAlert = {
    id: "upstream-1",
    kind: "suspension",
    affectedLineIds: ["1"],
    scope: "line",
    title: "Line 1: St Clair to Finch suspended",
    description: "Signal failure",
    severity: "severe",
    lifecycle: "active",
    startsAt: fixedNow,
    updatedAt: fixedNow,
  };
  const keyFor = (alert: AgencyAlert, agencyId = "ttc") => incidentKeyForAlert(agencyId, alert);

  it.each([
    ["upstream id churn", { id: "upstream-2" }],
    ["title case and whitespace churn", { title: "  LINE 1: st clair TO finch SUSPENDED " }],
    ["corrected timestamps", { startsAt: fixedNow + 3_600_000, endsAt: fixedNow + 7_200_000 }],
    ["rewritten description", { description: "Signal problems near St Clair" }],
    ["missing description", { description: undefined }],
  ])("stays stable across %s", (_name, override) => {
    expect(keyFor({ ...baseAlert, ...override })).toBe(keyFor(baseAlert));
  });

  it("ignores attribution order", () => {
    const ordered: AgencyAlert = { ...baseAlert, affectedLineIds: ["1", "2"] };
    const shuffled: AgencyAlert = { ...baseAlert, affectedLineIds: ["2", "1"] };
    expect(keyFor(shuffled)).toBe(keyFor(ordered));
  });

  it.each([
    ["rewritten headline", { title: "Line 1: Finch to Sheppard suspended" }],
    ["different line", { affectedLineIds: ["2"] }],
    ["escalated severity", { severity: "degraded" as const }],
    ["reclassified kind", { kind: "delay" as const }],
  ])("changes for a new incident (%s)", (_name, override) => {
    expect(keyFor({ ...baseAlert, ...override })).not.toBe(keyFor(baseAlert));
  });

  it("scopes the same content by agency", () => {
    expect(keyFor(baseAlert, "go")).not.toBe(keyFor(baseAlert, "ttc"));
  });

  it("uses only an explicitly configured article identity for translated source variants", () => {
    const english: AgencyAlert = {
      ...baseAlert,
      id: "https://operator.example/e/1042",
      incidentIdentity: { namespace: "service-updates", value: "1042" },
    };
    const french: AgencyAlert = {
      ...english,
      id: "https://operator.example/f/1042",
      title: "Circuit 42 suspendu près de la station Centrale",
    };

    expect(keyFor(english)).toBe(keyFor(french));
    expect(keyFor(english, "go")).not.toBe(keyFor(french, "ttc"));
    expect(keyFor({ ...french, incidentIdentity: undefined })).not.toBe(keyFor(english));
  });

  it("keeps a declared article identity when translations classify differently", () => {
    const english: AgencyAlert = {
      ...baseAlert,
      incidentIdentity: { namespace: "service-updates", value: "1042" },
    };
    const french: AgencyAlert = {
      ...english,
      title: "Circuit 42 : retards importants",
      kind: "delay",
    };

    expect(keyFor(french)).toBe(keyFor(english));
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

  it.each([
    {
      target: "line",
      favouriteLines: [{ agencyId: "sample", lineId: "07" }],
      favouriteSurfaceRoutes: [],
      attribution: { affectedLineIds: ["07"] },
      titles: [/Line 7\b/, /Line 7\b/],
    },
    {
      target: "surface route",
      favouriteLines: [],
      favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "55501" }],
      attribution: { affectedRouteIds: ["55501"] },
      titles: [/Closed/, /Route 12\b/],
    },
    {
      target: "drawn line",
      favouriteLines: [{ agencyId: "sample", lineId: "EX" }],
      favouriteSurfaceRoutes: [],
      attribution: { affectedLineIds: ["EX"] },
      titles: [/^\S+ Harbour Line:/u, /^(?!.*(?:Line EX|Line Harbour)).*Harbour Line/u],
    },
    {
      target: "route folded into a drawn line",
      favouriteLines: [],
      favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "90001" }],
      attribution: { affectedRouteIds: ["90001"] },
      titles: [/Closed/, /^(?!.*Route ).*Harbour Line/u],
    },
  ])("names a $target push by its rider-facing short name", async (scenario) => {
    const sentPushes: PushPayload[] = [];
    const mockVapidLayer = createMockVapidClient(async (_sub, payload) => {
      sentPushes.push(payload);
      return { success: true, statusCode: 201, expired: false };
    });
    const memorySubLayer = memoryRepository();
    const dependencies = Layer.merge(memorySubLayer, mockVapidLayer);
    const layer = Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
      Layer.provide(dependencies),
    );
    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();
    const snapshot: AgencySnapshot = {
      agencyId: "sample",
      generatedAt: fixedNow,
      freshness: "live",
      alerts: [
        {
          id: "closed",
          kind: "suspension",
          scope: "route",
          title: "Closed",
          severity: "severe",
          lifecycle: "active",
          startsAt: fixedNow,
          updatedAt: fixedNow,
          ...scenario.attribution,
        },
      ],
    };
    const options = {
      routeNaming: {
        routeShortNames: { "07": "7", "55501": "12" },
        alertInterpretation: { routeLineMap: { "90001": "EX" } },
      },
      drawnLineNames: new Map([["EX", "Harbour Line"]]),
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription({
        id: "sub_names",
        endpoint: "https://push.example.com/names",
        p256dh: "key_p256dh",
        auth: "key_auth",
        favouriteLines: scenario.favouriteLines,
        favouriteStations: [],
        favouriteSurfaceRoutes: scenario.favouriteSurfaceRoutes,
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
      });
      yield* evaluator.evaluateAndDispatch(snapshot, fixedNow, options);
      yield* evaluator.evaluateAndDispatch({ ...snapshot, alerts: [] }, fixedNow, options);
    }).pipe(Effect.provide(layer));
    await Effect.runPromise(program);

    expect(sentPushes.map((push) => push.title)).toEqual(
      scenario.titles.map((title) => expect.stringMatching(title)),
    );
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

  it("dispatches push payloads whose title and body contain visible non-whitespace text", async () => {
    const capturedPayloads: PushPayload[] = [];

    const mockVapidLayer = createMockVapidClient(async (_sub, payload) => {
      capturedPayloads.push(payload);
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
      id: "sub_payload_invariant",
      endpoint: "https://push.example.com/payload-invariant",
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
          // Whitespace-only feed text survives the parser's || fallback chain
          // (headerText "   " is truthy) and must not yield a blank notification
          id: "severe_whitespace_text",
          kind: "suspension",
          affectedLineIds: ["1"],
          scope: "line",
          title: "   ",
          description: "   ",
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

      yield* subRepo.upsertSubscription(testSub);

      const res = yield* evaluator.evaluateAndDispatch(snapshot, fixedNow);
      expect(res.activePushesSent).toBe(1);
      expect(capturedPayloads.length).toBe(1);

      for (const payload of capturedPayloads) {
        expect(payload.title.trim().length).toBeGreaterThan(0);
        expect(payload.body.trim().length).toBeGreaterThan(0);
      }
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("dispatches a severe push for a favourited surface route when ingest attribution omits the route", async () => {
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
      id: "sub_route_fan",
      endpoint: "https://push.example.com/route-fan",
      p256dh: "key_p256dh",
      auth: "key_auth",
      favouriteLines: [],
      favouriteStations: [],
      favouriteSurfaceRoutes: [{ agencyId: "ttc", routeId: "504" }],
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
          id: "severe_504_text_only_match",
          kind: "suspension",
          severity: "severe",
          lifecycle: "active",
          affectedRouteIds: ["999"],
          scope: "route",
          title: "504 King: Service suspended both directions",
          description: "Shuttle buses are operating",
          startsAt: fixedNow,
          updatedAt: fixedNow,
        },
      ],
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;

      yield* subRepo.upsertSubscription(testSub);

      const res = yield* evaluator.evaluateAndDispatch(snapshot, fixedNow);
      expect(res.activePushesSent).toBe(1);
      expect(sentPushes.length).toBe(1);
      expect(sentPushes[0].title).toContain("504 King");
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

  it("does not re-push when the same incident is republished under a new upstream id", async () => {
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
    // 08:00 EDT on Wednesday (active morning commute)
    const fixedNow = new Date("2026-08-19T12:00:00Z").getTime();
    const testSub: PushSubscriptionRecord = {
      id: "sub_id_churn",
      endpoint: "https://push.example.com/id-churn",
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
    const incident = {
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

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      const first = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...incident, id: "feed-id-a" }],
        },
        fixedNow,
      );
      expect(first.activePushesSent).toBe(1);

      // Same incident, new upstream id and corrected timestamps: no re-push, no recovery.
      const second = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...incident, id: "feed-id-b", startsAt: fixedNow + 60_000 }],
        },
        fixedNow,
      );
      expect(second.activePushesSent).toBe(0);
      expect(second.clearedPushesSent).toBe(0);
      expect(sentPushes).toHaveLength(1);
      expect(sentPushes[0]?.tag).toBe(
        `transit-alert-ttc-${incidentKeyForAlert("ttc", { ...incident, id: "feed-id-a" })}`,
      );
    }).pipe(Effect.provide(layer));

    await Effect.runPromise(program);
  });

  it("closes the old incident and pushes the new one when the headline changes", async () => {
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
      id: "sub_headline_change",
      endpoint: "https://push.example.com/headline-change",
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
    const base = {
      id: "stable-feed-id",
      kind: "suspension" as const,
      affectedLineIds: ["1"],
      scope: "line" as const,
      severity: "severe" as const,
      lifecycle: "active" as const,
      startsAt: fixedNow,
      updatedAt: fixedNow,
    };

    const program = Effect.gen(function* () {
      const subRepo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* subRepo.upsertSubscription(testSub);

      yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...base, title: "Line 1: St Clair to Finch suspended" }],
        },
        fixedNow,
      );

      const res = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...base, title: "Line 1: Finch to Sheppard suspended" }],
        },
        fixedNow,
      );
      // New incident pushes; the superseded headline sends no all-clear —
      // service never resumed, its description just moved.
      expect(res.activePushesSent).toBe(1);
      expect(res.clearedPushesSent).toBe(0);
      expect(sentPushes).toHaveLength(2);

      // The stored row tracks the new key: no per-tick duplicate push loop.
      const steady = yield* evaluator.evaluateAndDispatch(
        {
          agencyId: "ttc",
          generatedAt: fixedNow,
          freshness: "live",
          alerts: [{ ...base, title: "Line 1: Finch to Sheppard suspended" }],
        },
        fixedNow,
      );
      expect(steady.activePushesSent).toBe(0);
      expect(steady.clearedPushesSent).toBe(0);
      expect(sentPushes).toHaveLength(2);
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

describe("notification failure diagnostics", () => {
  it.each(["active", "recovery"] as const)(
    "records a sanitized %s rejection without suppressing retry",
    async (phase) => {
      const now = Date.parse("2026-08-19T12:00:00Z");
      const sub: PushSubscriptionRecord = {
        id: "private-subscription",
        endpoint: "https://private.example/device",
        p256dh: "private-key",
        auth: "private-auth",
        timezone: "America/Toronto",
        favouriteLines: [{ agencyId: "ttc", lineId: "2" }],
        favouriteStations: [],
        favouriteSurfaceRoutes: [],
        commuteSchedules: [
          {
            id: "morning",
            label: "Morning",
            enabled: true,
            days: [3],
            start: "07:30",
            end: "09:30",
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      const alert: AgencyAlert = {
        id: "closure",
        kind: "suspension",
        severity: "severe",
        scope: "line",
        lifecycle: "active",
        title: "Line 2 suspended",
        affectedLineIds: ["2"],
        startsAt: now,
        updatedAt: now,
      };
      const key = incidentKeyForAlert("ttc", alert);
      const repository = memoryRepository();
      const transport = createMockVapidClient(async () => ({
        success: false,
        expired: false,
        statusCode: 503,
        error: `${sub.endpoint} ${sub.auth} ${sub.p256dh}`,
      }));
      const deps = Layer.merge(repository, transport);
      const layer = Layer.merge(deps, createLiveAlertEvaluatorService().pipe(Layer.provide(deps)));
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const info = vi.spyOn(logger, "info").mockImplementation(() => {});
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const repo = yield* SubscriptionRepository;
            const evaluator = yield* AlertEvaluatorService;
            yield* repo.upsertSubscription(sub);
            if (phase === "recovery")
              yield* repo.recordDelivery({
                id: "previous",
                agencyId: "ttc",
                alertId: alert.id,
                incidentKey: key,
                subscriptionId: sub.id,
                status: "active_sent",
                deliveredAt: now - 1000,
                lineId: "2",
              });
            const summary = yield* evaluator.evaluateAndDispatch(
              {
                agencyId: "ttc",
                generatedAt: now,
                freshness: "live",
                alerts: phase === "active" ? [alert] : [],
              },
              now,
            );
            expect(summary.activePushesSent + summary.clearedPushesSent).toBe(0);
            const delivery = yield* repo.getDelivery("ttc", alert.id, sub.id);
            expect(delivery?.status ?? null).toBe(phase === "active" ? null : "active_sent");
          }).pipe(Effect.provide(layer)),
        );
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            stage: "push",
            phase,
            agencyId: "ttc",
            alertId: "closure",
            outcome: "rejected",
            statusCode: 503,
            observedAt: expect.any(Number),
            elapsedMs: expect.any(Number),
          }),
        );
        const logs = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
        for (const secret of [sub.id, sub.endpoint, sub.p256dh, sub.auth])
          expect(logs).not.toContain(secret);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );
});

describe("invocation budget deferral", () => {
  it("retries deferred recipients next cycle while deduping accepted sends and retaining subscriptions", async () => {
    const now = Date.parse("2026-10-09T12:00:00Z");
    const upstream = vi.fn(async () => new Response(null, { status: 201 }));
    const mockVapid = createMockVapidClient(async (_sub, _payload, options) => {
      const response = await options!.fetch!("https://push.example.test/send");
      return { success: response.ok, statusCode: response.status, expired: false };
    });
    const repository = memoryRepository();
    const dependencies = Layer.merge(repository, mockVapid);
    const layer = Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
      Layer.provide(dependencies),
    );
    const snapshot: AgencySnapshot = {
      agencyId: "fictional",
      generatedAt: now,
      freshness: "live",
      alerts: [
        {
          id: "incident",
          title: "Line A suspended",
          kind: "suspension",
          severity: "severe",
          lifecycle: "active",
          scope: "line",
          affectedLineIds: ["A"],
          startsAt: now,
          updatedAt: now,
        },
      ],
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        for (const id of ["one", "two", "three"])
          yield* repo.upsertSubscription({
            id,
            endpoint: `https://push.example.test/${id}`,
            p256dh: "fictional-key",
            auth: "fictional-auth",
            timezone: "UTC",
            favouriteLines: [{ agencyId: "fictional", lineId: "A" }],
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
            createdAt: now,
            updatedAt: now,
          });
        const firstIo = createCloudflareInvocationIo({ fetch: upstream as typeof fetch, limit: 2 });
        const first = yield* evaluator.evaluateAndDispatch(snapshot, now, {
          sendOptions: firstIo.sendOptions,
        });
        expect(first.activePushesSent).toBe(2);
        expect(first.expiredSubscriptionsPruned).toBe(0);
        const nextIo = createCloudflareInvocationIo({ fetch: upstream as typeof fetch, limit: 2 });
        const next = yield* evaluator.evaluateAndDispatch(snapshot, now, {
          sendOptions: nextIo.sendOptions,
        });
        expect(next.activePushesSent).toBe(1);
        expect(next.expiredSubscriptionsPruned).toBe(0);
        expect(yield* repo.getActiveSubscriptions()).toHaveLength(3);
        for (const id of ["one", "two", "three"])
          expect(
            (yield* repo.getDeliveriesForSubscription("fictional", id)).filter(
              (row) => row.status === "active_sent",
            ),
          ).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("rotates the recipient start so a persistent rejection cannot starve later recipients", async () => {
    const now = Date.parse("2026-10-09T12:00:00Z");
    const attempted: string[] = [];
    const upstream = vi.fn(async (url: string) => {
      const id = new URL(url).pathname.slice(1);
      attempted.push(id);
      return new Response(null, { status: id === "one" ? 503 : 201 });
    });
    const mockVapid = createMockVapidClient(async (sub, _payload, options) => {
      const response = await options!.fetch!(sub.endpoint);
      return { success: response.ok, statusCode: response.status, expired: false };
    });
    const repository = memoryRepository();
    const dependencies = Layer.merge(repository, mockVapid);
    const layer = Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
      Layer.provide(dependencies),
    );
    const snapshot: AgencySnapshot = {
      agencyId: "fictional",
      generatedAt: now,
      freshness: "live",
      alerts: [
        {
          id: "incident",
          title: "Line A suspended",
          kind: "suspension",
          severity: "severe",
          lifecycle: "active",
          scope: "line",
          affectedLineIds: ["A"],
          startsAt: now,
          updatedAt: now,
        },
      ],
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        for (const id of ["one", "two", "three"])
          yield* repo.upsertSubscription({
            id,
            endpoint: `https://push.example.test/${id}`,
            p256dh: "fictional-key",
            auth: "fictional-auth",
            timezone: "UTC",
            favouriteLines: [{ agencyId: "fictional", lineId: "A" }],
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
            createdAt: now,
            updatedAt: now,
          });

        for (const recipientOffset of [0, 1, 2]) {
          const io = createCloudflareInvocationIo({
            fetch: upstream as typeof fetch,
            limit: 1,
          });
          const summary = yield* evaluator.evaluateAndDispatch(snapshot, now, {
            sendOptions: io.sendOptions,
            recipientOffset,
          });
          expect(summary.activePushesSent).toBe(recipientOffset === 0 ? 0 : 1);
        }
      }).pipe(Effect.provide(layer)),
    );

    // The first subscriber always rejects, but each later cadence puts the
    // next subscriber at the head of the one-request invocation budget.
    expect(attempted).toEqual(["one", "two", "three"]);
  });
});

it("uses fresh per-call subscription snapshots without rereading or capturing them", async () => {
  const { SubscriptionStorageError } =
    await import("~/infrastructure/storage/SubscriptionRepository");
  const read = vi.fn(() =>
    Effect.fail(new SubscriptionStorageError({ message: "unexpected read" })),
  );
  const repository = Layer.effect(
    SubscriptionRepository,
    Effect.gen(function* () {
      const memory = yield* SubscriptionRepository;
      return { ...memory, getActiveSubscriptions: read };
    }).pipe(Effect.provide(memoryRepository())),
  );
  const layer = createLiveAlertEvaluatorService().pipe(
    Layer.provide(
      Layer.merge(
        repository,
        createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
      ),
    ),
  );
  const subscription: PushSubscriptionRecord = {
    id: "cycle-subscriber",
    endpoint: "https://example.test/cycle-push",
    auth: "fictional",
    p256dh: "fictional",
    favouriteLines: [{ agencyId: "sample", lineId: "A" }],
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
    timezone: "America/Toronto",
    createdAt: 0,
    updatedAt: 0,
  };
  const snapshot: AgencySnapshot = {
    agencyId: "sample",
    freshness: "live",
    generatedAt: 0,
    alerts: [],
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const evaluator = yield* AlertEvaluatorService;
      const first = yield* evaluator.evaluateAndDispatch(snapshot, 0, {
        subscriptions: [subscription],
      });
      const second = yield* evaluator.evaluateAndDispatch(snapshot, 0, { subscriptions: [] });
      expect(first.subscriptionsChecked).toBe(1);
      expect(second.subscriptionsChecked).toBe(0);
      expect(read).not.toHaveBeenCalled();
      const fallback = yield* Effect.exit(evaluator.evaluateAndDispatch(snapshot, 0));
      expect(fallback._tag).toBe("Failure");
      expect(read).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer)),
  );
});

describe("locale-aware notification delivery history", () => {
  it("does not resend a translated article and silently retires old-language history on an empty snapshot", async () => {
    const now = Date.parse("2026-08-19T12:00:00Z");
    const sent: PushPayload[] = [];
    const subscription: PushSubscriptionRecord = {
      id: "locale-subscription",
      endpoint: "https://push.example/device",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [{ agencyId: "metro", lineId: "A" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "07:30", end: "09:30" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const englishAlert: AgencyAlert = {
      id: "https://operator.example/e/1042",
      kind: "suspension",
      scope: "line",
      affectedLineIds: ["A"],
      title: "Central station detour",
      description: "Service is rerouted near Central station.",
      incidentIdentity: { namespace: "service-updates", value: "1042" },
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const frenchAlert: AgencyAlert = {
      ...englishAlert,
      id: "https://operator.example/f/1042",
      title: "Déviation à la station Centrale",
      description: "Le service est dévié près de la station Centrale.",
    };
    const repository = memoryRepository();
    const transport = createMockVapidClient(async (_sub, payload) => {
      sent.push(payload);
      return { success: true, statusCode: 201, expired: false };
    });
    const dependencies = Layer.merge(repository, transport);
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "english-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: now - 60_000,
          lineId: "A",
        });

        const summary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [frenchAlert] },
          now,
          { locale: "fr-CA" },
        );
        const oldDelivery = yield* repo.getDelivery("metro", englishAlert.id, subscription.id);
        const newDelivery = yield* repo.getDelivery("metro", frenchAlert.id, subscription.id);

        expect(summary).toMatchObject({ activePushesSent: 0, clearedPushesSent: 0 });
        expect(oldDelivery?.status).toBe("active_sent");
        expect(oldDelivery?.locale).toBe("en-CA");
        expect(newDelivery).toBeNull();
        expect(incidentKeyForAlert("metro", englishAlert)).toBe(
          incidentKeyForAlert("metro", frenchAlert),
        );
        expect(sent).toHaveLength(0);

        yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now + 30_000, freshness: "stale", alerts: [] },
          now + 30_000,
          { locale: "fr-CA" },
        );
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "active_sent",
        );

        const recovery = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now + 60_000, freshness: "live", alerts: [] },
          now + 60_000,
          { locale: "fr-CA" },
        );
        expect(recovery.clearedPushesSent).toBe(0);
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "cleared_silent",
        );
        expect(sent).toHaveLength(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.each(["A", "B"] as const)(
    "silently clears an ended configured article while another incident remains on line %s",
    async (currentLineId) => {
      const now = Date.parse("2026-08-19T12:00:00Z");
      const subscription: PushSubscriptionRecord = {
        id: `v2-reconcile-${currentLineId}`,
        endpoint: `https://push.example/v2-reconcile-${currentLineId}`,
        p256dh: "public-key",
        auth: "auth-key",
        locale: "fr-CA",
        timezone: "America/Toronto",
        favouriteLines: [
          { agencyId: "metro", lineId: "A" },
          { agencyId: "metro", lineId: "B" },
        ],
        favouriteStations: [],
        favouriteSurfaceRoutes: [],
        commuteSchedules: [
          {
            id: "workday",
            label: "Workday",
            enabled: true,
            days: [3],
            start: "07:30",
            end: "09:30",
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      const englishAlert: AgencyAlert = {
        id: `english-article-${currentLineId}`,
        incidentIdentity: { namespace: "updates", value: "article-A" },
        kind: "suspension",
        scope: "line",
        affectedLineIds: ["A"],
        title: "Line A suspended",
        severity: "severe",
        lifecycle: "active",
        startsAt: now,
        updatedAt: now,
      };
      const frenchAlert: AgencyAlert = {
        ...englishAlert,
        id: `french-article-${currentLineId}`,
        incidentIdentity: { namespace: "updates", value: "article-B" },
        affectedLineIds: [currentLineId],
        title: `Circuit ${currentLineId} suspendu`,
      };
      const repository = memoryRepository();
      const dependencies = Layer.merge(
        repository,
        createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
      );
      const layer = Layer.merge(
        dependencies,
        createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(subscription);
          yield* repo.recordDelivery({
            id: "old-configured-delivery",
            agencyId: "metro",
            alertId: englishAlert.id,
            incidentKey: incidentKeyForAlert("metro", englishAlert),
            subscriptionId: subscription.id,
            locale: "en-CA",
            status: "active_sent",
            deliveredAt: now - 60_000,
            lineId: "A",
          });

          const summary = yield* evaluator.evaluateAndDispatch(
            { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [frenchAlert] },
            now,
            { locale: "fr-CA" },
          );

          expect(summary.activePushesSent).toBe(1);
          expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
            "cleared_silent",
          );
          expect((yield* repo.getDelivery("metro", frenchAlert.id, subscription.id))?.status).toBe(
            "active_sent",
          );
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it("silently clears a legacy route delivery when no current severe alert affects that route", async () => {
    const now = Date.parse("2026-08-19T12:00:00Z");
    const subscription: PushSubscriptionRecord = {
      id: "route-target-subscription",
      endpoint: "https://push.example/route-target",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [],
      favouriteStations: [],
      favouriteSurfaceRoutes: [
        { agencyId: "metro", routeId: "42" },
        { agencyId: "metro", routeId: "43" },
      ],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "07:30", end: "09:30" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const englishAlert: AgencyAlert = {
      id: "english-route-42",
      kind: "suspension",
      scope: "route",
      affectedRouteIds: ["42"],
      title: "Route 42 suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const frenchAlert: AgencyAlert = {
      ...englishAlert,
      id: "french-route-43",
      affectedRouteIds: ["43"],
      title: "Route 43 suspended",
    };
    const repository = memoryRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "old-route-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: now - 60_000,
          routeId: "42",
        });

        const summary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [frenchAlert] },
          now,
          { locale: "fr-CA" },
        );

        expect(summary.activePushesSent).toBe(1);
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "cleared_silent",
        );
        expect((yield* repo.getDelivery("metro", frenchAlert.id, subscription.id))?.status).toBe(
          "active_sent",
        );
      }).pipe(Effect.provide(layer)),
    );
  });

  it("keeps a targetless legacy row while any severe incident remains, then clears it on empty", async () => {
    const now = Date.parse("2026-08-19T12:00:00Z");
    const subscription: PushSubscriptionRecord = {
      id: "generic-target-subscription",
      endpoint: "https://push.example/generic-target",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [{ agencyId: "metro", lineId: "A" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "07:30", end: "09:30" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const englishAlert: AgencyAlert = {
      id: "english-generic-target",
      kind: "suspension",
      scope: "network",
      title: "Central station service suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const unrelatedAlert: AgencyAlert = {
      ...englishAlert,
      id: "french-line-b",
      scope: "line",
      affectedLineIds: ["B"],
      title: "Line B suspended",
    };
    const repository = memoryRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "old-generic-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: now - 60_000,
        });

        yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [unrelatedAlert] },
          now,
          { locale: "fr-CA" },
        );
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "active_sent",
        );

        yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now + 60_000, freshness: "live", alerts: [] },
          now + 60_000,
          { locale: "fr-CA" },
        );
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "cleared_silent",
        );
      }).pipe(Effect.provide(layer)),
    );
  });

  it("refreshes locale evidence when an active alert remains under the same upstream ID", async () => {
    const now = Date.parse("2026-08-19T12:00:00Z");
    const subscription: PushSubscriptionRecord = {
      id: "stable-id-subscription",
      endpoint: "https://push.example/stable-id",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [{ agencyId: "metro", lineId: "A" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "07:30", end: "09:30" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const englishAlert: AgencyAlert = {
      id: "stable-operator-id",
      kind: "suspension",
      scope: "line",
      affectedLineIds: ["A"],
      title: "Central station suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const frenchAlert = { ...englishAlert, title: "Service interrompu à la station Centrale" };
    const sent: PushPayload[] = [];
    const repository = memoryRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_sub, payload) => {
        sent.push(payload);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "english-stable-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: now - 60_000,
          lineId: "A",
        });

        const summary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [frenchAlert] },
          now,
          { locale: "fr-CA" },
        );
        const current = yield* repo.getDelivery("metro", englishAlert.id, subscription.id);

        expect(summary.activePushesSent).toBe(1);
        expect(summary.clearedPushesSent).toBe(0);
        expect(current).toMatchObject({
          status: "active_sent",
          locale: "fr-CA",
          incidentKey: incidentKeyForAlert("metro", frenchAlert),
        });

        const nextSummary = yield* evaluator.evaluateAndDispatch(
          {
            agencyId: "metro",
            generatedAt: now + 60_000,
            freshness: "live",
            alerts: [frenchAlert],
          },
          now + 60_000,
          { locale: "fr-CA" },
        );

        expect(nextSummary.activePushesSent).toBe(0);
        expect(sent).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("preserves a rejected line-A alert while active, then reconciles it when only line B remains", async () => {
    const now = Date.parse("2026-08-19T12:00:00Z");
    const subscription: PushSubscriptionRecord = {
      id: "rejected-locale-subscription",
      endpoint: "https://push.example/rejected-locale",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [
        { agencyId: "metro", lineId: "A" },
        { agencyId: "metro", lineId: "B" },
      ],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "07:30", end: "09:30" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const englishAlert: AgencyAlert = {
      id: "source-id-a",
      kind: "suspension",
      scope: "line",
      affectedLineIds: ["A"],
      title: "Central station suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: now,
      updatedAt: now,
    };
    const frenchAlertA: AgencyAlert = {
      ...englishAlert,
      title: "Service interrompu à la station Centrale",
    };
    const frenchAlertB: AgencyAlert = {
      ...frenchAlertA,
      id: "source-id-b",
      affectedLineIds: ["B"],
      title: "Line B suspended near Central station",
    };
    const attempted: PushPayload[] = [];
    const repository = memoryRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_sub, payload) => {
        attempted.push(payload);
        return payload.title.includes("Service interrompu")
          ? { success: false, statusCode: 503, expired: false }
          : { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "accepted-english-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: now - 60_000,
          lineId: "A",
        });

        const rejectedSummary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now, freshness: "live", alerts: [frenchAlertA] },
          now,
          { locale: "fr-CA" },
        );
        const afterRejectedPush = yield* repo.getDelivery(
          "metro",
          frenchAlertA.id,
          subscription.id,
        );

        expect(rejectedSummary.activePushesSent).toBe(0);
        expect(afterRejectedPush).toMatchObject({
          status: "active_sent",
          locale: "en-CA",
          incidentKey: incidentKeyForAlert("metro", englishAlert),
        });

        const churnSummary = yield* evaluator.evaluateAndDispatch(
          {
            agencyId: "metro",
            generatedAt: now + 120_000,
            freshness: "live",
            alerts: [frenchAlertB],
          },
          now + 120_000,
          { locale: "fr-CA" },
        );
        const oldDelivery = yield* repo.getDelivery("metro", englishAlert.id, subscription.id);
        const newDelivery = yield* repo.getDelivery("metro", frenchAlertB.id, subscription.id);

        expect(churnSummary).toMatchObject({ activePushesSent: 1, clearedPushesSent: 0 });
        expect(oldDelivery).toMatchObject({ status: "cleared_silent", locale: "en-CA" });
        expect(newDelivery).toMatchObject({
          status: "active_sent",
          locale: "fr-CA",
          incidentKey: incidentKeyForAlert("metro", frenchAlertB),
        });
        expect(attempted).toHaveLength(2);

        const unrelatedSummary = yield* evaluator.evaluateAndDispatch(
          {
            agencyId: "metro",
            generatedAt: now + 180_000,
            freshness: "live",
            alerts: [frenchAlertB],
          },
          now + 180_000,
          { locale: "fr-CA" },
        );
        expect(unrelatedSummary.activePushesSent).toBe(0);
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "cleared_silent",
        );
        expect((yield* repo.getDelivery("metro", frenchAlertB.id, subscription.id))?.status).toBe(
          "active_sent",
        );
        expect(attempted).toHaveLength(2);

        const emptySummary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: now + 240_000, freshness: "live", alerts: [] },
          now + 240_000,
          { locale: "fr-CA" },
        );
        expect(emptySummary.clearedPushesSent).toBe(1);
        expect((yield* repo.getDelivery("metro", frenchAlertB.id, subscription.id))?.status).toBe(
          "cleared_sent",
        );
        expect(attempted).toHaveLength(3);
        expect(attempted[2]?.title).toContain("Service rétabli");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("preserves old-locale evidence through an inactive commute before a new-locale ID-churn push", async () => {
    const inactiveAt = Date.parse("2026-08-19T12:00:00Z");
    const activeAt = Date.parse("2026-08-19T13:00:00Z");
    const subscription: PushSubscriptionRecord = {
      id: "inactive-locale-subscription",
      endpoint: "https://push.example/inactive-locale",
      p256dh: "public-key",
      auth: "auth-key",
      locale: "fr-CA",
      timezone: "America/Toronto",
      favouriteLines: [{ agencyId: "metro", lineId: "A" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [
        { id: "workday", label: "Workday", enabled: true, days: [3], start: "08:30", end: "09:30" },
      ],
      createdAt: inactiveAt,
      updatedAt: inactiveAt,
    };
    const englishAlert: AgencyAlert = {
      id: "inactive-source-id-a",
      kind: "suspension",
      scope: "line",
      affectedLineIds: ["A"],
      title: "Central station suspended",
      severity: "severe",
      lifecycle: "active",
      startsAt: inactiveAt,
      updatedAt: inactiveAt,
    };
    const frenchAlertA: AgencyAlert = {
      ...englishAlert,
      title: "Service interrompu à la station Centrale",
    };
    const frenchAlertB: AgencyAlert = { ...frenchAlertA, id: "inactive-source-id-b" };
    const sent: PushPayload[] = [];
    const repository = memoryRepository();
    const dependencies = Layer.merge(
      repository,
      createMockVapidClient(async (_sub, payload) => {
        sent.push(payload);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery({
          id: "accepted-inactive-english-delivery",
          agencyId: "metro",
          alertId: englishAlert.id,
          incidentKey: incidentKeyForAlert("metro", englishAlert),
          subscriptionId: subscription.id,
          locale: "en-CA",
          status: "active_sent",
          deliveredAt: inactiveAt - 60_000,
          lineId: "A",
        });

        const inactiveSummary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: inactiveAt, freshness: "live", alerts: [frenchAlertA] },
          inactiveAt,
          { locale: "fr-CA" },
        );
        const afterInactiveCycle = yield* repo.getDelivery(
          "metro",
          frenchAlertA.id,
          subscription.id,
        );

        expect(inactiveSummary.activePushesSent).toBe(0);
        expect(afterInactiveCycle).toMatchObject({
          status: "active_sent",
          locale: "en-CA",
          incidentKey: incidentKeyForAlert("metro", englishAlert),
        });

        const activeSummary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: activeAt, freshness: "live", alerts: [frenchAlertB] },
          activeAt,
          { locale: "fr-CA" },
        );
        const oldDelivery = yield* repo.getDelivery("metro", englishAlert.id, subscription.id);
        const newDelivery = yield* repo.getDelivery("metro", frenchAlertB.id, subscription.id);

        expect(activeSummary).toMatchObject({ activePushesSent: 1, clearedPushesSent: 0 });
        expect(oldDelivery).toMatchObject({ status: "active_sent", locale: "en-CA" });
        expect(newDelivery).toMatchObject({ status: "active_sent", locale: "fr-CA" });
        expect(sent).toHaveLength(1);
        expect(sent[0]?.title).toContain("Service interrompu à la station Centrale");

        const emptySummary = yield* evaluator.evaluateAndDispatch(
          { agencyId: "metro", generatedAt: activeAt + 60_000, freshness: "live", alerts: [] },
          activeAt + 60_000,
          { locale: "fr-CA" },
        );
        expect(emptySummary.clearedPushesSent).toBe(1);
        expect((yield* repo.getDelivery("metro", englishAlert.id, subscription.id))?.status).toBe(
          "cleared_silent",
        );
        expect((yield* repo.getDelivery("metro", frenchAlertB.id, subscription.id))?.status).toBe(
          "cleared_sent",
        );
      }).pipe(Effect.provide(layer)),
    );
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
  const lineBSuspension: AgencyAlert = {
    ...lineASuspension,
    id: "elsewhere-alert",
    affectedLineIds: ["B"],
    title: "Line B suspended",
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

  it("pushes only complete-source severe alerts from a partial read", async () => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));

        yield* evaluator.evaluateAndDispatch(
          partialSnapshot([partialSourceNotice, lineASuspension]),
          now,
        );

        expect(yield* repo.getDelivery("fictional", "page-notice", "rider")).toBeNull();
      }).pipe(Effect.provide(layer)),
    );

    expect(sent.map((payload) => payload.data?.alertId)).toEqual(["current-alert"]);
  });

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

  it.each([
    { order: "page first", partialFirst: true },
    { order: "page last", partialFirst: false },
  ])(
    "pushes a notice merged from a partial and a complete source, $order",
    async ({ partialFirst }) => {
      const { sent, layer } = evaluatorHarness();
      const source = (url: string, coverage?: "partial"): AlertSource => ({
        type: "json",
        parser: "generic-alert-feed",
        url,
        coverage,
      });
      const page = source("https://sample.test/page", "partial");
      const feed = source("https://sample.test/feed");
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources: partialFirst ? [page, feed] : [feed, page],
          fetch: async () =>
            new Response(
              JSON.stringify([
                { id: "shared", title: "No service", route: "A", effect: "NO_SERVICE" },
              ]),
            ),
          now: () => now,
          timeZone: "UTC",
          manifest: { alertInterpretation: { routeLineMap: { A: "A" } } },
          hostingTarget: "cloudflare",
        }),
      );
      expect(snapshot).toMatchObject({ freshness: "stale", partialRead: true });
      expect(snapshot.alerts).toHaveLength(1);

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription({
            ...makeSubscription("rider"),
            favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "A" }],
          });
          yield* evaluator.evaluateAndDispatch(snapshot, now);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(1);
    },
  );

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
  const currentPage = advisoryPage(advisoryCard(" "));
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
    { failure: "answers 403", page: () => new Response(null, { status: 403 }) },
    { failure: "answers 503", page: () => new Response(null, { status: 503 }) },
    { failure: "is cut off", page: () => new Response(currentPage.slice(0, -20)) },
    {
      failure: "cannot be reached",
      page: () => {
        throw new TypeError("fetch failed");
      },
    },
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

  it.each([
    { history: "the rider's language", locale: "en-CA", inCommute: true, replacements: [] },
    { history: "an old language", locale: "fr-CA", inCommute: true, replacements: [] },
    {
      history: "an old language replaced by a new send",
      locale: "fr-CA",
      inCommute: true,
      replacements: [lineASuspension],
    },
    { history: "a closed commute window", locale: "en-CA", inCommute: false, replacements: [] },
  ] as const)(
    "recovers and clears nothing on a partial read with $history",
    async ({ locale, inCommute, replacements }) => {
      const { sent, layer } = evaluatorHarness();

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription({
            ...makeSubscription("rider"),
            commuteSchedules: inCommute ? [schedule] : [],
          });
          yield* repo.recordDelivery({
            ...makeDelivery("rider", "A", locale),
            incidentKey: incidentKeyForAlert("fictional", lineASuspension),
          });
          yield* repo.recordDelivery({
            ...makeDelivery("rider", "A", locale),
            id: "unrelated",
            alertId: "other-alert",
          });

          // An eligible alert elsewhere carries the read past the nothing-to-send return.
          const summary = yield* evaluator.evaluateAndDispatch(
            partialSnapshot([lineBSuspension, ...replacements]),
            now,
          );

          expect(summary.clearedPushesSent).toBe(0);
          for (const alertId of ["ended-alert", "other-alert"]) {
            expect((yield* repo.getDelivery("fictional", alertId, "rider"))?.status).toBe(
              "active_sent",
            );
          }
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(replacements.length);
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

  it.each([
    { store: "memory", name: "under its old ID", id: "current-alert" },
    { store: "memory", name: "under a new ID", id: "reissued-alert" },
    { store: "SQL", name: "under its old ID", id: "current-alert" },
    { store: "SQL", name: "under a new ID", id: "reissued-alert" },
  ])(
    "pushes a notice again when it returns $name after an empty board ($store)",
    async ({ store, id }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const week = 7 * 24 * 60 * 60 * 1000;
      const live = (alerts: AgencyAlert[]) => ({ ...emptyLiveSnapshot, alerts });

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));

          yield* evaluator.evaluateAndDispatch(live([lineASuspension]), now);
          const empty = yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);
          expect(empty).toMatchObject({ activePushesSent: 0, clearedPushesSent: 0 });

          const returned = live([{ ...lineASuspension, id }]);
          for (const offset of [week, week + 60_000])
            yield* evaluator.evaluateAndDispatch(returned, now + offset);
          expect(sent.map((payload) => payload.data?.alertId)).toEqual(["current-alert", id]);

          const cleared = yield* evaluator.evaluateAndDispatch(live([]), now + week + 120_000);
          expect(cleared.clearedPushesSent).toBe(1);
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  type Return = "rejected" | "backing off" | "off the rider's line" | "raced by a stale read";

  it.each(
    (["memory", "SQL"] as const).flatMap((store) =>
      (
        [
          ["rejected", "current-alert"],
          ["rejected", "reissued-alert"],
          ["backing off", "current-alert"],
          ["backing off", "reissued-alert"],
          ["off the rider's line", "current-alert"],
          ["raced by a stale read", "current-alert"],
          ["raced by a stale read", "reissued-alert"],
        ] satisfies [Return, string][]
      ).map(([outcome, id]) => ({ store, outcome, id })),
    ),
  )(
    "sends one all-clear after a returning notice is $outcome as $id ($store)",
    async ({ store, outcome, id }) => {
      let rejecting = false;
      const repository = store === "SQL" ? await sqlRepository() : memoryRepository();
      const dependencies = Layer.merge(
        repository,
        createMockVapidClient(async () => ({
          success: !rejecting,
          statusCode: rejecting ? 503 : 201,
          expired: false,
        })),
      );
      const layer = Layer.merge(
        dependencies,
        createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
      );
      const live = (alerts: AgencyAlert[]) => ({ ...emptyLiveSnapshot, alerts });
      const returned = { ...lineASuspension, id };

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          yield* evaluator.evaluateAndDispatch(live([lineASuspension]), now);
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);
          const delivered = yield* repo.getDeliveriesForSubscriptions("fictional", ["rider"]);
          let sentWhileBackingOff = 0;

          if (outcome === "rejected") {
            rejecting = true;
            yield* evaluator.evaluateAndDispatch(live([returned]), now + 120_000);
          } else if (outcome === "backing off") {
            // Another notice's rejected push starts the backoff without recovering anything.
            rejecting = true;
            const other = { ...lineASuspension, id: "other", affectedLineIds: ["A", "C"] };
            yield* evaluator.evaluateAndDispatch(
              { ...partialSnapshot([other]), partialCoverage: undefined },
              now + 120_000,
            );
            rejecting = false;
            const held = yield* evaluator.evaluateAndDispatch(live([returned]), now + 121_000);
            sentWhileBackingOff = held.activePushesSent;
          } else if (outcome === "off the rider's line") {
            yield* evaluator.evaluateAndDispatch(
              live([{ ...returned, affectedLineIds: ["B"] }]),
              now + 120_000,
            );
          } else {
            yield* evaluator.evaluateAndDispatch(live([returned]), now + 120_000);
            rejecting = true;
            yield* evaluator.evaluateAndDispatch(live([returned]), now + 121_000, {
              repository: {
                ...repo,
                getDeliveriesForSubscriptions: () => Effect.succeed(delivered),
              },
            });
          }
          rejecting = false;
          expect(sentWhileBackingOff).toBe(0);

          const gone = yield* evaluator.evaluateAndDispatch(live([]), now + 2 * day);
          expect(gone.clearedPushesSent).toBe(1);
          const after = yield* evaluator.evaluateAndDispatch(live([]), now + 2 * day + 60_000);
          expect(after.clearedPushesSent).toBe(0);
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.each(
    (["memory", "SQL"] as const).flatMap((store) =>
      (["deferred until after", "run as part of"] as const).flatMap((observation) =>
        ["current-alert", "reissued-alert"].map((id) => ({ store, observation, id })),
      ),
    ),
  )(
    "sends one all-clear when an empty read overlaps a return as $id, with the observation $observation the evaluation ($store)",
    async ({ store, observation, id }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const live = (alerts: AgencyAlert[]) => ({ ...emptyLiveSnapshot, alerts });

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          yield* evaluator.evaluateAndDispatch(live([lineASuspension]), now);
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);

          const emptyRead = Effect.orDie(
            evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 121_000),
          );
          const deferred: Effect.Effect<void>[] = [];
          // The other evaluation reads the board between the accepted push and the observation.
          yield* evaluator.evaluateAndDispatch(
            live([{ ...lineASuspension, id }]),
            now + 120_000,
            observation === "deferred until after"
              ? { deferAbsenceObservation: (pending) => deferred.push(pending) }
              : {
                  repository: {
                    ...repo,
                    reserveMutation: undefined,
                    completeDeliveryClaim: (claim, delivery) =>
                      repo.completeDeliveryClaim(claim, delivery).pipe(Effect.tap(() => emptyRead)),
                  },
                },
          );
          if (observation === "deferred until after") {
            yield* emptyRead;
            yield* Effect.forEach(deferred, (pending) => pending);
          }

          const gone = yield* evaluator.evaluateAndDispatch(live([]), now + 2 * day);
          expect(gone.clearedPushesSent).toBe(1);
          const after = yield* evaluator.evaluateAndDispatch(live([]), now + 2 * day + 60_000);
          expect(after.clearedPushesSent).toBe(0);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(3);
    },
  );

  it.each(["memory", "SQL"] as const)(
    "keeps a row pushed again after a late observation read it (%s)",
    async (store) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const live = (alerts: AgencyAlert[]) => ({ ...emptyLiveSnapshot, alerts });

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          const deferred: Effect.Effect<void>[] = [];
          yield* evaluator.evaluateAndDispatch(live([lineASuspension]), now);
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);
          yield* evaluator.evaluateAndDispatch(
            live([{ ...lineASuspension, id: "reissued-alert" }]),
            now + 120_000,
            { deferAbsenceObservation: (pending) => deferred.push(pending) },
          );
          // The old ID returns and empties again before the first return's observation lands.
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 180_000);
          yield* evaluator.evaluateAndDispatch(live([lineASuspension]), now + 240_000);
          yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 300_000);
          yield* Effect.forEach(deferred, (pending) => pending);

          const gone = yield* evaluator.evaluateAndDispatch(live([]), now + 2 * day);
          expect(gone.clearedPushesSent).toBe(1);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(4);
    },
  );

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

  it.each(
    (["memory", "SQL"] as const).flatMap((store) =>
      [true, false].map((afterEmptyBoard) => ({
        store,
        afterEmptyBoard,
        timing: afterEmptyBoard ? "after an empty board" : "without an empty board",
      })),
    ),
  )(
    "reports the first line resumed when a notice re-sent $timing moves to another line ($store)",
    async ({ store, afterEmptyBoard }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const live = (alerts: AgencyAlert[]) => ({ ...emptyLiveSnapshot, alerts });
      const first = { ...lineASuspension, id: "first-copy" };
      const returned = { ...lineASuspension, id: "returned-copy" };
      const moved = { ...lineBSuspension, id: "returned-copy" };

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription({
            ...freshSubscription("rider"),
            favouriteLines: [
              { agencyId: "fictional", lineId: "A" },
              { agencyId: "fictional", lineId: "B" },
            ],
          });
          const reads = [
            live([first]),
            ...(afterEmptyBoard ? [emptyBoardSnapshot] : []),
            live([returned]),
            live([moved]),
            live([]),
          ];
          for (const [tick, snapshot] of reads.entries())
            yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
        }).pipe(Effect.provide(layer)),
      );

      const resumed = sent.filter((payload) => payload.title.includes("Resumed"));
      expect(resumed.map((payload) => payload.data?.lineId).sort()).toEqual(["A", "B"]);
      // A returned notice pushes again only after an empty board.
      expect(sent.filter((payload) => !payload.title.includes("Resumed"))).toHaveLength(
        afterEmptyBoard ? 3 : 2,
      );
    },
  );

  // A read that dropped the hold would suppress the notice when it can next be sent.
  it.each([
    {
      read: "a partial read that cannot push it",
      between: partialSnapshot([{ ...lineASuspension, partialSourceOnly: true }]),
      commuting: true,
    },
    {
      read: "a read outside the commute",
      between: { ...emptyLiveSnapshot, alerts: [lineASuspension] },
      commuting: false,
    },
  ])("keeps the held rows through $read", async ({ between, commuting }) => {
    const { sent, layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        const rider = makeSubscription("rider");
        const live = { ...emptyLiveSnapshot, alerts: [lineASuspension] };
        yield* repo.upsertSubscription(rider);
        yield* evaluator.evaluateAndDispatch(live, now);
        yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);
        if (!commuting) yield* repo.upsertSubscription({ ...rider, commuteSchedules: [] });
        yield* evaluator.evaluateAndDispatch(between, now + 120_000);
        yield* repo.upsertSubscription(rider);
        yield* evaluator.evaluateAndDispatch(live, now + 180_000);
        expect(sent).toHaveLength(2);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("still recovers a notice that stays gone after an empty board", async () => {
    const { layer } = evaluatorHarness();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(
          { ...emptyLiveSnapshot, alerts: [lineASuspension] },
          now,
        );
        yield* evaluator.evaluateAndDispatch(emptyBoardSnapshot, now + 60_000);
        const next = yield* evaluator.evaluateAndDispatch(
          { ...emptyLiveSnapshot, alerts: [lineBSuspension] },
          now + 120_000,
        );
        expect(next.clearedPushesSent).toBe(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.each([
    { store: "memory", read: "nothing to send", others: [] },
    { store: "memory", read: "another alert", others: [lineBSuspension] },
    { store: "SQL", read: "nothing to send", others: [] },
    { store: "SQL", read: "another alert", others: [lineBSuspension] },
  ])(
    "retires a row absent for an hour of partial reads with $read silently, then pushes a recurrence ($store)",
    async ({ store, others }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          const read = (alerts: AgencyAlert[], at: number) =>
            evaluator.evaluateAndDispatch(partialSnapshot(alerts), at);
          const status = Effect.map(
            repo.getDelivery("fictional", "current-alert", "rider"),
            (row) => row?.status,
          );

          yield* read([lineASuspension], now);
          yield* read(others, now + 60_000);
          yield* read(others, now + 60_000 + hour - 1);
          expect(yield* status).toBe("active_sent");
          yield* read(others, now + 60_000 + hour);
          expect(yield* status).toBe("cleared_silent");
          yield* read([lineASuspension], now + 120_000 + hour);
          expect(yield* status).toBe("active_sent");
        }).pipe(Effect.provide(layer)),
      );

      expect(sent.map((payload) => payload.data?.alertId)).toEqual([
        "current-alert",
        "current-alert",
      ]);
    },
  );

  it.each(
    ["memory", "SQL"].flatMap((store) => [
      { store, hours: 1 },
      { store, hours: 22 },
    ]),
  )(
    "pushes a headline each day it returns for $hours h of partial reads ($store)",
    async ({ store, hours }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          for (const start of [0, day, 2 * day]) {
            const reads: [AgencyAlert[], number][] = [
              [[lineASuspension], start],
              [[], start + hours * hour],
              [[], start + (hours + 1) * hour],
            ];
            for (const [alerts, offset] of reads)
              yield* evaluator.evaluateAndDispatch(partialSnapshot(alerts), now + offset);
          }
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(3);
    },
  );

  it.each<{ sighting: string; alert: AgencyAlert }>([
    { sighting: "a churned upstream id", alert: { ...lineASuspension, id: "churned-alert" } },
    {
      sighting: "a rewritten partial-source copy",
      alert: { ...lineASuspension, title: "Line A closed", partialSourceOnly: true },
    },
  ])("restarts the absence period after $sighting", async ({ alert }) => {
    const { sent, layer } = evaluatorHarness(await sqlRepository());

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        const reads: [AgencyAlert[], number][] = [
          [[lineASuspension], 0],
          [[], 60_000],
          [[alert], hour / 2],
          [[], hour / 2 + 60_000],
          [[], hour + 120_000],
        ];
        for (const [alerts, offset] of reads)
          yield* evaluator.evaluateAndDispatch(partialSnapshot(alerts), now + offset);

        expect((yield* repo.getDelivery("fictional", "current-alert", "rider"))?.status).toBe(
          "active_sent",
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toHaveLength(1);
  });

  it.each(
    ["memory", "SQL"].flatMap((store) => [
      {
        store,
        failure: "holds only archived cards",
        page: () => new Response(advisoryPage(advisoryCard("Completed Advisories"))),
      },
      { store, failure: "answers 403", page: () => new Response(null, { status: 403 }) },
    ]),
  )(
    "pushes a repeated feed headline after the first left, while the page $failure ($store)",
    async ({ store, page }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const read = (ids: string[], respond: () => Response) =>
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources: [
            { type: "gtfs-rt", url: "https://sample.test/feed", format: "json" },
            supplementaryPage,
          ],
          fetch: async (input) =>
            String(input).endsWith("/feed")
              ? new Response(
                  JSON.stringify({
                    header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
                    entity: ids.map((id) => ({
                      id,
                      alert: {
                        effect: "NO_SERVICE",
                        informed_entity: [{ route_id: "A" }],
                        header_text: { translation: [{ text: "Route A missed trip" }] },
                      },
                    })),
                  }),
                )
              : respond(),
          now: () => now,
          timeZone: "UTC",
          manifest: { alertInterpretation: { routeLineMap: { A: "A" } } },
          hostingTarget: "cloudflare",
        });

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          let cleared = 0;
          const tick = (ids: string[], at: number, respond = page) =>
            Effect.gen(function* () {
              const snapshot = yield* read(ids, respond);
              const summary = yield* evaluator.evaluateAndDispatch(snapshot, now + at);
              cleared += summary.clearedPushesSent;
            });
          const status = (alertId: string) =>
            Effect.map(repo.getDelivery("fictional", alertId, "rider"), (row) => row?.status);

          yield* tick(["morning"], 0);
          yield* tick([], 60_000);
          yield* tick([], 60_000 + day);
          expect(yield* status("morning")).toBe("cleared_silent");
          yield* tick(["evening"], 3 * day);

          const restored = () => new Response(currentPage);
          yield* tick([], 3 * day + 60_000, restored);
          expect(yield* status("evening")).toBe("active_sent");
          yield* tick([], 4 * day + 60_000, restored);
          expect(yield* status("evening")).toBe("cleared_silent");
          expect(cleared).toBe(0);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent.map((payload) => payload.data?.alertId)).toEqual(["morning", "evening"]);
    },
  );

  /** A bare alert list whose notices share one header and no scope, so only their text differs. */
  const readAlertList = (notices: readonly (readonly [id: number, text: string])[]) => {
    const text = (value: string) => ({ Translation: [{ Text: value, Language: "en" }] });
    return fetchAgencyAlerts({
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
          rules: [
            {
              match: { effects: ["UNKNOWN_EFFECT"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      fetch: async () =>
        new Response(
          JSON.stringify(
            notices.map(([id, description]) => ({
              Id: id,
              Alert: {
                HeaderText: text("Rider notice"),
                DescriptionText: text(description),
              },
            })),
          ),
        ),
      now: () => now,
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    });
  };

  it.each(["memory", "SQL"])(
    "pushes every notice of a bare alert list without a false recovery (%s)",
    async (store) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const first = [1, "North entrance closed."] as const;
      const second = [2, "South entrance closed."] as const;
      const edited = [2, "Both entrances closed."] as const;
      const standing = [3, "Platform change."] as const;
      const reissued = [4, "North entrance closed."] as const;

      const pushes = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          const counts: [active: number, cleared: number][] = [];
          const reads = [
            [standing],
            [standing, first],
            [standing, first, second],
            // An edit pushes again and recovers nothing.
            [standing, first, edited],
            // An empty list is stale: it recovers nothing, and what returns pushes again.
            [],
            [standing, first, edited],
            [standing, reissued, edited],
          ];
          for (const [tick, notices] of reads.entries()) {
            const snapshot = yield* readAlertList(notices);
            const summary = yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
            counts.push([summary.activePushesSent, summary.clearedPushesSent]);
          }
          return counts;
        }).pipe(Effect.provide(layer)),
      );

      expect(pushes).toEqual([
        [1, 0],
        [1, 0],
        [1, 0],
        [1, 0],
        [0, 0],
        [3, 0],
        [0, 0],
      ]);
      expect(sent).toHaveLength(7);
    },
  );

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
  const pierStop = { AgencyId: "x", StopId: "pier" };

  const platform = { AgencyId: "x", StopId: "platform-hub" };
  const rider = (favourite: "line" | "route" | "station"): PushSubscriptionRecord => ({
    ...freshSubscription(favourite),
    favouriteLines: favourite === "line" ? [{ agencyId: "fictional", lineId: "A" }] : [],
    favouriteSurfaceRoutes: favourite === "route" ? [{ agencyId: "fictional", routeId: "R1" }] : [],
    favouriteStations:
      favourite === "station" ? [{ agencyId: "fictional", stationName: "Hub" }] : [],
  });

  type StaffNotices = Parameters<typeof readStaffNotices>[0];
  const onRoute = { AgencyId: "x", RouteId: "R1" };
  const offRoute = { AgencyId: "x", RouteId: "R2" };
  const ended = { ActivePeriod: [{ Start: now / 1000 - 600, End: now / 1000 - 60 }] };
  /** Always listed, so a removed notice leaves a complete, non-empty read. */
  const reminder = [90, "Mind the gap.", [{ AgencyId: "x" }]] as const;
  const original: StaffNotices[number] = [1, "Trains suspended.", [onRoute]];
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
  const hubClosedStop = (id: number, text: string, ...more: readonly object[]) =>
    [id, text, [hubStop, ...more]] as const;

  // Notices read as a numbered list change their id with every edit.
  describe.each(["memory", "SQL"])("after a numbered notice is edited or leaves (%s)", (store) => {
    const heardBy = async (
      favourite: "line" | "route" | "station",
      reads: readonly StaffNotices[],
      subscription?: PushSubscriptionRecord,
    ) => heard(await replaySent(store, favourite, reads, subscription));

    it.each([
      {
        edit: "delay wording, stop only",
        reads: [[closure], [hubDelayed], [hubDelayed], []],
        expected: [["push"], ["update"], [], []],
      },
      {
        edit: "delay wording, the route moves to another line",
        reads: [[closure], [[2, "Hub trains delayed.", [hubStop, offRoute]]], []],
        expected: [["push"], ["update"], []],
      },
      {
        edit: "a station-naming route notice moved to another line as a delay",
        reads: [
          [[1, "Hub station closed.", [onRoute]]],
          [[2, "Hub station delayed.", [offRoute]]],
          [],
        ],
        expected: [["push"], ["update"], []],
      },
      {
        edit: "delay wording at the stop, the route moves to another line",
        reads: [
          [[1, "Hub closed.", [hubStop, onRoute]]],
          [[2, "Hub trains delayed.", [hubStop, offRoute]]],
          [],
        ],
        expected: [["push"], ["update"], []],
      },
      {
        edit: "an end time, stop only",
        reads: [[closure], [hubClosedStop(2, "Hub closed until noon.")], []],
        expected: [["push"], ["push"], ["resumed"]],
      },
      {
        edit: "an end time, the route moves to another line",
        reads: [[closure], [hubClosedStop(2, "Hub closed all day.", offRoute)], []],
        expected: [["push"], ["push"], ["resumed"]],
      },
    ] as const)(
      "gives a station rider no plain all-clear while the edit still covers the station: $edit",
      async ({ reads, expected }) => {
        expect(await heardBy("station", reads)).toEqual(expected);
      },
    );

    it("gives a station rider who also follows the line no plain all-clear for a delay edit", async () => {
      const heardTitles = await heardBy(
        "station",
        [[closure], [hubDelayed], [hubDelayed], []],
        hubRider(true),
      );

      expect(heardTitles.flat()).toEqual(["push", "update"]);
    });

    it("holds a station rider's all-clear while another notice at the station remains", async () => {
      const elevator = [3, "Hub elevator closed.", [hubStop]] as const;

      expect(await heardBy("station", [[closure, elevator], [elevator], [elevator], []])).toEqual([
        ["push", "push"],
        [],
        [],
        ["resumed"],
      ]);
    });

    it.each([
      { edit: "new wording", notice: [2, "Trains suspended until 5.", [onRoute]] },
      { edit: "one more route", notice: [2, "Trains suspended.", [onRoute, offRoute]] },
    ] as const)("pushes a still-severe edit with $edit and clears once", async ({ notice }) => {
      expect(await heardBy("line", [[original], [notice], [], []])).toEqual([
        ["push"],
        ["push"],
        ["resumed"],
        [],
      ]);
    });

    it("sends a station rider one all-clear after a closure at another station leaves", async () => {
      const hub = [1, "Hub closed.", [hubStop, onRoute]] as const;
      const pier = [3, "Pier closed.", [pierStop, onRoute]] as const;
      const heardTitles = await heardBy("station", [[hub, pier], [pier], [pier], []]);

      expect(heardTitles).toEqual([["push"], [], [], ["resumed"]]);
    });

    it.each([
      {
        case: "a line rider when the same words stay on another line",
        favourite: "line",
        reads: [
          [original, [2, "Trains suspended.", [offRoute]]],
          [[2, "Trains suspended.", [offRoute]]],
          [],
        ],
      },
      {
        case: "a station rider when the same words stay at another station",
        favourite: "station",
        reads: [
          [
            [1, "Elevator closed.", [hubStop]],
            [2, "Elevator closed.", [pierStop]],
          ],
          [[2, "Elevator closed.", [pierStop]]],
          [],
        ],
      },
      {
        case: "a line rider when the same words move to another line",
        favourite: "line",
        reads: [[original], [[2, "Trains suspended.", [offRoute]]], []],
      },
    ] as const)("sends one plain all-clear to $case", async ({ favourite, reads }) => {
      const heardTitles = (await heardBy(favourite, reads)).flat();

      expect(heardTitles).toEqual(["push", "resumed"]);
    });

    it("sends a line rider nothing when an operator-wide notice is edited to delay wording", async () => {
      const wide = [1, "Trains suspended.", [operator]] as const;
      const delayed = [2, "Trains delayed.", [operator]] as const;

      expect(await heardBy("line", [[wide], [delayed], [delayed], []])).toEqual([
        ["push"],
        [],
        [],
        [],
      ]);
    });

    it("does not hold recovery for a notice that keeps its own id", async () => {
      const published = ["feed-notice", "Trains delayed.", [onRoute]] as const;

      expect(await heardBy("line", [[original, published], [published]])).toEqual([
        ["push"],
        ["update"],
      ]);
    });

    it("recovers when the edit states an end already past", async () => {
      const over = [2, "Trains suspended earlier.", [onRoute], ended] as const;

      expect(await heardBy("line", [[original], [over]])).toEqual([["push"], ["resumed"]]);
    });
  });

  it.each(["normal", "degraded"] as const)(
    "sends no all-clear while a pushed notice is listed as %s",
    async (severity) => {
      const { sent, layer } = evaluatorHarness();
      // The same notice, rated lower by a changed rule rather than by its publisher.
      const lowered: AgencyAlert = { ...lineASuspension, kind: "information", severity };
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
    },
  );

  it("leaves other agencies' recovery to their own rules", async () => {
    const { layer } = evaluatorHarness();
    const lesser: AgencyAlert = {
      ...lineASuspension,
      id: "lesser",
      kind: "delay",
      severity: "degraded",
    };
    const liveRead = (alerts: AgencyAlert[]): AgencySnapshot => ({
      agencyId: "fictional",
      generatedAt: now,
      freshness: "live",
      alerts,
    });

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(liveRead([lineASuspension]), now);
        return yield* evaluator.evaluateAndDispatch(liveRead([lesser]), now + 60_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(summary.clearedPushesSent).toBe(1);
  });

  it.each([
    { order: "first", effect: 1, selectors: [operator, platform] },
    { order: "last", effect: 1, selectors: [platform, operator] },
    { order: "first", effect: undefined, selectors: [operator, platform] },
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

  it.each([
    { store: "memory", order: "first", selectors: [operator, hubStop, pierStop] },
    { store: "memory", order: "last", selectors: [hubStop, pierStop, operator] },
    { store: "SQL", order: "first", selectors: [operator, hubStop, pierStop] },
    { store: "SQL", order: "last", selectors: [hubStop, pierStop, operator] },
  ])(
    "pushes an operator-wide notice listing stops to every favourite, operator selector $order ($store)",
    async ({ store, selectors }) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const riders: PushSubscriptionRecord[] = [
        {
          ...freshSubscription("station"),
          favouriteLines: [],
          // Not among the listed stops.
          favouriteStations: [{ agencyId: "fictional", stationName: "Quarry" }],
        },
        freshSubscription("line"),
        {
          ...freshSubscription("route"),
          favouriteLines: [],
          favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "R1" }],
        },
      ];

      const statuses = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          for (const rider of riders) yield* repo.upsertSubscription(rider);
          const snapshot = yield* readStaffNotices([[1, "All trains are suspended.", selectors]]);
          yield* evaluator.evaluateAndDispatch(snapshot, now);
          return deriveLineStatuses(snapshot.alerts, ["A", "B"]);
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(3);
      expect([statuses.A?.severity, statuses.B?.severity]).toEqual(["severe", "severe"]);
    },
  );

  it.each(["memory", "SQL"])(
    "neither repeats a push nor recovers when a notice is renumbered (%s)",
    async (store) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );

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
    },
  );

  it.each([
    { standing: "the declared reminder", other: "Mind the gap.", cleared: 1 },
    { standing: "a reminder with added wording", other: "Mind the gap. Delays.", cleared: 0 },
    { standing: "another degraded notice", other: "Expect delays.", cleared: 0 },
  ])("sends $cleared station all-clear beside $standing", async ({ other, cleared }) => {
    const { layer } = evaluatorHarness();
    const reminder = [7, other, [operator]] as const;

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription({
          ...freshSubscription("rider"),
          favouriteLines: [],
          favouriteStations: [{ agencyId: "fictional", stationName: "Hub" }],
        });
        const closure = yield* readStaffNotices([[1, "Hub closed.", [hubStop]], reminder]);
        yield* evaluator.evaluateAndDispatch(closure, now);
        return yield* evaluator.evaluateAndDispatch(
          yield* readStaffNotices([reminder]),
          now + 60_000,
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(summary.clearedPushesSent).toBe(cleared);
  });

  /** Every notice shares one header and has no scope, so only its id and text tell them apart. */
  const readAdvisoryBoard = (notices: readonly (readonly [id: string, text: string])[]) =>
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [{ type: "gtfs-rt", url: "https://sample.test/board", advisoryBoard: true }],
      manifest: {
        alertInterpretation: {
          rules: [
            {
              match: { sourceField: "advisoryBoard", sourceValue: true },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      fetch: async () =>
        new Response(
          new Uint8Array(
            encodeFeed(
              now / 1000,
              notices.map(([id, text]) => {
                const translated = (value: string) => encodeMessage(1, encodeString(1, value));
                return encodeMessage(
                  2,
                  concatBuffers(
                    encodeString(1, id),
                    encodeMessage(
                      5,
                      concatBuffers(
                        encodeMessage(10, translated("Rider notice")),
                        encodeMessage(11, translated(text)),
                      ),
                    ),
                  ),
                );
              }),
            ),
          ),
        ),
      now: () => now,
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    });

  it.each(["memory", "SQL"])(
    "pushes an advisory-board notice listed after one that could absorb it (%s)",
    async (store) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const textless = ["standing", ""] as const;
      const outage = ["outage", "All trains stopped."] as const;
      const sharedId = [
        ["outage", "Station closed."],
        ["outage", "Elevator out of service."],
      ] as const;
      const sameText = ["copy", "All trains stopped."] as const;

      const pushes = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          const counts: number[] = [];
          const reads = [
            [textless],
            [textless, outage],
            [textless, outage, ...sharedId],
            [textless, outage, ...sharedId, sameText],
            [textless, outage, ...sharedId, sameText],
          ];
          for (const [tick, notices] of reads.entries()) {
            const snapshot = yield* readAdvisoryBoard(notices);
            const summary = yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
            counts.push(summary.activePushesSent);
          }
          return counts;
        }).pipe(Effect.provide(layer)),
      );

      expect(pushes).toEqual([1, 1, 2, 1, 0]);
      expect(sent).toHaveLength(5);
    },
  );

  it.each(["memory", "SQL"])(
    "pushes each advisory-board notice under one header and recovers each departure once (%s)",
    async (store) => {
      const { sent, layer } = evaluatorHarness(
        store === "SQL" ? await sqlRepository() : memoryRepository(),
      );
      const delays = ["standing", "Late night delays."] as const;
      const outage = ["outage", "All trains stopped."] as const;
      const edited = ["outage", "All trains stopped in both directions."] as const;
      const later = ["later", "Station closed."] as const;

      const pushes = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(freshSubscription("rider"));
          const counts: [active: number, cleared: number][] = [];
          const reads = [
            [delays, outage],
            [delays, outage],
            // One notice leaves while another is published, so nothing is clear yet.
            [outage],
            [edited],
            [],
            [],
            [later],
            [],
            [delays],
            [delays, outage],
            [delays],
            [],
          ];
          for (const [tick, notices] of reads.entries()) {
            const snapshot = yield* readAdvisoryBoard(notices);
            const summary = yield* evaluator.evaluateAndDispatch(snapshot, now + tick * 60_000);
            counts.push([summary.activePushesSent, summary.clearedPushesSent]);
          }
          return counts;
        }).pipe(Effect.provide(layer)),
      );

      expect(pushes).toEqual([
        [2, 0],
        [0, 0],
        [0, 0],
        [1, 0],
        [0, 1],
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 0],
        [1, 0],
        [0, 0],
        [0, 1],
      ]);
      expect(sent).toHaveLength(9);
    },
  );

  it.each([
    { read: "nothing to send", others: [] },
    { read: "another alert", others: [lineBSuspension] },
  ])("never retires a row on temporarily partial reads with $read", async ({ others }) => {
    const { layer } = evaluatorHarness(await sqlRepository());

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(partialSnapshot([lineASuspension]), now);
        for (const offset of [60_000, 60_000 + day, 60_000 + 2 * day])
          yield* evaluator.evaluateAndDispatch(
            { ...partialSnapshot(others), partialCoverage: undefined },
            now + offset,
          );

        const row = yield* repo.getDelivery("fictional", "current-alert", "rider");
        expect(row).toMatchObject({ status: "active_sent" });
        expect(row?.absentSince).toBeUndefined();
      }).pipe(Effect.provide(layer)),
    );
  });

  it.each([
    { read: "nothing to send", others: [] },
    { read: "another alert", others: [lineBSuspension] },
  ])("leaves absence unrecorded until a deferring caller runs it ($read)", async ({ others }) => {
    const { layer } = evaluatorHarness();
    const deferred: Effect.Effect<void>[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        const marker = Effect.map(
          repo.getDelivery("fictional", "current-alert", "rider"),
          (row) => row?.absentSince,
        );
        yield* repo.upsertSubscription(makeSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(partialSnapshot([lineASuspension]), now);
        yield* evaluator.evaluateAndDispatch(partialSnapshot(others), now + 60_000, {
          deferAbsenceObservation: (observation) => deferred.push(observation),
        });

        expect(yield* marker).toBeUndefined();
        yield* Effect.forEach(deferred, (observation) => observation);
        expect(yield* marker).toBe(now + 60_000);
      }).pipe(Effect.provide(layer)),
    );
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
    { store: "memory", change: "re-recorded" },
    { store: "SQL", change: "reset" },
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

  it("marks an absent row without rewriting its subscription", async () => {
    const d1 = await createMemoryD1();
    const repository = createD1SubscriptionRepository(d1, { fallbackTimezone: "UTC" });

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        yield* repo.upsertSubscription(freshSubscription("rider"));
        yield* repo.recordDelivery({ ...absentRow, absentSince: undefined });
        // A cleared stamp shows whether the delivery trigger ran again.
        yield* Effect.promise(() =>
          d1.prepare("UPDATE push_subscriptions SET last_delivered_at = 0").run(),
        );
        const read = (yield* repo.getDelivery("fictional", "current-alert", "rider"))!;
        yield* repo.updateDeliveryAbsence([{ delivery: read, change: "missing" }], now + 1);

        const stored = yield* Effect.promise(() =>
          d1
            .prepare("SELECT last_delivered_at FROM push_subscriptions")
            .first<{ last_delivered_at: number }>(),
        );
        expect(stored?.last_delivered_at).toBe(0);
      }).pipe(Effect.provide(repository)),
    );
  });

  it("ends a run of partial reads at a complete read", async () => {
    let accept = true;
    const dependencies = Layer.merge(
      memoryRepository(),
      createMockVapidClient(async () =>
        accept
          ? { success: true, statusCode: 201, expired: false }
          : { success: false, statusCode: 503, expired: false },
      ),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("rider"));
        yield* evaluator.evaluateAndDispatch(partialSnapshot([lineASuspension]), now);
        yield* evaluator.evaluateAndDispatch(partialSnapshot([]), now + 60_000);
        // A rejected all-clear leaves the row for the next complete read to retry.
        accept = false;
        yield* evaluator.evaluateAndDispatch(emptyLiveSnapshot, now + day);
        yield* evaluator.evaluateAndDispatch(partialSnapshot([]), now + day + 120_000);
        accept = true;
        const summary = yield* evaluator.evaluateAndDispatch(
          emptyLiveSnapshot,
          now + day + 600_000,
        );

        expect(summary.clearedPushesSent).toBe(1);
      }).pipe(
        Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provideMerge(dependencies))),
      ),
    );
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

  it.each([
    ["a held notice naming the route in Han text", "地铁D线暂停", 0, "cleared_silent"],
    ["a notice that only has the letter inside a word", "Route C suspended", 1, "cleared_sent"],
  ])("gates a route all-clear on %s", async (_label, title, cleared, status) => {
    const { sent, layer } = evaluatorHarness();
    const held: AgencyAlert = {
      ...lineASuspension,
      id: "held-alert",
      scope: "route",
      affectedLineIds: undefined,
      affectedRouteIds: ["C"],
      title,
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

        expect(summary.clearedPushesSent).toBe(cleared);
        expect((yield* repo.getDelivery("fictional", "ended-alert", "route-d-rider"))?.status).toBe(
          status,
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(sent.some((payload) => payload.data?.alertId === "held-alert")).toBe(cleared === 0);
  });

  it("keeps recovery for legacy line-tagged station matches while station favourites remain", async () => {
    const sent: PushPayload[] = [];
    const dependencies = Layer.merge(
      memoryRepository(),
      createMockVapidClient(async (_subscription, payload) => {
        sent.push(payload);
        return { success: true, statusCode: 201, expired: false };
      }),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        const subscription = {
          ...makeSubscription("station-recipient"),
          favouriteLines: [],
          favouriteStations: [{ agencyId: "fictional", stationName: "Hub" }],
        };
        yield* repo.upsertSubscription(subscription);
        yield* repo.recordDelivery(makeDelivery(subscription.id, "A"));
        const summary = yield* evaluator.evaluateAndDispatch(emptyLiveSnapshot, now);
        expect(summary.clearedPushesSent).toBe(1);
        expect(sent).toHaveLength(1);
        expect((yield* repo.getDelivery("fictional", "ended-alert", subscription.id))?.status).toBe(
          "cleared_sent",
        );
      }).pipe(Effect.provide(layer)),
    );
  });

  it("URL-encodes a recovery line target", async () => {
    const lineId = "A & B/7?";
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

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const evaluator = yield* AlertEvaluatorService;
        yield* repo.upsertSubscription(makeSubscription("encoded-line", lineId));
        yield* repo.recordDelivery(makeDelivery("encoded-line", lineId));

        const summary = yield* evaluator.evaluateAndDispatch(emptyLiveSnapshot, now);

        expect(summary.clearedPushesSent).toBe(1);
        expect(sent[0]?.data?.url).toBe(`/?line=${encodeURIComponent(lineId)}`);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.each(["stale", "unavailable"] as const)(
    "preserves same-locale recovery history for a %s snapshot",
    async (freshness) => {
      const sent: PushPayload[] = [];
      const diagnostics: Array<{ stage: string; reason?: string }> = [];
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
        createLiveAlertEvaluatorService({ onDiagnostic: (event) => diagnostics.push(event) }).pipe(
          Layer.provide(dependencies),
        ),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repo.upsertSubscription(makeSubscription("same-locale"));
          yield* repo.recordDelivery(makeDelivery("same-locale"));

          yield* evaluator.evaluateAndDispatch(
            { ...emptyLiveSnapshot, freshness, alerts: [lineASuspension] },
            now,
          );

          expect((yield* repo.getDelivery("fictional", "ended-alert", "same-locale"))?.status).toBe(
            "active_sent",
          );
        }).pipe(Effect.provide(layer)),
      );

      expect(sent).toHaveLength(0);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ stage: "skip", reason: "snapshot-not-live" }),
      );
    },
  );
});

describe("recipient work selection", () => {
  it("batches history only for active favourites and outstanding recovery targets", async () => {
    const now = Date.parse("2026-10-14T12:00:00Z");
    const activeSchedule: CommuteSchedule = {
      id: "active",
      label: "Active",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    };
    const sleepingSchedule: CommuteSchedule = {
      ...activeSchedule,
      id: "sleeping",
      start: "00:00",
      end: "01:00",
    };
    const recipient = (
      id: string,
      favouriteAgency: string | undefined,
      commuteSchedules: readonly CommuteSchedule[],
    ): PushSubscriptionRecord => ({
      id,
      endpoint: `https://push.example.test/${id}`,
      auth: "fictional-auth",
      p256dh: "fictional-key",
      favouriteLines:
        favouriteAgency === undefined ? [] : [{ agencyId: favouriteAgency, lineId: "A" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [...commuteSchedules],
      timezone: "UTC",
      createdAt: now,
      updatedAt: now,
    });
    const recipients: PushSubscriptionRecord[] = [
      recipient("active-favourite", "fictional", [activeSchedule]),
      recipient("sleeping-favourite", "fictional", [sleepingSchedule]),
      recipient("unrelated-recipient", "another-agency", [activeSchedule]),
      recipient("removed-favourite", undefined, []),
    ];
    const recorded = vi.fn();
    const batchRead = vi.fn();
    const legacyRead = vi.fn();
    const repository = await Effect.runPromise(
      Effect.gen(function* () {
        const memory = yield* SubscriptionRepository;
        for (const recipient of recipients) yield* memory.upsertSubscription(recipient);
        yield* memory.recordDelivery({
          id: "outstanding-delivery",
          agencyId: "fictional",
          alertId: "ended-incident",
          incidentKey: "ended-key",
          subscriptionId: "removed-favourite",
          status: "active_sent",
          deliveredAt: now - 60_000,
        });
        return {
          ...memory,
          getDeliveriesForSubscriptions: (agencyId: string, subscriptionIds: readonly string[]) => {
            batchRead(agencyId, subscriptionIds);
            return memory.getDeliveriesForSubscriptions(agencyId, subscriptionIds);
          },
          getDeliveriesForSubscription: (agencyId: string, subscriptionId: string) => {
            legacyRead(agencyId, subscriptionId);
            return memory.getDeliveriesForSubscription(agencyId, subscriptionId);
          },
          recordDeliveries: (rows: readonly AlertDeliveryRecord[], terminalAt: number) => {
            rows.forEach((row) => recorded(row));
            return memory.recordDeliveries(rows, terminalAt);
          },
        };
      }).pipe(Effect.provide(memoryRepository())),
    );
    const deps = Layer.merge(
      Layer.succeed(SubscriptionRepository, repository),
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    const evaluatorLayer = createLiveAlertEvaluatorService().pipe(Layer.provide(deps));
    const snapshot: AgencySnapshot = {
      agencyId: "fictional",
      generatedAt: now,
      freshness: "live",
      alerts: [],
    };

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const evaluator = yield* AlertEvaluatorService;
        return yield* evaluator.evaluateAndDispatch(snapshot, now, {
          subscriptions: recipients,
          repository,
        });
      }).pipe(Effect.provide(evaluatorLayer)),
    );

    expect(batchRead).toHaveBeenCalledTimes(1);
    expect(batchRead).toHaveBeenCalledWith("fictional", ["active-favourite", "removed-favourite"]);
    expect(legacyRead).not.toHaveBeenCalled();
    expect(recorded).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "removed-favourite",
        status: "cleared_silent",
      }),
    );
    expect(summary.subscriptionsChecked).toBe(2);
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

  it("sends no second push for copies that split from a notice already pushed, and one all-clear", async () => {
    const sent = await replay([
      [severe(0)],
      [severe(0), severe(1), severe(2)],
      [severe(1), severe(2)],
      [severe(2)],
      [],
      [],
    ]);

    expect(sent).toEqual([
      [1, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 1],
      [0, 0],
    ]);
  });

  it.each([
    ["the first copy", [mild(0), severe(1), mild(2)], [severe(1), mild(2)]],
    ["a milder copy", [mild(0), severe(1), mild(2)], [mild(0), severe(1)]],
  ])("holds the all-clear while a severe copy stays when %s leaves", async (_, both, after) => {
    const sent = await replay([[mild(0)], both, after, after, [], []]);

    // The severe copy ends the read it leaves, so the rider is told only then.
    expect(sent.map(([, cleared]) => cleared)).toEqual([0, 0, 0, 0, 1, 0]);
  });
});
