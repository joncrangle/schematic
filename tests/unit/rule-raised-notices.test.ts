import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencySnapshot, AlertInterpretationRule, GenericAlert } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toWireSnapshot } from "~/domain/snapshotWire";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import type {
  AlertDeliveryRecord,
  PushPayload,
  PushSubscriptionRecord,
} from "~/domain/notifications/types";
import {
  createD1SubscriptionRepository,
  makeD1SubscriptionRepositoryService,
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  type RaisedDispatch,
} from "~/services/notifications/AlertEvaluatorService";
import { createMemoryD1 } from "../helpers/memoryD1";

// The SQL store prunes riders by the real clock, so reads start now.
const NOW = Date.now();
const MINUTE = 60_000;

afterEach(() => vi.restoreAllMocks());

const rules: readonly AlertInterpretationRule[] = [
  {
    priority: 210,
    raisesOnly: true,
    match: { textIncludes: ["harbor line is suspended"] },
    result: { kind: "suspension", severity: "severe", routeIds: ["50"] },
  },
  {
    priority: 200,
    raisesOnly: true,
    match: { textIncludes: ["out of service", "paused", "suspended"] },
    result: { kind: "suspension", severity: "severe" },
  },
  {
    priority: 100,
    match: { effects: ["DETOUR"] },
    result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
  },
];

const notice = (
  id: string,
  effect: string,
  description: string,
  overrides: Partial<GenericAlert> = {},
): GenericAlert => ({
  id,
  effect,
  title: "Route 50 notice",
  description,
  routeIds: ["50"],
  startsAt: NOW - MINUTE,
  updatedAt: NOW,
  ...overrides,
});

// One upstream ID published as two copies, each read alone as well as together.
const copy = (effect: string, description: string, overrides: Partial<GenericAlert> = {}) =>
  notice("merged", effect, description, overrides);

const stopNotice = notice("stop", "DETOUR", "One stop is out of service.");
const suspension = notice("suspension", "NO_SERVICE", "Route 50 is suspended.");
const networkSuspension = notice("network", "NO_SERVICE", "All routes are suspended.", {
  title: "All routes suspended",
  routeIds: undefined,
});

const interpret = (alerts: readonly GenericAlert[]): AgencySnapshot =>
  interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [...alerts],
    },
    { agencyId: "fictional", now: NOW, rules },
  );

const rider = (
  id: string,
  favourites: Partial<PushSubscriptionRecord> = {
    favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "50" }],
  },
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://push.example.test/${id}`,
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [],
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
  createdAt: NOW,
  updatedAt: NOW,
  ...favourites,
});

type Refusal = { readonly statusCode: number; readonly retryAfterAt?: number };

/** Evaluates one read per minute and reports what each read sent, as "rider: title / body". */
async function replay(
  reads: readonly (readonly GenericAlert[])[],
  {
    riders = [rider("rider")],
    reject = () => undefined,
    adapter = "memory",
  }: {
    riders?: readonly PushSubscriptionRecord[];
    reject?: (payload: PushPayload, read: number) => Refusal | number | undefined;
    adapter?: "memory" | "sqlite";
  } = {},
) {
  const sent: string[][] = reads.map(() => []);
  let read = 0;
  // Claims date themselves by this clock, which each read moves on a minute.
  vi.spyOn(Date, "now").mockImplementation(() => NOW + read * MINUTE);
  const dependencies = Layer.merge(
    adapter === "memory"
      ? createMemorySubscriptionRepository({ now: () => NOW })
      : createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" }),
    createMockVapidClient(async (subscription, payload) => {
      const refusal = reject(payload, read);
      if (refusal !== undefined)
        return {
          success: false,
          expired: false,
          ...(typeof refusal === "number" ? { statusCode: refusal } : refusal),
        };
      sent[read]!.push(`${subscription.id}: ${payload.title} / ${payload.body}`);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    dependencies,
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
  );
  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      for (const subscription of riders) yield* repository.upsertSubscription(subscription);
      for (const [index, alerts] of reads.entries()) {
        read = index;
        yield* evaluator.evaluateAndDispatch(interpret(alerts), NOW + index * MINUTE);
      }
      return yield* repository.getDeliveriesForSubscriptions(
        "fictional",
        riders.map(({ id }) => id),
      );
    }).pipe(Effect.provide(layer)),
  );
  return { sent, rows, owed: rows.filter((row) => row.status === "push_owed") };
}

const bodies = (sent: readonly string[]) => sent.map((push) => push.slice(push.indexOf(" / ") + 3));

const allClears = (sent: readonly (readonly string[])[]) =>
  sent.map((read) => read.filter((push) => push.includes("Service Resumed")).length);

describe("raisesOnly alert rules", () => {
  const raisedCopy = copy("DETOUR", "One stop is out of service.");
  const plainCopy = copy("DETOUR", "Buses detour on Elm Street.");

  it("sends neither severe copies nor raises to a client", () => {
    const wire = JSON.stringify(toWireSnapshot(interpret([plainCopy, raisedCopy])));

    expect(wire).not.toContain("severeCopies");
    expect(wire).not.toContain("raisedFrom");
  });
});

describe("rule-raised notification delivery", () => {
  // Copies that share an upstream ID and cannot merge take ids from their own content, and
  // which one keeps the original follows the feed's order.
  const direction = (index: number, description = "One stop is out of service.") =>
    copy("DETOUR", description, { targets: [{ routeId: "50", directionId: index }] });

  it("pushes a suspension that shares its title and route with a raised notice", async () => {
    const { sent } = await replay([[stopNotice], [stopNotice, suspension]]);

    expect(sent.map(bodies)).toEqual([["One stop is out of service."], ["Route 50 is suspended."]]);
  });

  it("pushes and clears a notice its rule places only for riders of those routes", async () => {
    const harbor = notice("harbor", "DETOUR", "The Harbor Line is suspended.", {
      title: "Service notice",
      routeIds: undefined,
    });
    const other = rider("other", {
      favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "60" }],
    });
    const { sent } = await replay([[harbor], [{ ...harbor, updatedAt: NOW + 1 }], [], []], {
      riders: [rider("rider"), other],
    });

    expect(sent.map((read) => read.map((push) => push.split(":")[0]))).toEqual([
      ["rider"],
      [],
      ["rider"],
      [],
    ]);
    expect(allClears(sent)).toEqual([0, 0, 1, 0]);
  });

  it("sends every rider's other pushes before any raised one", async () => {
    const { sent } = await replay([[stopNotice, suspension]], {
      riders: [rider("first"), rider("second")],
    });

    expect(bodies(sent[0]!)).toEqual([
      "Route 50 is suspended.",
      "Route 50 is suspended.",
      "One stop is out of service.",
      "One stop is out of service.",
    ]);
  });

  it.each<[string, number]>([
    ["no answer", 0],
    ["a rate limit that states no wait", 429],
  ])("holds raised sends, and only those, for two minutes after %s", async (_, statusCode) => {
    for (const adapter of ["memory", "sqlite"] as const) {
      const attempts: number[] = [];
      const { sent } = await replay(
        [[stopNotice], [stopNotice], [stopNotice, suspension], [stopNotice], [stopNotice]],
        {
          adapter,
          reject: (payload, read) => {
            if (payload.data?.alertId !== "stop") return undefined;
            attempts.push(read);
            return { statusCode };
          },
        },
      );

      expect(attempts).toEqual([0, 2, 4]);
      expect(bodies(sent[2]!)).toEqual(["Route 50 is suspended."]);
    }
  });

  it("retries a late push at once when a stated wait was all that held the rider", async () => {
    const eased = notice("suspension", "DETOUR", "Route 50 runs with delays.");
    for (const adapter of ["memory", "sqlite"] as const) {
      const attempts: number[] = [];
      await replay([[stopNotice], [suspension], [eased], [eased], [eased]], {
        adapter,
        reject: (payload, read) => {
          if (payload.data?.alertId === "suspension") attempts.push(read);
          if (read === 0) return { statusCode: 429, retryAfterAt: NOW + 2 * MINUTE };
          return read === 2 ? { statusCode: 500 } : undefined;
        },
      });

      expect(attempts).toEqual([2, 3]);
    }
  });

  it("delays the all-clear for a raised network notice the other rules read as no disruption", async () => {
    const paused = notice("paused", "OTHER_EFFECT", "All service is paused.", {
      title: "Network notice",
      routeIds: undefined,
    });

    expect(interpret([paused]).alerts[0]).toMatchObject({
      scope: "network",
      raisedFrom: "normal",
    });

    const { sent } = await replay([[networkSuspension], [paused], [], []], {
      reject: (payload) => (payload.data?.alertId === "paused" ? 500 : undefined),
    });

    expect(sent[1]!.filter((push) => push.includes("Resumed"))).toEqual([]);
    expect(sent.flat().filter((push) => push.includes("Resumed"))).toHaveLength(1);
  });

  it("keeps a stated all-clear that only a raised row could announce", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });
    // Reaches route 50 too, but its own row names route 60.
    const both = notice("both", "NO_SERVICE", "Routes 60 and 50 are closed.", {
      title: "Route closures",
      routeIds: ["60", "50"],
    });
    const favourites = rider("rider", {
      favouriteSurfaceRoutes: [
        { agencyId: "fictional", routeId: "60" },
        { agencyId: "fictional", routeId: "50" },
      ],
    });

    const { sent } = await replay([[suspension, detour], [both, detour], [], []], {
      riders: [favourites],
      reject: (payload) =>
        // The raised row's all-clear never gets through.
        payload.data?.alertId === "detour" && payload.title.includes("Resumed") ? 500 : undefined,
    });

    expect(sent.flat().filter((push) => push.includes("Resumed: Route 50"))).toHaveLength(1);
  });

  it("never prunes a rider for rejected raised pushes", async () => {
    const reads = Array.from({ length: 12 }, () => [stopNotice]);

    const { sent } = await replay([...reads, [suspension]], {
      reject: (payload) => (payload.data?.alertId === "stop" ? { statusCode: 400 } : undefined),
    });

    expect(bodies(sent.at(-1)!)).toEqual(["Route 50 is suspended."]);
  });

  describe("an evaluation of only rule-raised rows", () => {
    const row = (
      id: string,
      incidentKey: string,
      status: AlertDeliveryRecord["status"] = "active_sent",
    ): AlertDeliveryRecord => ({
      id,
      agencyId: "fictional",
      alertId: id,
      incidentKey,
      subscriptionId: "rider",
      routeId: "50",
      status,
      deliveredAt: NOW - MINUTE,
      locale: "en-CA",
    });
    const seeded = [
      row("stated-sent", "v1-5eed1"),
      row("stated-owed", "v1-5eed2", "push_owed"),
      row("raised:sent", "v1-5eed3-w"),
    ];
    const byId = (rows: readonly AlertDeliveryRecord[]) =>
      Object.fromEntries(rows.map((each) => [each.id, each]));

    /** Evaluates one read over the seeded rows, running any deferred work on request. */
    async function evaluate(
      snapshot: AgencySnapshot,
      onlyRaisedRows: boolean,
      subscriptions?: readonly PushSubscriptionRecord[],
    ) {
      vi.spyOn(Date, "now").mockImplementation(() => NOW);
      const sent: string[] = [];
      const deferred: RaisedDispatch[] = [];
      const dependencies = Layer.merge(
        createMemorySubscriptionRepository({ now: () => NOW }),
        createMockVapidClient(async (_, payload) => {
          sent.push(payload.body);
          return { success: true, statusCode: 201, expired: false };
        }),
      );
      return Effect.runPromise(
        Effect.gen(function* () {
          const repository = yield* SubscriptionRepository;
          const evaluator = yield* AlertEvaluatorService;
          yield* repository.upsertSubscription(rider("rider"));
          for (const each of seeded) yield* repository.recordDelivery(each);
          const rows = repository.getDeliveriesForSubscriptions("fictional", ["rider"]);
          yield* evaluator.evaluateAndDispatch(snapshot, NOW, {
            onlyRaisedRows,
            subscriptions,
            outstandingSubscriptionIds: ["rider"],
            deferRaisedDispatch: (dispatch) => deferred.push(dispatch),
          });
          const before = byId(yield* rows);
          for (const dispatch of deferred)
            yield* dispatch({ failedRecipients: new Set(), isOver: () => false });
          return { sent, before, after: byId(yield* rows) };
        }).pipe(
          Effect.provide(
            Layer.merge(
              dependencies,
              createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
            ),
          ),
        ),
      );
    }

    const stated = Object.values(byId(seeded)).filter((each) => each.id.startsWith("stated"));

    it("sends no push that belongs to other rows", async () => {
      const { sent, after } = await evaluate(interpret([stopNotice, suspension]), true);

      expect(sent).toContain("One stop is out of service.");
      expect(sent).not.toContain("Route 50 is suspended.");
      for (const each of stated) expect(after[each.id]).toMatchObject(each);
    });

    const partial: AgencySnapshot = {
      ...interpret([]),
      freshness: "stale",
      partialRead: true,
      partialCoverage: true,
    };

    it("leaves a raised row's partial read to the deferred work", async () => {
      const { before, after } = await evaluate(partial, false);

      expect(before["stated-sent"]?.absentSince).toBe(NOW);
      expect(before["raised:sent"]?.absentSince).toBeUndefined();
      expect(after["raised:sent"]?.absentSince).toBe(NOW);
    });

    it("times only raised rows on a partial read", async () => {
      const { after } = await evaluate(partial, true);

      expect(after["stated-sent"]?.absentSince).toBeUndefined();
      expect(after["raised:sent"]?.absentSince).toBe(NOW);
    });
  });

  it.each([["the same wording", direction(0), direction(1)]])(
    "sends no second push and no all-clear when copies with %s swap places",
    async (_, a, b) => {
      const { sent } = await replay([[a, b], [b, a], [a, b], [b, a], [], []]);

      // The pushes of the first read, nothing while they swap, and one all-clear at the end.
      expect(sent[0]!.length).toBeGreaterThan(0);
      expect(sent.slice(1, 4).map((read) => read.length)).toEqual([0, 0, 0]);
      expect(allClears(sent)).toEqual([0, 0, 0, 0, 1, 0]);
    },
  );

  it.each<[string, Refusal]>([
    ["a server error", { statusCode: 500 }],
    ["a rejected subscription", { statusCode: 400 }],
    ["a rate limit that states no wait", { statusCode: 429 }],
    ["no answer", { statusCode: 0 }],
  ])("sends the next push at once after a raised push meets %s", async (_, refusal) => {
    for (const adapter of ["memory", "sqlite"] as const) {
      const { sent, owed } = await replay([[stopNotice], [stopNotice, suspension]], {
        adapter,
        reject: (_payload, read) => (read === 0 ? refusal : undefined),
      });

      expect(bodies(sent[1]!)[0]).toBe("Route 50 is suspended.");
      expect(owed).toEqual([]);
    }
  });

  it("sends a stated all-clear while a raised row's notice has only eased", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });
    const eased = { ...detour, description: "Route 50 runs with delays." };

    const { sent } = await replay([[suspension, detour], [eased]]);

    expect(sent[1]!.filter((push) => push.includes("Route 50 has ended"))).toHaveLength(1);
  });

  it("sends no all-clear when a raised detour ends beside a suspension", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });

    const { sent } = await replay([[suspension, detour], [suspension], [], []]);

    expect(allClears(sent)).toEqual([0, 0, 1, 0]);
  });

  it("holds a suspension's all-clear for a raised copy that names its route only in its text", async () => {
    const merged = [
      copy("DETOUR", "Buses detour.", { title: "Route 1 detour", routeIds: ["1"] }),
      copy("DETOUR", "One stop is out of service on Route 50.", {
        title: "Stop notice",
        routeIds: ["1"],
      }),
    ];

    const { sent } = await replay([[suspension], merged, merged, []]);

    expect(allClears(sent)).toEqual([0, 0, 0, 1]);
  });

  it("retries a rejected raised all-clear without delaying another push", async () => {
    const other = notice("other", "NO_SERVICE", "Route 60 is suspended.", {
      title: "Route 60 suspended",
      routeIds: ["60"],
    });

    const { sent } = await replay([[stopNotice], [], [other], []], {
      riders: [
        rider("rider", {
          favouriteSurfaceRoutes: [
            { agencyId: "fictional", routeId: "50" },
            { agencyId: "fictional", routeId: "60" },
          ],
        }),
      ],
      reject: (_payload, read) => (read === 1 ? 500 : undefined),
    });

    expect(bodies(sent[2]!)[0]).toBe("Route 60 is suspended.");
    expect(allClears(sent)).toEqual([0, 0, 1, 1]);
  });

  it("delays rather than drops a network all-clear while a raised notice is listed", async () => {
    const washroom = notice("washroom", "DETOUR", "Washroom cleaning is paused.", {
      title: "Terminal washroom",
    });

    const { sent } = await replay([
      [networkSuspension],
      [networkSuspension, washroom],
      [washroom],
      [],
      [],
    ]);

    expect(allClears(sent)).toEqual([0, 0, 0, 2, 0]);
  });

  it("pushes a raised notice again when it returns after a rejected all-clear", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });
    const { sent } = await replay([[detour], [], [detour]], {
      reject: (_payload, read) => (read === 1 ? 500 : undefined),
    });

    expect(bodies(sent[2]!)).toEqual(["One stop is out of service."]);
  });
});

describe("the query a read holds back for the rows it writes", () => {
  const row = (incidentKey: string): AlertDeliveryRecord => ({
    id: "row",
    agencyId: "fictional",
    alertId: incidentKey.endsWith("-w") ? "raised:ended" : "ended",
    incidentKey,
    subscriptionId: "rider",
    routeId: "50",
    status: "active_sent",
    deliveredAt: NOW - MINUTE,
    locale: "en-CA",
  });

  /** How many times one read over a rider's row reserves a write. */
  async function reservations(delivery: AlertDeliveryRecord) {
    let count = 0;
    const repository = makeD1SubscriptionRepositoryService(await createMemoryD1(), {
      fallbackTimezone: "UTC",
      queryBudget: createInvocationBudget(50),
    });
    const counting = Layer.succeed(SubscriptionRepository, {
      ...repository,
      reserveDeliveryWrite: () => {
        count += 1;
        return repository.reserveDeliveryWrite!();
      },
    });
    const dependencies = Layer.merge(
      counting,
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* SubscriptionRepository;
        yield* repository.upsertSubscription(rider("rider"));
        yield* repository.recordDelivery(delivery);
        yield* (yield* AlertEvaluatorService).evaluateAndDispatch(interpret([]), NOW);
      }).pipe(
        Effect.provide(
          Layer.merge(
            dependencies,
            createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
          ),
        ),
      ),
    );
    return count;
  }

  it("reserves one for a row another push may close, and none for a rule-raised row", async () => {
    // The raised row is saved apart, after every push, so it must not cost one its query.
    expect(await reservations(row("v1-5eed"))).toBeGreaterThan(0);
    expect(await reservations(row("v1-5eed-w"))).toBe(0);
  });
});
