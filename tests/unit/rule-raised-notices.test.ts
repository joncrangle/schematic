import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencySnapshot, AlertInterpretationRule, GenericAlert } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toWireSnapshot } from "~/domain/snapshotWire";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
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
  it("marks only the notices the rule alone rates severe", () => {
    const [raised, stated] = interpret([
      stopNotice,
      { ...suspension, title: "Route 50 suspended" },
    ]).alerts;

    expect(raised).toMatchObject({
      kind: "suspension",
      severity: "severe",
      serviceChange: "detour",
      raisedFrom: "degraded",
    });
    expect(stated).toMatchObject({ kind: "suspension", severity: "severe" });
    expect(stated?.raisedFrom).toBeUndefined();
  });

  it("keeps the mark off the snapshot wire", () => {
    expect(toWireSnapshot(interpret([stopNotice])).alerts[0]).not.toHaveProperty("raisedFrom");
  });

  it("keeps a publisher's fixed routes off the snapshot wire", () => {
    const snapshot = interpret([{ ...suspension, routesFixed: true }]);

    expect(snapshot.alerts[0]?.routesFixed).toBe(true);
    expect(toWireSnapshot(snapshot).alerts[0]).not.toHaveProperty("routesFixed");
  });

  const raisedCopy = copy("DETOUR", "One stop is out of service.");
  const plainCopy = copy("DETOUR", "Buses detour on Elm Street.");
  const statedCopy = copy("NO_SERVICE", "Route 50 is suspended.");

  it("raises a merged notice only a raise rates severe, and marks its copy", () => {
    const [merged] = interpret([plainCopy, raisedCopy]).alerts;

    expect(merged).toMatchObject({ severity: "severe", raisedFrom: "degraded" });
    expect(merged?.severeCopies).toEqual([
      expect.objectContaining({
        description: "One stop is out of service.",
        raisedFrom: "degraded",
      }),
    ]);
  });

  it("leaves a merged notice with a stated severe copy as stated", () => {
    const [merged] = interpret([raisedCopy, statedCopy]).alerts;

    expect(merged?.severity).toBe("severe");
    expect(merged?.raisedFrom).toBeUndefined();
    expect(merged?.severeCopies?.some((each) => each.raisedFrom)).not.toBe(true);
  });

  it("sends neither severe copies nor raises to a client", () => {
    const wire = JSON.stringify(toWireSnapshot(interpret([plainCopy, raisedCopy])));

    expect(wire).not.toContain("severeCopies");
    expect(wire).not.toContain("raisedFrom");
  });
});

describe("rule-raised notification delivery", () => {
  it("pushes a suspension that shares its title and route with a raised notice", async () => {
    const { sent } = await replay([[stopNotice], [stopNotice, suspension]]);

    expect(sent.map(bodies)).toEqual([["One stop is out of service."], ["Route 50 is suspended."]]);
  });

  it("pushes a second raised notice that words different news under the same title", async () => {
    const worse = notice("worse", "DETOUR", "Route 50 is suspended.");

    const { sent } = await replay([[stopNotice], [stopNotice, worse], [stopNotice, worse]]);

    expect(sent.map(bodies)).toEqual([
      ["One stop is out of service."],
      ["Route 50 is suspended."],
      [],
    ]);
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

  it("keeps a push service's stated wait without counting a failure against the rider", async () => {
    for (const adapter of ["memory", "sqlite"] as const) {
      const attempts: number[] = [];
      const { sent } = await replay(
        [[stopNotice], ...Array.from({ length: 5 }, () => [suspension])],
        {
          adapter,
          reject: (payload, read) => {
            if (payload.data?.alertId === "suspension") attempts.push(read);
            if (read === 0) return { statusCode: 429, retryAfterAt: NOW + 3 * MINUTE };
            // The first refusal of the rider's own push still counts as their first.
            return read === 3 ? { statusCode: 500 } : undefined;
          },
        },
      );

      // Two minutes after that first refusal, not the four a second one would wait.
      expect(attempts).toEqual([3, 5]);
      expect(bodies(sent[5]!)).toEqual(["Route 50 is suspended."]);
    }
  });

  it("keeps a rider's retry count through an accepted raised push", async () => {
    const earlier = notice("earlier", "NO_SERVICE", "Route 50 is closed early.", {
      title: "Route 50 early closure",
    });
    for (const adapter of ["memory", "sqlite"] as const) {
      const attempts: number[] = [];
      await replay(
        [[earlier], [], [stopNotice], ...Array.from({ length: 5 }, () => [suspension])],
        {
          adapter,
          reject: (payload, read) => {
            if (payload.data?.alertId === "suspension") attempts.push(read);
            return read === 0 || read === 3 ? { statusCode: 500 } : undefined;
          },
        },
      );

      // A second refusal waits four minutes; the raised push did not start the count over.
      expect(attempts).toEqual([3, 7]);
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

  it("sends raised pushes to one rider after another in turn", async () => {
    const washroom = notice("washroom", "DETOUR", "Washroom cleaning is paused.");

    const { sent } = await replay([[stopNotice, washroom]], {
      riders: [rider("first"), rider("second")],
    });

    expect(sent[0]!.map((push) => push.slice(0, push.indexOf(":")))).toEqual([
      "first",
      "second",
      "first",
      "second",
    ]);
  });

  it.each<[string, string, number]>([
    // The other rules read it as no disruption, so only the raise delays the all-clear.
    ["no disruption", "OTHER_EFFECT", 1],
    // The other rules read it as a network disruption, which silences the all-clear.
    ["a disruption", "DETOUR", 0],
  ])(
    "treats a raised network notice the other rules read as %s accordingly",
    async (_, effect, expected) => {
      const paused = notice("paused", effect, "All service is paused.", {
        title: "Network notice",
        routeIds: undefined,
      });

      expect(interpret([paused]).alerts[0]).toMatchObject({
        scope: "network",
        raisedFrom: effect === "DETOUR" ? "degraded" : "normal",
      });

      const { sent } = await replay([[networkSuspension], [paused], [], []], {
        reject: (payload) => (payload.data?.alertId === "paused" ? 500 : undefined),
      });

      expect(sent[1]!.filter((push) => push.includes("Resumed"))).toEqual([]);
      expect(sent.flat().filter((push) => push.includes("Resumed"))).toHaveLength(expected);
    },
  );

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

  it("sends a stated all-clear while a raised row's notice has only eased", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });
    const eased = { ...detour, description: "Route 50 runs with delays." };

    const { sent } = await replay([[suspension, detour], [eased]]);

    expect(sent[1]!.filter((push) => push.includes("Route 50 has ended"))).toHaveLength(1);
  });

  it("never prunes a rider for rejected raised pushes", async () => {
    const reads = Array.from({ length: 12 }, () => [stopNotice]);

    const { sent } = await replay([...reads, [suspension]], {
      reject: (payload) => (payload.data?.alertId === "stop" ? { statusCode: 400 } : undefined),
    });

    expect(bodies(sent.at(-1)!)).toEqual(["Route 50 is suspended."]);
  });

  it("sends no all-clear when a raised detour ends beside a suspension", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });

    const { sent } = await replay([[suspension, detour], [suspension], [], []]);

    expect(allClears(sent)).toEqual([0, 0, 1, 0]);
  });

  it("holds a suspension's all-clear while a merged copy only a raise rates severe is listed", async () => {
    const merged = [
      copy("DETOUR", "Buses detour on Elm Street."),
      copy("DETOUR", "One stop is out of service."),
    ];

    const { sent } = await replay([[suspension], merged, merged, []]);

    expect(allClears(sent)).toEqual([0, 0, 0, 1]);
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

  // Copies that share an upstream ID and cannot merge take ids from their own content, and
  // which one keeps the original follows the feed's order.
  const direction = (index: number, description = "One stop is out of service.") =>
    copy("DETOUR", description, { targets: [{ routeId: "50", directionId: index }] });

  it.each([
    ["the same wording", direction(0), direction(1)],
    [
      "different wording",
      direction(0, "One stop is out of service."),
      direction(1, "Two stops are out of service."),
    ],
  ])("sends no second push and no all-clear when copies with %s swap places", async (_, a, b) => {
    const { sent } = await replay([[a, b], [b, a], [a, b], [b, a], [], []]);

    // The pushes of the first read, nothing while they swap, and one all-clear at the end.
    expect(sent[0]!.length).toBeGreaterThan(0);
    expect(sent.slice(1, 4).map((read) => read.length)).toEqual([0, 0, 0]);
    expect(allClears(sent)).toEqual([0, 0, 0, 0, 1, 0]);
  });

  it("sends one all-clear for split copies once all have ended, in either order", async () => {
    const { sent } = await replay([
      [direction(0), direction(1)],
      [direction(1)],
      [direction(0)],
      [],
    ]);

    expect(allClears(sent).reduce((total, count) => total + count, 0)).toBe(1);
    expect(allClears(sent)[3]).toBe(1);
  });

  it("holds a suspension's all-clear until the raised notice on its route ends", async () => {
    const detour = notice("detour", "DETOUR", "One stop is out of service.", {
      title: "Route 50 detour",
    });

    const { sent } = await replay([[suspension, detour], [detour], [], []]);

    expect(allClears(sent)).toEqual([0, 0, 1, 0]);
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

  it("keeps a delivered row beside the raised rewording of its notice", async () => {
    const reworded = notice("network", "DETOUR", "Washroom cleaning is paused.");

    const { sent, rows } = await replay([[networkSuspension], [reworded], [reworded]]);

    expect(bodies(sent[1]!)).toEqual(["Washroom cleaning is paused."]);
    expect(rows.map(({ alertId }) => alertId).sort()).toEqual(["network", "raised:network"]);
  });

  const detour = notice("detour", "DETOUR", "One stop is out of service.", {
    title: "Route 50 detour",
  });

  it.each<[string, readonly (readonly GenericAlert[])[]]>([
    ["both end together", [[detour], [detour, suspension], [], []]],
    ["the raised one outlasts it", [[detour, suspension], [detour], [], []]],
  ])("sends a suspension row's own all-clear when %s", async (_, reads) => {
    const { sent } = await replay(reads, {
      // A raised row's all-clear never gets through.
      reject: (payload) =>
        payload.title.includes("Resumed") && payload.data?.alertId === "detour" ? 500 : undefined,
    });

    expect(allClears(sent)).toEqual([0, 0, 1, 0]);
  });

  it("sends one all-clear for two raised notices that end on one route", async () => {
    const washroom = notice("washroom", "DETOUR", "Washroom cleaning is paused.");

    const { sent } = await replay([[detour, washroom], [], [], []]);

    expect(allClears(sent)).toEqual([0, 1, 0, 0]);
  });

  const route = (routeId: string) =>
    notice(`route-${routeId}`, "NO_SERVICE", `Route ${routeId} is suspended.`, {
      title: `Route ${routeId} suspended`,
      routeIds: [routeId],
    });
  const bothRoutes = (id: string) =>
    rider(id, {
      favouriteSurfaceRoutes: [
        { agencyId: "fictional", routeId: "50" },
        { agencyId: "fictional", routeId: "60" },
      ],
    });

  it("sends every rider's other all-clears before any raised one", async () => {
    const { sent } = await replay([[detour, route("60")], []], {
      riders: [bothRoutes("first"), bothRoutes("second")],
    });

    expect(sent[1]!.map((push) => push.slice(0, push.indexOf(" / ")))).toEqual([
      "first: ✅ Service Resumed: Route 60",
      "second: ✅ Service Resumed: Route 60",
      "first: ✅ Service Resumed: Route 50",
      "second: ✅ Service Resumed: Route 50",
    ]);
  });

  it("holds another route's all-clear while a raised network notice is listed", async () => {
    const everywhere = notice("everywhere", "DETOUR", "All routes suspended.", {
      title: "All routes suspended",
      routeIds: undefined,
    });

    const { sent } = await replay([[route("60")], [everywhere], [], []], {
      riders: [bothRoutes("rider")],
    });

    expect(sent[1]!.filter((push) => push.includes("Resumed"))).toEqual([]);
    expect(sent[2]!.some((push) => push.includes("Resumed: Route 60"))).toBe(true);
  });

  it("pushes a raised notice again when it returns after a rejected all-clear", async () => {
    const { sent } = await replay([[detour], [], [detour]], {
      reject: (_payload, read) => (read === 1 ? 500 : undefined),
    });

    expect(bodies(sent[2]!)).toEqual(["One stop is out of service."]);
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

    it("owes no push to other rows for a rider who is backed off", async () => {
      const waiting = { ...rider("rider"), pushRetryAt: NOW + MINUTE };

      const { after } = await evaluate(interpret([suspension]), true, [waiting]);

      expect(Object.keys(after).sort()).toEqual(Object.keys(byId(seeded)).sort());
    });

    it("closes no row that belongs to other rows", async () => {
      const { after } = await evaluate(interpret([]), true);

      expect(after["raised:sent"]?.status).not.toBe("active_sent");
      for (const each of stated) expect(after[each.id]).toMatchObject(each);
    });

    const partial: AgencySnapshot = {
      ...interpret([]),
      freshness: "stale",
      partialRead: true,
      partialCoverage: true,
    };

    it("times only raised rows on a partial read", async () => {
      const { after } = await evaluate(partial, true);

      expect(after["stated-sent"]?.absentSince).toBeUndefined();
      expect(after["raised:sent"]?.absentSince).toBe(NOW);
    });

    it("leaves a raised row's partial read to the deferred work", async () => {
      const { before, after } = await evaluate(partial, false);

      expect(before["stated-sent"]?.absentSince).toBe(NOW);
      expect(before["raised:sent"]?.absentSince).toBeUndefined();
      expect(after["raised:sent"]?.absentSince).toBe(NOW);
    });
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
