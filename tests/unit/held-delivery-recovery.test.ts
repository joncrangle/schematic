import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { toWireSnapshot } from "~/domain/snapshotWire";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { createMemoryD1 } from "../helpers/memoryD1";
import { PreviousSnapshotSchema } from "../helpers/previous-snapshot-schema";

const MINUTE = 60_000;
// Behind the real clock, which times delivery claims, so a replayed backoff has passed.
const START = Date.now() - 24 * 60 * MINUTE;

type Notice = Partial<GenericAlert> & Pick<GenericAlert, "id">;

const notice = (id: string, overrides: Partial<GenericAlert> = {}): Notice => ({
  id,
  title: `No service: ${id}`,
  routeIds: ["15"],
  effect: "NO_SERVICE",
  ...overrides,
});
const closure = notice("closure");
const detour = notice("detour");
const tripOnly = (source: Notice): Notice => ({ ...source, tripScoped: true, tripIds: ["t1"] });
const downgraded = (source: Notice): Notice => ({
  ...source,
  title: `Delays: ${source.id}`,
  effect: "SIGNIFICANT_DELAYS",
});
const startingAt = (source: Notice, startsAt: number): Notice => ({ ...source, startsAt });

function snapshotOf(notices: readonly Notice[], now: number) {
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: notices.map((entry) => ({
        title: "No service",
        startsAt: START - MINUTE,
        updatedAt: START,
        ...entry,
      })),
    },
    { agencyId: "sample", now, lineIds: ["R1"], routeLineMap: { "1": "R1" } },
  );
}

const everyDay = {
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
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "15" }],
  commuteSchedules: [everyDay],
  createdAt: START,
  updatedAt: START,
};
const lineRider: PushSubscriptionRecord = {
  ...rider,
  favouriteLines: [{ agencyId: "sample", lineId: "R1" }],
  favouriteSurfaceRoutes: [],
};

type Store = "memory" | "SQL";

interface Read {
  readonly notices: readonly Notice[];
  readonly closed?: boolean;
  readonly rejected?: boolean;
  readonly minutes?: number;
  readonly locale?: UiLocale;
  /** An alert whose delivery claim another evaluator holds. */
  readonly refused?: string;
}

/** Replays reads in order and returns the pushes each one had accepted. */
async function replay(
  reads: readonly Read[],
  {
    subscription = rider,
    store = "memory",
  }: { subscription?: PushSubscriptionRecord; store?: Store } = {},
) {
  let accept = true;
  let accepted: string[] = [];
  const repository =
    store === "SQL"
      ? createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" })
      : createMemorySubscriptionRepository();
  const dependencies = Layer.merge(
    repository,
    createMockVapidClient(async (_subscription, payload) => {
      if (!accept) return { success: false, statusCode: 503, expired: false };
      accepted.push(
        payload.title.startsWith("✅")
          ? `clear ${payload.data?.routeId ?? payload.data?.lineId ?? "service"}`
          : `alert ${payload.data?.alertId}`,
      );
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      const pushes: string[][] = [];
      let now = START;
      for (const read of reads) {
        now += (read.minutes ?? 90) * MINUTE;
        accept = !read.rejected;
        accepted = [];
        yield* repo.upsertSubscription({
          ...subscription,
          commuteSchedules: read.closed ? [] : subscription.commuteSchedules,
          locale: read.locale ?? subscription.locale,
        });
        yield* evaluator.evaluateAndDispatch(snapshotOf(read.notices, now), now, {
          repository: {
            ...repo,
            claimDelivery: (claim) =>
              claim.alertId === read.refused ? Effect.succeed(false) : repo.claimDelivery(claim),
          },
        });
        pushes.push(accepted);
      }
      const status = (alertId: string) =>
        repo.getDelivery("sample", alertId, "rider").pipe(Effect.map((row) => row?.status));
      return {
        pushes,
        statuses: { closure: yield* status("closure"), detour: yield* status("detour") },
      };
    }).pipe(
      Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provideMerge(dependencies))),
    ),
  );
}

const both = ["alert closure", "alert detour"];

describe("a route or line with another severe notice", () => {
  it.each([
    { target: "route", subscription: rider, routeIds: ["15"], id: "15" },
    { target: "line", subscription: lineRider, routeIds: ["1"], id: "R1" },
  ])(
    "sends one all-clear for a $target only after its last notice leaves",
    async ({ subscription, routeIds, id }) => {
      const first = { ...closure, routeIds };
      const second = { ...detour, routeIds };

      const { pushes, statuses } = await replay(
        [{ notices: [first, second] }, { notices: [second] }, { notices: [] }, { notices: [] }],
        { subscription },
      );

      expect(pushes).toEqual([both, [], [`clear ${id}`], []]);
      expect(statuses.closure).toBe("cleared_silent");
    },
  );

  it("sends one all-clear when both notices leave together", async () => {
    const { pushes } = await replay([
      { notices: [closure, detour] },
      { notices: [] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([both, ["clear 15"], []]);
  });

  it("pushes a silently closed notice again when it returns", async () => {
    const { pushes } = await replay([
      { notices: [closure, detour] },
      { notices: [detour] },
      { notices: [closure, detour] },
    ]);

    expect(pushes).toEqual([both, [], ["alert closure"]]);
  });

  it("retries a rejected all-clear once", async () => {
    const { pushes } = await replay([
      { notices: [closure, detour] },
      { notices: [], rejected: true },
      { notices: [] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([both, [], ["clear 15"], []]);
  });

  it.each<Store>(["memory", "SQL"])(
    "pushes a returning notice that ended while another push was rejected (%s)",
    async (store) => {
      const other = notice("detour", { routeIds: ["15"] });

      const { pushes } = await replay(
        [
          { notices: [closure] },
          { notices: [other], rejected: true },
          { notices: [closure] },
          { notices: [] },
        ],
        { store },
      );

      expect(pushes).toEqual([["alert closure"], [], ["alert closure"], ["clear 15"]]);
    },
  );

  it.each([
    { when: "inside the window", closed: false, rejected: false },
    { when: "outside the window", closed: true, rejected: false },
    { when: "with its push rejected", closed: false, rejected: true },
  ])(
    "pushes an incident again after its notice was rewritten $when",
    async ({ closed, rejected }) => {
      const reworded = { ...closure, routeIds: ["20"], title: "Bravo" };
      const twin = { ...detour, title: closure.title };

      const { pushes } = await replay([
        { notices: [closure] },
        { notices: [reworded], refused: "closure", closed, rejected },
        { notices: [reworded, twin], refused: "closure" },
      ]);

      expect(pushes).toEqual([["alert closure"], [], ["alert detour"]]);
    },
  );

  it("keeps a row whose sibling notice is recorded under another target", async () => {
    // The sibling reaches the rider's line first, so its row cannot carry the route.
    const routeOnly = closure;
    const alsoOnLine = { ...detour, routeIds: ["1", "15"] };
    const subscription = { ...rider, favouriteLines: lineRider.favouriteLines };

    const { pushes } = await replay(
      [{ notices: [routeOnly, alsoOnLine] }, { notices: [alsoOnLine] }, { notices: [] }],
      { subscription },
    );

    expect(pushes[1]).toEqual([]);
    expect([...pushes[2]!].sort()).toEqual(["clear 15", "clear R1"]);
  });

  it.each<Store>(["memory", "SQL"])(
    "holds the all-clear while a sibling the rider never received is active (%s)",
    async (store) => {
      const { pushes } = await replay(
        [
          { notices: [closure] },
          { notices: [closure, detour], refused: "detour" },
          { notices: [detour], refused: "detour" },
          { notices: [] },
          { notices: [] },
        ],
        { store },
      );

      expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"], []]);
    },
  );
});

describe.each<Store>(["memory", "SQL"])("a delivered notice still published (%s)", (store) => {
  const changes = [
    { change: "rated below severe", edit: downgraded(closure) },
    { change: "trip-only", edit: tripOnly(closure) },
    { change: "postponed", edit: startingAt(closure, START + 1_000 * MINUTE) },
  ];

  it.each(changes)("sends no all-clear while it is $change", async ({ edit }) => {
    const { pushes } = await replay(
      [{ notices: [closure] }, { notices: [edit] }, { notices: [edit] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it.each(changes)("pushes again when it is severe again after being $change", async ({ edit }) => {
    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [edit] },
        { notices: [closure] },
        { notices: [closure] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], ["alert closure"], [], ["clear 15"]]);
  });

  it("pushes a returning incident again under a new upstream ID", async () => {
    const republished = { ...closure, id: "republished" };

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [downgraded(closure)] },
        { notices: [downgraded(closure), republished] },
        { notices: [downgraded(closure)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], ["alert republished"], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("a push a rider could not receive yet (%s)", (store) => {
  const eased = downgraded(closure);
  /** A first rejection holds the recipient back for two minutes. */
  const soon = 1;

  it("arrives after the backoff although its notice has eased", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [eased], minutes: soon },
        { notices: [eased] },
        { notices: [eased] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"], [], ["clear 15"]]);
  });

  it("arrives when a rejected all-clear caused the backoff", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [], rejected: true },
        { notices: [detour], minutes: soon },
        { notices: [downgraded(detour)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["alert detour"], ["clear 15"]]);
  });

  it("pushes again when the notice turns severe after arriving late", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [eased], minutes: soon },
        { notices: [eased] },
        { notices: [closure] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"], ["alert closure"], ["clear 15"]]);
  });

  it("stays owed through a second rejection", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [eased], rejected: true },
        { notices: [eased] },
        { notices: [eased] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"], []]);
  });

  it("waits for an open commute window", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [eased], closed: true },
        { notices: [eased] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"]]);
  });

  it("is dropped once its notice leaves", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [], minutes: soon },
        { notices: [eased] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], [], []]);
  });

  it("gives way to the newer wording of its notice", async () => {
    const reworded = { ...closure, title: "No service at all" };

    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [reworded], minutes: soon },
        { notices: [reworded] },
        { notices: [downgraded(closure)] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"], []]);
  });

  it("blocks another all-clear on its route until it is sent", async () => {
    const { pushes, statuses } = await replay(
      [
        { notices: [closure] },
        { notices: [closure, detour], refused: "detour" },
        { notices: [downgraded(detour)], refused: "detour" },
        { notices: [downgraded(detour)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["alert detour"], ["clear 15"]]);
    expect(statuses.closure).toBe("cleared_silent");
  });
});

describe.each<Store>(["memory", "SQL"])("a rejected extra push (%s)", (store) => {
  const eased = downgraded(closure);

  it.each([
    {
      extra: "late push",
      reads: [
        { notices: [closure], rejected: true },
        { notices: [eased], rejected: true },
      ],
      next: ["alert detour", "alert closure"],
    },
    {
      extra: "repeat",
      reads: [{ notices: [closure] }, { notices: [eased] }, { notices: [closure], rejected: true }],
      next: ["alert detour", "alert closure"],
    },
    {
      extra: "held all-clear",
      reads: [{ notices: [closure] }, { notices: [eased] }, { notices: [], rejected: true }],
      next: ["alert detour"],
    },
  ])("after a $extra does not delay the next incident", async ({ reads, next }) => {
    const { pushes } = await replay([...reads, { notices: [eased, detour], minutes: 1 }], {
      store,
    });

    expect(pushes.at(-1)).toEqual(next);
  });
});

describe("held notices", () => {
  it("holds a sibling's all-clear while a delivered notice is trip-only", async () => {
    const { pushes } = await replay([
      { notices: [closure, detour] },
      { notices: [tripOnly(closure), detour] },
      { notices: [tripOnly(closure)] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([both, [], [], ["clear 15"]]);
  });

  it("holds a route's all-clear while a delivered network notice eases", async () => {
    const storm = notice("detour", { title: "No service anywhere", routeIds: undefined });
    const eased = { ...downgraded(storm), title: "Delays across the network" };

    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [closure, storm] },
      { notices: [closure, eased] },
      { notices: [eased] },
      { notices: [] },
    ]);

    expect(pushes.slice(0, 4)).toEqual([["alert closure"], ["alert detour"], [], []]);
    expect([...pushes[4]!].sort()).toEqual(["clear 15", "clear service"]);
  });

  it("sends a held all-clear after a network suspension ends", async () => {
    const storm = notice("detour", { title: "No service anywhere", routeIds: undefined });

    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [downgraded(closure), storm] },
      { notices: [storm] },
      { notices: [] },
    ]);

    expect(pushes.slice(0, 3)).toEqual([["alert closure"], ["alert detour"], []]);
    expect([...pushes[3]!].sort()).toEqual(["clear 15", "clear service"]);
  });

  it("sends no all-clear for a notice merged into another", async () => {
    const alpha = notice("closure", { title: "Alpha" });
    const bravo = notice("detour", { title: "Bravo" });
    const merged = { ...bravo, title: "Alpha" };

    const { pushes } = await replay([
      { notices: [alpha, bravo] },
      { notices: [alpha, merged] },
      { notices: [] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([both, [], ["clear 15"], []]);
  });

  it("sends no all-clear for notices merged below severe", async () => {
    const alpha = notice("closure", { title: "Alpha" });
    const bravo = notice("detour", { title: "Bravo" });

    const merged = [tripOnly(alpha), tripOnly({ ...bravo, title: "Alpha" })];

    const { pushes } = await replay([
      { notices: [alpha, bravo] },
      { notices: merged },
      { notices: merged },
      { notices: [] },
    ]);

    expect(pushes).toEqual([both, [], [], ["clear 15"]]);
  });

  it("sends the all-clear when a published window ends before the next one", async () => {
    const nightly = {
      ...closure,
      startsAt: START,
      activePeriods: [
        { startsAt: START, endsAt: START + 100 * MINUTE },
        { startsAt: START + 200 * MINUTE, endsAt: START + 300 * MINUTE },
      ],
    };

    const { pushes } = await replay([
      { notices: [nightly] },
      { notices: [nightly] },
      { notices: [nightly] },
    ]);

    expect(pushes).toEqual([["alert closure"], ["clear 15"], ["alert closure"]]);
  });

  it("sends the all-clear once a published end passes", async () => {
    const ending = { ...closure, endsAt: START + 100 * MINUTE };

    const { pushes } = await replay([{ notices: [ending] }, { notices: [ending] }]);

    expect(pushes).toEqual([["alert closure"], ["clear 15"]]);
  });

  it("keeps a notice held outside the commute window", async () => {
    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [downgraded(closure)], closed: true },
      { notices: [closure] },
      { notices: [downgraded(closure)], closed: true },
      { notices: [] },
    ]);

    expect(pushes).toEqual([["alert closure"], [], ["alert closure"], [], ["clear 15"]]);
  });

  it("sends a held all-clear at the next open window", async () => {
    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [downgraded(closure)] },
      { notices: [], closed: true },
      { notices: [] },
    ]);

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it("keeps a held notice when its incident is re-sent in a new language", async () => {
    const original = { ...closure, title: "Alpha" };
    const twin = { ...detour, title: "Alpha" };

    const { pushes } = await replay([
      { notices: [original] },
      { notices: [downgraded(original)] },
      { notices: [downgraded(original), twin], locale: "fr-CA" },
      { notices: [downgraded(original)], locale: "fr-CA" },
      { notices: [], locale: "fr-CA" },
    ]);

    expect(pushes).toEqual([["alert closure"], [], ["alert detour"], [], ["clear 15"]]);
  });

  it("sends a held all-clear in the rider's new language", async () => {
    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [downgraded(closure)] },
      { notices: [downgraded(closure)], locale: "fr-CA" },
      { notices: [], locale: "fr-CA" },
      { notices: [], locale: "fr-CA" },
    ]);

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"], []]);
  });

  it("keeps a still severe notice whose incident is re-sent in a new language", async () => {
    const original = { ...closure, title: "Alpha" };
    const moved = { ...original, routeIds: ["20"], title: "Bravo" };
    const twin = { ...detour, title: "Alpha" };

    const { pushes } = await replay([
      { notices: [original] },
      { notices: [moved, twin], refused: "closure", locale: "fr-CA" },
      { notices: [downgraded(original)], locale: "fr-CA" },
      { notices: [], locale: "fr-CA" },
    ]);

    expect(pushes).toEqual([["alert closure"], ["alert detour"], [], ["clear 15"]]);
  });

  it("holds an all-clear while a row sharing its incident stays published", async () => {
    const original = { ...closure, title: "Alpha" };
    const twin = { ...detour, title: "Alpha" };
    const reworded = { ...original, routeIds: ["20"], title: "Bravo" };

    const { pushes } = await replay([
      { notices: [original] },
      { notices: [downgraded(original)] },
      { notices: [downgraded(original), twin] },
      { notices: [reworded], refused: "closure" },
      { notices: [downgraded(original)] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([["alert closure"], [], ["alert detour"], [], [], ["clear 15"]]);
  });

  it("keeps a notice held when the rider changes language", async () => {
    const { pushes } = await replay([
      { notices: [closure, detour] },
      { notices: [downgraded(closure), detour], locale: "fr-CA" },
      { notices: [downgraded(closure)], locale: "fr-CA" },
      { notices: [], locale: "fr-CA" },
    ]);

    expect(pushes).toEqual([both, ["alert detour"], [], ["clear 15"]]);
  });
});

describe("merged source identities", () => {
  it("stays off the wire that open pages decode", () => {
    const snapshot = snapshotOf(
      [notice("closure", { title: "Alpha" }), notice("detour", { title: "Alpha" })],
      START,
    );
    expect(snapshot.alerts[0]?.mergedAlertIds).toEqual(["detour"]);

    const decoded = Schema.decodeUnknownSync(PreviousSnapshotSchema)(toWireSnapshot(snapshot));

    expect(decoded.alerts[0]).not.toHaveProperty("mergedAlertIds");
  });
});
