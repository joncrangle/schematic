import { Effect, Layer, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgencyAlert } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import type { SendPushResult } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
  SubscriptionStorageError,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  type TripDispatch,
} from "~/services/notifications/AlertEvaluatorService";

const NOW = Date.parse("2026-09-15T12:00:00Z");
const MINUTE = 60_000;

const notice = (id: string, scope: "trip" | "route"): AgencyAlert => ({
  id,
  title: "Service cancelled",
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope,
  affectedRouteIds: ["A"],
  startsAt: NOW - MINUTE,
  updatedAt: NOW,
});
const trips = notice("trips", "trip");
const route = { ...notice("route", "route"), title: "Route closed" };

const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: ["A", "B"].map((routeId) => ({ agencyId: "fictional", routeId })),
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
  createdAt: NOW,
  updatedAt: NOW,
};

const accepted: SendPushResult = { success: true, expired: false, statusCode: 201 };
const rejected = (statusCode: number, retryAfterAt?: number): SendPushResult => ({
  success: false,
  expired: false,
  statusCode,
  retryAfterAt,
});

interface Read {
  readonly alerts: readonly AgencyAlert[];
  /** Hours after the first read; reads are otherwise a minute apart. */
  readonly hour?: number;
  /** Leaves the queued trip-only dispatch unrun. */
  readonly holdTrips?: boolean;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Evaluates successive reads a minute apart and lists what each one sent. */
const evaluate = (
  reads: readonly Read[],
  respond: (push: string) => SendPushResult = () => accepted,
  { failFollowerSaves = 0, decode = false } = {},
) => {
  let sent: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (_subscription, payload) => {
      const prefix = payload.title.startsWith("🚨") ? "" : "clear ";
      const push = `${prefix}${payload.data!.alertId!}`;
      sent.push(push);
      return respond(push);
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription(rider);
      let saveFailures = failFollowerSaves;
      const recordDeliveries = repository.recordDeliveries;
      vi.spyOn(repository, "recordDeliveries").mockImplementation((rows, now) => {
        if (saveFailures > 0 && rows.every(({ status }) => status === "cleared_silent")) {
          saveFailures -= 1;
          return Effect.fail(new SubscriptionStorageError({ message: "Injected failure" }));
        }
        return recordDeliveries(rows, now);
      });
      const results: { first: string[]; queued: string[] }[] = [];
      for (const [index, { alerts, holdTrips, hour }] of reads.entries()) {
        const queue: TripDispatch[] = [];
        const at = NOW + (hour === undefined ? index * MINUTE : hour * 60 * MINUTE);
        // Claims and their holds are dated by the clock, not by the read.
        vi.spyOn(Date, "now").mockReturnValue(at);
        const snapshot = {
          agencyId: "fictional",
          generatedAt: at,
          freshness: "live" as const,
          alerts,
        };
        yield* evaluator.evaluateAndDispatch(
          // As the feed read hands it over, through the server's own schema.
          decode ? Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(snapshot) : snapshot,
          at,
          { deferTripDispatch: (dispatch) => queue.push(dispatch) },
        );
        const first = sent;
        sent = [];
        if (!holdTrips)
          for (const dispatch of queue) yield* dispatch({ failedRecipients: new Set() });
        results.push({ first, queued: sent });
        sent = [];
      }
      return {
        results,
        subscribers: yield* repository.getActiveSubscriptions(),
        rows: yield* repository.getDeliveriesForSubscriptions("fictional", ["rider"]),
      };
    }).pipe(
      Effect.provide(
        Layer.merge(createLiveAlertEvaluatorService(), dependencies).pipe(
          Layer.provide(dependencies),
        ),
      ),
    ),
  );
};

describe("trip-only pushes", () => {
  it("wait for the queued dispatch while a route suspension sends at once", async () => {
    const { results } = await evaluate([{ alerts: [trips, route] }]);

    expect(results).toEqual([{ first: ["route"], queued: ["trips"] }]);
  });

  it("queue their all-clear too", async () => {
    const { results } = await evaluate([{ alerts: [trips] }, { alerts: [] }]);

    expect(results[1]).toEqual({ first: [], queued: ["clear trips"] });
  });

  it("push a notice again when it returns after its all-clear was refused", async () => {
    const { results } = await evaluate(
      [{ alerts: [trips] }, { alerts: [] }, { alerts: [trips] }],
      (push) => (push.startsWith("clear") ? rejected(503) : accepted),
    );

    expect(results.map(({ queued }) => queued)).toEqual([["trips"], ["clear trips"], ["trips"]]);
  });

  it("push a route suspension again when its notice returns from naming only trips", async () => {
    const edited = { ...trips, id: "route" };
    const { results } = await evaluate([
      { alerts: [route] },
      { alerts: [edited] },
      { alerts: [route] },
    ]);

    expect(results[2]).toEqual({ first: ["route"], queued: [] });
  });

  it("never drop a subscriber refused outright, however often", async () => {
    const { results, subscribers } = await evaluate(
      Array.from({ length: 12 }, (_, index) => ({ alerts: [trips], hour: index * 2 })),
      () => rejected(403, undefined),
    );

    expect(results.map(({ queued }) => queued)).toEqual(Array(12).fill(["trips"]));
    expect(subscribers).toHaveLength(1);
  });

  it("try a refused recipient no further in the same run", async () => {
    const second = { ...trips, id: "second", title: "More trips cancelled" };
    const { results } = await evaluate([{ alerts: [trips, second] }], () => rejected(503));

    expect(results[0]!.queued).toEqual(["trips"]);
  });

  it("leave one all-clear to the route row when both end together", async () => {
    const { results } = await evaluate([
      { alerts: [trips] },
      { alerts: [trips, route] },
      { alerts: [] },
    ]);

    expect(results[2]).toEqual({ first: ["clear route"], queued: [] });
  });

  it("never take a route's all-clear with them to another route", async () => {
    const { results } = await evaluate([
      { alerts: [route] },
      { alerts: [trips, route] },
      { alerts: [trips] },
      { alerts: [{ ...trips, title: "Trips moved", affectedRouteIds: ["B"] }] },
      { alerts: [] },
    ]);

    expect(results.slice(2)).toEqual([
      { first: [], queued: [] },
      { first: ["clear route"], queued: ["trips"] },
      { first: [], queued: ["clear trips"] },
    ]);
  });

  it("push both notices again when saving the second one's all-clear failed", async () => {
    const second = { ...trips, id: "second", title: "More trips cancelled" };
    const { results } = await evaluate(
      [{ alerts: [trips, second] }, { alerts: [] }, { alerts: [trips, second] }],
      () => accepted,
      { failFollowerSaves: 1 },
    );

    expect([...results[2]!.queued].sort()).toEqual(["second", "trips"]);
  });

  it("leave a notice's route row in place when it is edited to name only trips", async () => {
    const edited = { ...trips, id: "route" };
    const { results } = await evaluate([{ alerts: [route] }, { alerts: [edited] }, { alerts: [] }]);

    expect(results.slice(1)).toEqual([
      { first: [], queued: [] },
      { first: ["clear route"], queued: [] },
    ]);
  });

  it.each([
    { statusCode: 503, retryAfterAt: undefined, next: ["route"] },
    { statusCode: 429, retryAfterAt: NOW + 30 * MINUTE, next: [] },
  ])(
    "delay the next route suspension after a $statusCode only when the provider asks",
    async ({ statusCode, retryAfterAt, next }) => {
      const { results } = await evaluate([{ alerts: [trips] }, { alerts: [route] }], (alertId) =>
        alertId === "trips" ? rejected(statusCode, retryAfterAt) : accepted,
      );

      expect(results[1]!.first).toEqual(next);
    },
  );

  it.each([
    { refusal: "outright", retryAfter: false },
    { refusal: "with a retry time", retryAfter: true },
  ])("never drop a subscriber refused $refusal, however often", async ({ retryAfter }) => {
    const { results, subscribers } = await evaluate(
      Array.from({ length: 12 }, (_, index) => ({ alerts: [trips], hour: index * 2 })),
      () => rejected(403, retryAfter ? NOW + 1 : undefined),
    );

    expect(results.map(({ queued }) => queued)).toEqual(Array(12).fill(["trips"]));
    expect(subscribers).toHaveLength(1);
  });
});
