import { Effect, Layer, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import {
  MERGED_ALERT_ID_LIMIT,
  type AlertDeliveryRecord,
  type PushSubscriptionRecord,
} from "~/domain/notifications/types";
import { toWireSnapshot } from "~/domain/snapshotWire";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  makeD1SubscriptionRepositoryService,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
  type StationNetwork,
} from "~/services/notifications/AlertEvaluatorService";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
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

function snapshotOf(
  notices: readonly Notice[],
  now: number,
  reconcileUntimedNotices?: boolean,
  stationIndex?: StationNetwork["stationIndex"],
) {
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
    {
      agencyId: "sample",
      now,
      lineIds: ["R1", "R2"],
      routeLineMap: { "1": "R1", "2": "R2" },
      interpretation: { reconcileUntimedNotices },
      stationIndex,
    },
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
  /** The push service rejects every send, with a 503 unless it says otherwise. */
  readonly rejected?: boolean | { readonly statusCode: number; readonly waitMinutes?: number };
  readonly minutes?: number;
  /** A second evaluation of this read runs between the ledger read and the first claim. */
  readonly overlapped?: boolean;
  readonly locale?: UiLocale;
  /** One of the feed's sources failed, so the read cannot end an incident. */
  readonly partial?: boolean;
  /** An alert whose delivery claim another evaluator holds. */
  readonly refused?: string;
  /** The commute window exists but is not open now. */
  readonly asleep?: boolean;
  /** This evaluation's batched write waits for a later read to release it. */
  readonly held?: boolean;
  /** Runs the waiting writes before this read, as a slower, older evaluation would. */
  readonly releaseHeld?: boolean;
  /** The rider's only favourite is a route no notice names. */
  readonly unfavourited?: boolean;
  /** The push service rejects only this route's all-clear, with a 503. */
  readonly rejectedClear?: string;
  /** The rider stops following their lines. */
  readonly lineless?: boolean;
  /** Another evaluation rewrites the row just before its all-clear is claimed. */
  readonly rewritten?: boolean;
  /** Every notice in a partial read comes from the source that cannot push. */
  readonly displayOnly?: boolean;
  /** The partial read's only gap is a declared partial source, so absent rows retire. */
  readonly retiring?: boolean;
  /** The caller runs deferred work later; pushes up to then are listed before "caller". */
  readonly deferring?: boolean;
  /** The caller reaches its deferred work only after the run's deadline. */
  readonly overrun?: boolean;
  /** How long this evaluation waited after its tick. */
  readonly waitedMinutes?: number;
}

/** A schedule on every day whose window is half a day away. */
function closedWindow(now: number) {
  const hour = (new Date(now).getUTCHours() + 12) % 23;
  const clock = (value: number) => `${String(value).padStart(2, "0")}:00`;
  return { ...everyDay, start: clock(hour), end: clock(hour + 1) };
}

/** Replays reads in order and returns the pushes each one had accepted. */
async function replay(
  reads: readonly Read[],
  {
    subscription = rider,
    store = "memory",
    reconcileUntimedNotices,
    stationNetwork,
    onBatch,
  }: {
    subscription?: PushSubscriptionRecord;
    store?: Store;
    reconcileUntimedNotices?: boolean;
    stationNetwork?: StationNetwork;
    /** Sees every batched bookkeeping write. */
    onBatch?: (rows: readonly AlertDeliveryRecord[]) => void;
  } = {},
) {
  let rejection: Read["rejected"];
  let rejectedClear: string | undefined;
  let now = START;
  let accepted: string[] = [];
  let attempts = 0;
  const texts: { title: string; body: string; url?: string }[] = [];
  /** The notification tag of each accepted push, in order. */
  const tags: string[] = [];
  const repository =
    store === "SQL"
      ? createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" })
      : createMemorySubscriptionRepository();
  const dependencies = Layer.merge(
    repository,
    createMockVapidClient(async (_subscription, payload) => {
      attempts += 1;
      if (!payload.title.startsWith("🚨") && payload.data?.routeId === rejectedClear)
        if (rejectedClear !== undefined) return { success: false, statusCode: 503, expired: false };
      if (rejection) {
        const { statusCode, waitMinutes } =
          rejection === true ? { statusCode: 503, waitMinutes: undefined } : rejection;
        return {
          success: false,
          statusCode,
          expired: false,
          retryAfterAt: waitMinutes === undefined ? undefined : now + waitMinutes * MINUTE,
        };
      }
      texts.push({ title: payload.title, body: payload.body, url: payload.data?.url });
      tags.push(payload.tag);
      accepted.push(
        payload.title.startsWith("🚨")
          ? `alert ${payload.data?.alertId}`
          : `clear ${payload.data?.routeId ?? payload.data?.lineId ?? "service"}`,
      );
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repo = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      const pushes: string[][] = [];
      /** Indexes of the reads on which the evaluator attempted any send. */
      const attempted: number[] = [];
      const waiting: Effect.Effect<void>[] = [];
      for (const [index, read] of reads.entries()) {
        now += (read.minutes ?? 90) * MINUTE;
        rejection = read.rejected;
        rejectedClear = read.rejectedClear;
        accepted = [];
        const before = attempts;
        if (read.releaseHeld) yield* Effect.all(waiting.splice(0), { discard: true });
        yield* repo.upsertSubscription({
          ...subscription,
          commuteSchedules: read.closed
            ? []
            : read.asleep
              ? [closedWindow(now)]
              : subscription.commuteSchedules,
          locale: read.locale ?? subscription.locale,
          ...(read.lineless ? { favouriteLines: [] } : {}),
          ...(read.unfavourited
            ? { favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "99" }] }
            : {}),
        });
        const complete = snapshotOf(
          read.notices,
          now,
          reconcileUntimedNotices,
          stationNetwork?.stationIndex,
        );
        const snapshot = read.partial
          ? {
              ...complete,
              freshness: "stale" as const,
              partialRead: true,
              partialCoverage: read.retiring,
              alerts: complete.alerts.map((alert) => ({
                ...alert,
                partialSourceOnly: read.displayOnly ? (true as const) : undefined,
              })),
            }
          : complete;
        let overlap = read.overlapped;
        const afterEveryAgency: Effect.Effect<void>[] = [];
        yield* evaluator.evaluateAndDispatch(snapshot, now, {
          tickedAt: now - (read.waitedMinutes ?? 0) * MINUTE,
          stationNetwork,
          deadline: read.overrun ? Date.now() + MINUTE : undefined,
          deferAbsenceObservation: read.deferring
            ? (work) => void afterEveryAgency.push(work)
            : undefined,
          repository: {
            ...repo,
            recordDeliveries: (rows, terminalAt) => {
              onBatch?.(rows);
              const write = repo.recordDeliveries(rows, terminalAt);
              if (!read.held) return write;
              return Effect.sync(() => waiting.push(write.pipe(Effect.orDie)));
            },
            claimDelivery: (claim) =>
              Effect.gen(function* () {
                if (claim.alertId === read.refused) return false;
                if (read.rewritten && claim.phase === "recovery") {
                  const row = (yield* repo.getDelivery("sample", claim.alertId, "rider"))!;
                  yield* repo.recordDeliveries([{ ...row, mergedAlertIds: ["newer"] }], now);
                }
                if (overlap) {
                  overlap = false;
                  yield* evaluator.evaluateAndDispatch(snapshot, now).pipe(Effect.orDie);
                }
                return yield* repo.claimDelivery(claim);
              }),
          },
        });
        if (read.deferring) accepted.push("caller");
        if (read.overrun) vi.setSystemTime(Date.now() + 2 * MINUTE);
        yield* Effect.all(afterEveryAgency, { discard: true });
        vi.useRealTimers();
        pushes.push(accepted);
        if (attempts > before) attempted.push(index);
      }
      const status = (alertId: string) =>
        repo.getDelivery("sample", alertId, "rider").pipe(Effect.map((row) => row?.status));
      const ledger = yield* repo.getDeliveriesForSubscriptions("sample", ["rider"]);
      return {
        pushes,
        outstanding: ledger.length,
        owed: ledger.filter((row) => row.status === "push_owed").length,
        attempted,
        texts,
        tags,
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
        { notices: [closure], refused: "closure" },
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

describe.each<Store>(["memory", "SQL"])("repeated rejections (%s)", (store) => {
  const eased = downgraded(closure);

  it.each([
    { failure: "a rate limit", rejected: { statusCode: 429 } },
    { failure: "a named wait", rejected: { statusCode: 503, waitMinutes: 30 } },
    { failure: "a hard rejection", rejected: { statusCode: 400 } },
  ])("backs a repeat off at once after $failure", async ({ rejected }) => {
    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [eased] },
        { notices: [closure], rejected },
        { notices: [eased, detour], minutes: 1 },
      ],
      { store },
    );

    expect(pushes.at(-1)).toEqual([]);
  });

  const everyMinute = (notices: readonly Notice[]) =>
    Array.from({ length: 31 }, (): Read => ({ notices, rejected: true, minutes: 1 }));

  it.each([
    // A first all-clear backs off from its first failure.
    { send: "a first all-clear", before: [closure], failing: [], expected: [0, 2, 6, 14, 30] },
    // A held one retries once at once, then backs off the same way.
    {
      send: "a held all-clear",
      before: [closure, eased],
      failing: [],
      expected: [0, 1, 5, 13, 29],
    },
    { send: "a late push", before: [], failing: [eased], expected: [0, 1, 5, 13, 29] },
  ])("backs off exponentially while $send keeps failing", async ({ before, failing, expected }) => {
    const opening: readonly Read[] = before.length
      ? before.map((entry) => ({ notices: [entry] }))
      : [{ notices: [closure], refused: "closure" }];

    const { attempted } = await replay([...opening, ...everyMinute(failing)], { store });

    expect(
      attempted.filter((read) => read >= opening.length).map((read) => read - opening.length),
    ).toEqual(expected);
  });
});

describe.each<Store>(["memory", "SQL"])("late push delivery (%s)", (store) => {
  const eased = downgraded(closure);

  it("sends once across overlapping evaluations", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [eased], overlapped: true },
      ],
      { store },
    );

    expect(pushes.at(-1)).toEqual(["alert closure"]);
  });

  it("quotes the notice while it still reaches the rider's route", async () => {
    const { texts } = await replay(
      [{ notices: [closure], refused: "closure" }, { notices: [eased] }],
      { store },
    );

    expect(texts).toEqual([expect.objectContaining({ title: "🚨 Transit: Delays: closure" })]);
  });

  it("names only the rider's route once the notice has moved off it", async () => {
    const moved = { ...eased, title: "Delays: Harbour Street", routeIds: ["20"] };

    const { texts } = await replay(
      [{ notices: [closure], refused: "closure" }, { notices: [moved] }],
      { store },
    );

    expect(texts).toEqual([
      { title: "🚨 Route 15: Transit Alert", body: "Transit service alert", url: "/" },
    ]);
  });
});

describe.each<Store>(["memory", "SQL"])("every merged source (%s)", (store) => {
  const alpha = notice("closure", { title: "Alpha" });
  const bravo = notice("detour", { title: "Alpha" });

  it.each([
    {
      change: "the kept notice leaves",
      reads: [[alpha, bravo], [tripOnly(bravo)], [tripOnly(bravo)], []],
    },
    {
      change: "the other copy eases before the kept notice leaves",
      reads: [[alpha, bravo], [alpha, downgraded(bravo)], [downgraded(bravo)], []],
    },
    {
      change: "a copy merged after the push outlives it",
      reads: [[alpha], [alpha, bravo], [tripOnly(bravo)], []],
    },
  ])("holds the all-clear when $change", async ({ reads }) => {
    const { pushes } = await replay(
      reads.map((notices) => ({ notices })),
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it("holds another all-clear while a merged copy of a rewritten notice has eased", async () => {
    const other = notice("other", { title: "Bravo" });
    const rewritten = { ...alpha, title: "Charlie", routeIds: ["20"] };

    const { pushes } = await replay([
      { notices: [alpha, bravo] },
      { notices: [alpha, bravo, other] },
      { notices: [rewritten, downgraded(bravo)] },
      { notices: [] },
    ]);

    expect(pushes.slice(0, 3)).toEqual([["alert closure"], ["alert other"], []]);
    expect(pushes[3]).toEqual(["clear 15"]);
  });

  it("keeps the all-clear through a closed window while only a copy remains", async () => {
    const { pushes } = await replay(
      [
        { notices: [alpha, bravo] },
        { notices: [tripOnly(bravo)], closed: true },
        { notices: [tripOnly(bravo)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it("keeps a copy that only a partial read showed merged", async () => {
    const eased = (source: Notice) => ({ ...downgraded(source), title: "Delays: Alpha" });

    const { pushes } = await replay(
      [
        { notices: [alpha] },
        { notices: [eased(alpha), eased(bravo)], partial: true },
        { notices: [eased(bravo)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it("keeps the copies of a late push whose text names only the target", async () => {
    // Both copies have moved to another route, so neither is quoted.
    const moved = (source: Notice) => ({ ...source, title: "Alpha", routeIds: ["20"] });

    const { pushes } = await replay(
      [
        { notices: [alpha], rejected: true },
        { notices: [moved(downgraded(alpha)), moved(downgraded(bravo))] },
        { notices: [moved(downgraded(bravo))] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"], [], ["clear 15"]]);
  });

  it("keeps a copy that merges on the read where the rider changes language", async () => {
    // Shared wording lets the eased copies merge.
    const eased = (source: Notice) => ({ ...downgraded(source), title: "Delays: Alpha" });
    const { pushes } = await replay(
      [
        { notices: [alpha] },
        { notices: [eased(alpha), eased(bravo)], locale: "fr-CA" },
        { notices: [eased(bravo)], locale: "fr-CA" },
        { notices: [], locale: "fr-CA" },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });

  it("holds the all-clear for an untimed copy folded into a timed notice", async () => {
    // Differing later paragraphs keep ordinary deduplication from merging the pair.
    const copy = notice("detour", {
      title: "No service: Quarry",
      description: "The road is closed.\nMore to follow.",
      affectedStations: ["Quarry"],
      startsAt: 0,
    });
    const timed = {
      ...copy,
      id: "closure",
      description: "The road is closed.\nRepairs are under way.",
      startsAt: START - MINUTE,
      endsAt: START + 10_000 * MINUTE,
    };

    const { pushes } = await replay(
      [{ notices: [timed, copy] }, { notices: [downgraded(copy)] }, { notices: [] }],
      { store, reconcileUntimedNotices: true },
    );

    expect(pushes).toEqual([["alert closure"], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("a rider with no commute window (%s)", (store) => {
  const eased = downgraded(closure);
  const day = 24 * 60;

  it.each([
    { held: "briefly", days: 7, expected: ["clear 15"] },
    { held: "past the limit", days: 9, expected: [] },
  ])("keeps a row held $held accordingly, without a push", async ({ days, expected }) => {
    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [eased], closed: true },
        { notices: [eased], closed: true, minutes: days * day },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes.slice(1)).toEqual([[], [], expected]);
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

describe.each<Store>(["memory", "SQL"])("an older evaluation saving late (%s)", (store) => {
  const copy = (id: string) => notice(id, { title: "Alpha" });
  const [alpha, bravo, charlie] = [copy("closure"), copy("detour"), copy("extra")];
  const eased = (source: Notice) => ({ ...downgraded(source), title: "Delays: Alpha" });

  it("keeps the merged copy a newer evaluation added", async () => {
    const { pushes } = await replay(
      [
        { notices: [alpha] },
        { notices: [alpha, bravo], held: true },
        { notices: [alpha, bravo, charlie] },
        { notices: [eased(charlie)], releaseHeld: true },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], [], ["clear 15"]]);
  });

  it("keeps the row held, so a returning closure pushes again", async () => {
    const { pushes } = await replay(
      [
        { notices: [alpha] },
        { notices: [alpha, bravo], held: true },
        { notices: [eased(alpha), eased(bravo)] },
        { notices: [alpha, bravo], releaseHeld: true },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["alert closure"]]);
  });

  it("starts the wait again once a missing copy is listed", async () => {
    const { pushes } = await replay(
      [
        { notices: [alpha, bravo] },
        { notices: [alpha] },
        { notices: [alpha, bravo] },
        { notices: [alpha] },
        { notices: [eased(bravo)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], [], [], ["clear 15"]]);
  });

  it("cannot drop a copy a newer evaluation still lists", async () => {
    const { pushes } = await replay(
      [
        { notices: [alpha, bravo] },
        { notices: [alpha], held: true },
        { notices: [alpha, bravo] },
        { notices: [eased(bravo)], releaseHeld: true },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("an owed push severe only elsewhere (%s)", (store) => {
  it("is sent late, naming only the rider's route", async () => {
    const identity = { namespace: "sample", value: "quarry" };
    const here = notice("closure", { incidentIdentity: identity });
    const moved = { ...here, routeIds: ["20"] };

    const { pushes, texts } = await replay(
      [{ notices: [here], rejected: true }, { notices: [moved] }, { notices: [moved] }],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"], []]);
    expect(texts[0]?.title).toContain("15");
    expect(texts[0]?.body).not.toContain("closure");
  });
});

describe.each<Store>(["memory", "SQL"])("a partial read that cannot push (%s)", (store) => {
  it("still records the copies it shows merged", async () => {
    const copy = (id: string) => ({ ...downgraded(notice(id)), title: "Delays: Alpha" });

    const { pushes } = await replay(
      [
        { notices: [notice("closure", { title: "Alpha" })] },
        { notices: [copy("closure"), copy("detour")], partial: true, displayOnly: true },
        { notices: [copy("detour")] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("owed pushes on a partial read (%s)", (store) => {
  it("sends one whose notice has eased and is in the read", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(closure)], partial: true },
      ],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"]]);
  });

  it("waits when the notice is missing from the read", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(detour)], partial: true },
        { notices: [downgraded(closure)] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("rows left in another language (%s)", (store) => {
  it("closes one even when an all-clear for the same incident goes out", async () => {
    const identity = { namespace: "sample", value: "quarry" };
    const first = notice("closure", { incidentIdentity: identity });
    const second = notice("detour", { incidentIdentity: identity });

    const { pushes } = await replay(
      [
        { notices: [first] },
        { notices: [downgraded(first)] },
        { notices: [downgraded(first), second] },
        // The held row follows the rider; the severe one stays in the earlier language.
        { notices: [downgraded(first), second], locale: "fr-CA" },
        { notices: [], locale: "fr-CA" },
        { notices: [second], locale: "fr-CA" },
      ],
      { store },
    );

    expect(pushes).toEqual([
      ["alert closure"],
      [],
      ["alert detour"],
      [],
      ["clear 15"],
      ["alert detour"],
    ]);
  });

  it("lets its ended incident push again while the route stays disrupted", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [detour], locale: "fr-CA" },
        { notices: [closure, detour] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], ["alert detour"], both]);
  });
});

describe.each<Store>(["memory", "SQL"])("further holds (%s)", (store) => {
  it("holds a postponed notice merged with an ended identical one", async () => {
    const alpha = notice("closure", { title: "Alpha" });
    const day = 24 * 60 * MINUTE;
    const postponed = startingAt(alpha, START + 4 * day);
    const ended = {
      ...notice("detour", { title: "Alpha" }),
      startsAt: START - MINUTE,
      endsAt: START + 100 * MINUTE,
    };

    const { pushes } = await replay(
      [{ notices: [alpha] }, { notices: [postponed, ended] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], ["clear 15"]]);
  });

  it("blocks a route while a network notice edited to name only trips is published", async () => {
    const storm = notice("detour", { title: "No service anywhere", routeIds: undefined });

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [closure, storm] },
        { notices: [tripOnly(storm)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes.slice(0, 3)).toEqual([["alert closure"], ["alert detour"], []]);
    expect(pushes[3]).toContain("clear 15");
  });

  it("holds for an unmerged notice that shared the incident", async () => {
    // Differing later paragraphs keep deduplication from merging the pair.
    const copy = (id: string, detail: string) =>
      notice(id, { title: "Alpha", description: `The road is closed.\n${detail}` });
    const first = copy("closure", "Crews are on site.");
    const second = copy("detour", "Use another road.");

    const { pushes } = await replay(
      [{ notices: [first, second] }, { notices: [downgraded(second)] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], ["clear 15"]]);
  });

  it("keeps the earlier copies when a notice is sent again", async () => {
    const alpha = notice("closure", { title: "Alpha" });
    const bravo = notice("detour", { title: "Alpha" });

    const { pushes } = await replay(
      [
        { notices: [alpha, bravo] },
        { notices: [{ ...alpha, title: "Charlie" }] },
        { notices: [downgraded(bravo)] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], ["alert closure"], [], ["clear 15"]]);
  });

  it("owes a rejected push under every merged copy", async () => {
    const alpha = notice("closure", { title: "Alpha" });
    const bravo = notice("detour", { title: "Alpha" });

    const { pushes } = await replay(
      [
        { notices: [alpha, bravo], rejected: true },
        { notices: [{ ...downgraded(bravo), title: "Delays: Alpha" }] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], ["alert detour"]]);
  });

  it("keeps a held all-clear past eight days when the window can still open", async () => {
    const eased = downgraded(closure);
    const day = 24 * 60;

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [eased], asleep: true },
        { notices: [eased], asleep: true, minutes: 9 * day },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes.slice(1)).toEqual([[], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("a feed that changes IDs (%s)", (store) => {
  it("writes each row at most once a read and keeps its ID list short", async () => {
    const reads = Array.from({ length: 40 }, (_, index) => ({
      notices: [notice(`closure-${index}`, { title: "Alpha" })],
      minutes: 1,
    }));
    const batches: (readonly AlertDeliveryRecord[])[] = [];

    const { pushes } = await replay([...reads, { notices: [] }], {
      store,
      onBatch: (rows) => batches.push(rows),
    });

    expect(pushes.flat()).toEqual(["alert closure-0", "clear 15"]);
    expect(batches.length).toBeLessThanOrEqual(reads.length + 1);
    expect(Math.max(...batches.map((rows) => rows.length))).toBe(1);
    // Absent IDs leave five minutes after a complete read first lacks them.
    expect(
      Math.max(...batches.flat().map((row) => row.mergedAlertIds?.length ?? 0)),
    ).toBeLessThanOrEqual(7);
  });

  it("caps the list and holds on any ongoing notice once it is full", async () => {
    const copies = Array.from({ length: 40 }, (_, index) =>
      notice(`copy-${index}`, { title: "Alpha" }),
    );
    const unrelated = notice("elsewhere", { ...downgraded(closure), routeIds: ["99"] });
    const sizes: number[] = [];

    const { pushes } = await replay(
      // Two complete reads without the copies would trim a list that is not full.
      [{ notices: copies }, { notices: [unrelated] }, { notices: [unrelated] }, { notices: [] }],
      { store, onBatch: (rows) => rows.forEach((r) => sizes.push(r.mergedAlertIds?.length ?? 0)) },
    );

    expect(pushes).toEqual([["alert copy-0"], [], [], ["clear 15"]]);
    expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(MERGED_ALERT_ID_LIMIT);
  });
});

describe.each<Store>(["memory", "SQL"])("what may drop a merged copy (%s)", (store) => {
  const identity = { namespace: "sample", value: "quarry" };
  const copy = (id: string) => notice(id, { title: "Alpha", incidentIdentity: identity });
  const [alpha, bravo] = [copy("closure"), copy("detour")];
  const eased = { ...downgraded(bravo), title: "Delays: Alpha" };

  it.each([
    {
      reads: "a partial read long after the copy went missing",
      middle: [{ notices: [alpha] }, { notices: [alpha], partial: true }],
    },
    {
      reads: "a partial read that is first to lack the copy",
      middle: [{ notices: [alpha], partial: true }, { notices: [alpha] }],
    },
    {
      reads: "complete reads in another language",
      middle: [
        { notices: [alpha], locale: "fr-CA" as const },
        { notices: [alpha], locale: "fr-CA" as const },
      ],
    },
  ])("keeps it through $reads", async ({ middle }) => {
    const { pushes } = await replay(
      [{ notices: [alpha, bravo] }, ...middle, { notices: [eased] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("narrow guards (%s)", (store) => {
  const day = 24 * 60;

  it("claims no all-clear for a row rewritten since it was read", async () => {
    const { pushes } = await replay(
      [{ notices: [closure] }, { notices: [], rewritten: true }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], ["clear 15"]]);
  });

  it("holds nothing for a route that is no longer a favourite", async () => {
    const eased = downgraded(closure);

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [eased], unfavourited: true },
        { notices: [eased] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], []]);
  });

  it("keeps no all-clear for a held route removed outside the commute window", async () => {
    const eased = downgraded(closure);

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [eased], unfavourited: true, closed: true },
        { notices: [eased] },
        { notices: [] },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], []]);
  });

  it("drops an owed push once newer wording of its notice was delivered", async () => {
    const reworded = { ...closure, title: "No service: bridge" };

    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        // The batch that would close the owed row never lands.
        { notices: [reworded], held: true },
        { notices: [downgraded(reworded)] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"], []]);
  });

  it("closes an owed push unsent for eight days while its notice stays", async () => {
    const { pushes, owed } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(closure)], minutes: 9 * day },
      ],
      { store },
    );

    expect(pushes).toEqual([[], []]);
    expect(owed).toBe(0);
  });

  it("closes an owed push missing from partial reads for a day", async () => {
    const { pushes, owed } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(detour)], partial: true, minutes: 25 * 60 },
        { notices: [downgraded(closure)] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], []]);
    expect(owed).toBe(0);
  });

  it("sends an owed push that turned eight days old while its run waited", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(closure)], minutes: 8 * day + 2, waitedMinutes: 5 },
      ],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"]]);
  });

  it("keeps an owed push that a partial read's wait took past a day", async () => {
    const { pushes } = await replay(
      [
        { notices: [closure], rejected: true },
        { notices: [downgraded(detour)], partial: true, minutes: day + 2, waitedMinutes: 5 },
        { notices: [downgraded(closure)] },
      ],
      { store },
    );

    expect(pushes).toEqual([[], [], ["alert closure"]]);
  });

  it("blocks the all-clear for a route that still owes a push", async () => {
    const moved = { ...downgraded(detour), routeIds: ["20"] };

    const { pushes } = await replay(
      [
        { notices: [closure] },
        { notices: [closure, detour], rejected: true },
        { notices: [moved], refused: "detour" },
      ],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], []]);
  });
});

const delays = (id: string, overrides: Partial<GenericAlert> = {}) =>
  downgraded(notice(id, overrides));
const stationRider: PushSubscriptionRecord = {
  ...rider,
  favouriteStations: [{ agencyId: "sample", stationName: "Campus" }],
  favouriteSurfaceRoutes: [],
};
const atStation = { routeIds: undefined, affectedStations: ["Campus"] };
const networkWide = { routeIds: undefined };

describe.each<Store>(["memory", "SQL"])("all-clear wording (%s)", (store) => {
  /** The all-clear sent when `ended` leaves and the other notices stay. */
  async function allClear(
    ended: Notice,
    remaining: readonly Notice[],
    subscription = rider,
    locale: UiLocale = "en-CA",
  ) {
    const { pushes, texts } = await replay(
      [
        { notices: [ended], locale },
        { notices: remaining, locale },
      ],
      { subscription, store },
    );
    expect(pushes[1]!.filter((push) => push.startsWith("clear"))).toHaveLength(1);
    return texts.at(-1)!;
  }

  it.each([
    {
      locale: "en-CA" as const,
      title: "⚠️ Service Update: Route 15",
      body: "The severe disruption on Route 15 has ended; delays may remain.",
    },
    {
      locale: "fr-CA" as const,
      title: "⚠️ Mise à jour du service : Itinéraire 15",
      body: "Itinéraire 15 : la perturbation majeure est terminée, mais des retards sont encore possibles.",
    },
  ])("says delays may remain ($locale)", async ({ locale, title, body }) => {
    expect(await allClear(closure, [delays("slow")], rider, locale)).toMatchObject({
      title,
      body,
    });
  });

  it.each([
    {
      reached: "a line by its own notice",
      ended: { routeIds: ["1"] },
      remaining: { routeIds: ["1"] },
      subscription: lineRider,
    },
    {
      reached: "a route by a network notice",
      ended: {},
      remaining: networkWide,
      subscription: rider,
    },
    {
      reached: "a route by a trips-only notice naming none",
      ended: {},
      remaining: { ...networkWide, tripScoped: true as const, tripIds: ["t1"] },
      subscription: rider,
    },
    {
      reached: "a station rider's line by a notice naming no line",
      ended: { routeIds: ["1"], affectedStations: ["Campus"] },
      remaining: atStation,
      subscription: stationRider,
    },
    {
      reached: "a station rider's line by delays at the station on another line",
      ended: { routeIds: ["1"], affectedStations: ["Campus"] },
      remaining: { routeIds: ["2"], affectedStations: ["Campus"] },
      subscription: stationRider,
    },
    {
      reached: "an unnamed target by a favourite station",
      ended: atStation,
      remaining: atStation,
      subscription: stationRider,
    },
  ])("qualifies it while delays reach $reached", async ({ ended, remaining, subscription }) => {
    const text = await allClear(
      notice("closure", ended),
      [delays("slow", remaining)],
      subscription,
    );

    expect(text.body).toContain("delays may remain");
  });

  it.each([
    {
      remaining: "delays on another route",
      ended: closure,
      other: delays("slow", { routeIds: ["20"] }),
      subscription: rider,
      target: "Route 15",
    },
    {
      remaining: "delays still to start",
      ended: closure,
      other: startingAt(delays("slow"), START + 48 * 60 * MINUTE),
      subscription: rider,
      target: "Route 15",
    },
    {
      remaining: "delays at a station, for a route",
      ended: closure,
      other: delays("slow", atStation),
      subscription: { ...stationRider, favouriteSurfaceRoutes: rider.favouriteSurfaceRoutes },
      target: "Route 15",
    },
  ])("reports normal service beside $remaining", async ({ ended, other, subscription, target }) => {
    const text = await allClear(ended, [other], subscription);

    expect(text.body).toBe(`Normal service has resumed on ${target}.`);
  });
});

describe.each<Store>(["memory", "SQL"])(
  "a station rider's debt beside other lines (%s)",
  (store) => {
    const onFirstLine = notice("n", { routeIds: ["1"], affectedStations: ["Campus"] });
    const onSecondLine = { ...onFirstLine, routeIds: ["2"] };
    const delayed = delays("o", { routeIds: ["2"], affectedStations: ["Campus"] });

    it("sends the earlier line's all-clear while a delay stays at the station on another line", async () => {
      const { pushes, texts } = await replay(
        [
          { notices: [onFirstLine, delayed] },
          { notices: [onSecondLine, delayed] },
          { notices: [delayed] },
          { notices: [delayed] },
        ],
        { subscription: stationRider, store },
      );

      // The debt's send time follows its own line, so the other line's delay only words it.
      expect(pushes).toEqual([["alert n"], ["alert n"], ["clear R2", "clear R1"], []]);
      expect(texts.at(-1)!.title).toBe("⚠️ Service Update: Line R1");
    });
  },
);

describe.each<Store>(["memory", "SQL"])(
  "a previous-language delivery under a network suspension (%s)",
  (store) => {
    const storm = notice("storm", networkWide);
    const flood = notice("flood", networkWide);
    const french = "fr-CA" as const;

    it("pushes again when its incident returns", async () => {
      const { pushes } = await replay(
        [{ notices: [storm] }, { notices: [flood], locale: french }, { notices: [storm] }],
        { store },
      );

      expect(pushes).toEqual([["alert storm"], ["alert flood"], ["alert storm"]]);
    });

    it("sends no all-clear until the suspension ends", async () => {
      const { pushes } = await replay(
        [
          { notices: [storm] },
          { notices: [flood], locale: french },
          { notices: [flood] },
          { notices: [] },
        ],
        { store },
      );

      expect(pushes).toEqual([
        ["alert storm"],
        ["alert flood"],
        ["alert flood"],
        ["clear service"],
      ]);
    });

    it("keeps its all-clear for a rider who changes back", async () => {
      const { pushes, texts } = await replay(
        [
          { notices: [notice("closure", atStation)] },
          { notices: [flood], locale: french },
          { notices: [delays("slow", atStation)] },
        ],
        { subscription: stationRider, store },
      );

      expect(pushes).toEqual([["alert closure"], ["alert flood"], ["clear service"]]);
      expect(texts.at(-1)!.body).toBe(
        "The severe disruption on Transit service has ended; delays may remain.",
      );
    });
  },
);

const identity = (value: string) => ({ namespace: "sample", value });

describe.each<Store>(["memory", "SQL"])("a held earlier target (%s)", (store) => {
  const stop = (id: string, name: string, lines: string[]) => ({
    id: `feed-${id}`,
    schematicId: id,
    name,
    lat: 43.5,
    lon: -79.5,
    lines,
    platformIds: [`stop-${id}`],
    departureRouteIds: lines,
  });
  const stationNetwork: StationNetwork = {
    stations: [],
    stationIndex: [stop("harbour", "Sample Harbour", ["16"]), stop("park", "Sample Park", ["R2"])],
  };
  const subscription: PushSubscriptionRecord = {
    ...rider,
    favouriteLines: [{ agencyId: "sample", lineId: "R2" }],
    favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "16" }],
  };
  const first = notice("detour", { routeIds: ["16"] });
  const other = notice("closure", { routeIds: ["16"] });
  const later = notice("later", { routeIds: ["16"] });
  const moved = { ...first, routeIds: ["2"] };

  it.each([
    {
      eased: "its route and a station there",
      left: downgraded({ ...moved, affectedStations: ["stop-harbour"] }),
    },
    {
      eased: "only a station elsewhere",
      left: downgraded({ ...first, routeIds: [], affectedStations: ["stop-park"] }),
    },
  ])("takes no other row's all-clear while its eased notice names $eased", async ({ left }) => {
    const { pushes } = await replay(
      [
        { notices: [first] },
        { notices: [first, other] },
        { notices: [moved, other] },
        { notices: [left] },
        { notices: [left, later] },
        { notices: [left] },
        { notices: [] },
      ],
      { subscription, stationNetwork, store },
    );

    expect(pushes.slice(3, 6)).toEqual([["clear 16"], ["alert later"], ["clear 16"]]);
    expect([...pushes[6]!].sort()).toEqual(["clear 16", "clear R2"]);
  });
});

describe.each<Store>(["memory", "SQL"])("a notice re-sent under another target (%s)", (store) => {
  const subscription = { ...rider, favouriteLines: lineRider.favouriteLines };
  const onBoth = { ...closure, routeIds: ["15", "1"] };
  const onLine = { ...closure, routeIds: ["1"] };
  const sorted = (pushes: readonly string[][]) => pushes.map((read) => [...read].sort());
  const run = (reads: readonly Read[], rider = subscription) =>
    replay(reads, { subscription: rider, store });

  it("sends both all-clears after a sibling's row closed in favour of the moved one", async () => {
    const { pushes, outstanding } = await run([
      { notices: [closure, detour] },
      { notices: [closure] },
      { notices: [onBoth] },
      { notices: [] },
      { notices: [] },
    ]);

    expect(sorted(pushes)).toEqual([both, [], ["alert closure"], ["clear 15", "clear R1"], []]);
    expect(outstanding).toBe(0);
  });

  it("clears the earlier target once the notice no longer names it", async () => {
    const { pushes, texts } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine] },
      { notices: [] },
    ]);

    expect(pushes).toEqual([["alert closure"], ["alert closure"], ["clear 15"], ["clear R1"]]);
    expect(texts[2]).toEqual({
      title: "✅ Service Resumed: Route 15",
      body: expect.any(String),
      url: "/",
    });
  });

  it.each([
    { reach: "the eased notice names it", notices: [downgraded(onBoth)] },
    { reach: "another severe notice names it", notices: [onLine, detour] },
    {
      reach: "the eased notice names no route",
      notices: [downgraded({ ...closure, routeIds: [] })],
    },
    { reach: "a network notice covers it", notices: [onLine, notice("storm", networkWide)] },
  ])("holds the earlier target's all-clear only while $reach", async ({ notices }) => {
    // The other notices stay unsent, so no row of theirs can clear the route instead.
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onBoth] },
      { notices, refused: notices[1]?.id },
      { notices, refused: notices[1]?.id },
      { notices: [] },
    ]);

    expect(pushes.slice(2, 4).flat()).not.toContain("clear 15");
    expect(pushes[4]).toContain("clear 15");
  });

  it("holds the earlier target's all-clear while a merged copy names it only in hidden text", async () => {
    const hidden = [
      { id: "merged", title: "Route 1 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
      { id: "merged", title: "Route 15 suspended", routeIds: ["1"], effect: "NO_SERVICE" },
    ];

    const { pushes, outstanding } = await run([
      { notices: [closure] },
      { notices: [onBoth] },
      { notices: [onLine, ...hidden], refused: "merged" },
      { notices: [onLine, ...hidden], refused: "merged" },
      { notices: [onLine] },
      { notices: [] },
    ]);

    expect(pushes.slice(2, 4).flat()).not.toContain("clear 15");
    expect(pushes.slice(4).flat()).toContain("clear 15");
    expect(outstanding).toBe(0);
  });

  it.each([
    { reach: "names only routes the rider ignores", routeIds: ["20"], cleared: true },
    { reach: "names another favourite", routeIds: ["15"], cleared: false },
  ])(
    "decides a network notice's earlier all-clear when it $reach",
    async ({ routeIds, cleared }) => {
      const narrowed = { ...closure, routeIds: ["1"] };

      const { pushes } = await run([
        { notices: [{ ...closure, ...networkWide }] },
        { notices: [narrowed] },
        { notices: [{ ...closure, routeIds }] },
        { notices: [] },
      ]);

      expect(pushes[2]!.includes("clear service")).toBe(cleared);
      expect(pushes.slice(2).flat()).toContain("clear service");
    },
  );

  it.each([
    {
      left: "a trips-only notice",
      first: closure,
      target: "15",
      rest: tripOnly({ ...closure, routeIds: [] }),
    },
    {
      left: "an eased network notice",
      first: { ...closure, ...networkWide },
      target: "service",
      rest: delays("closure", networkWide),
    },
  ])(
    "holds the earlier target while $left naming no line or route remains",
    async ({ first, target, rest }) => {
      const { pushes } = await run([
        { notices: [first] },
        { notices: [onLine] },
        { notices: [rest], lineless: true },
        { notices: [], lineless: true },
      ]);

      expect(pushes.slice(2)).toEqual([[], [`clear ${target}`]]);
    },
  );

  it("sends one all-clear when two notices owing a target end together", async () => {
    const moved = [onLine, notice("detour", { routeIds: ["1"] })];

    const { pushes, outstanding } = await run([
      { notices: [closure, detour] },
      { notices: moved },
      { notices: moved },
      { notices: moved },
    ]);

    expect(pushes.slice(2)).toEqual([["clear 15"], []]);
    expect(outstanding).toBe(2);
  });

  it("holds the earlier target while the eased notice names the rider's station", async () => {
    const eased = downgraded({
      ...onLine,
      description: "Buses skip Central station.",
    });
    const follower = {
      ...subscription,
      favouriteStations: [{ agencyId: "sample", stationName: "Central" }],
    };

    const { pushes } = await run(
      [
        { notices: [closure] },
        { notices: [onLine] },
        { notices: [{ ...eased, title: "Delays at Central station" }] },
        { notices: [] },
      ],
      follower,
    );

    expect(pushes[2]).toEqual([]);
    expect([...pushes[3]!].sort()).toEqual(["clear 15", "clear R1"]);
  });

  it("sends one all-clear per target when a notice moves away and back", async () => {
    const { pushes, outstanding } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onBoth, detour], refused: "detour" },
      { notices: [closure] },
      { notices: [] },
      { notices: [] },
    ]);

    expect(pushes[4]!.filter((push) => push === "clear 15")).toHaveLength(1);
    expect(pushes.flat().filter((push) => push === "clear R1")).toHaveLength(1);
    expect(outstanding).toBe(0);
  });

  it("says the earlier target resumed once when a sibling ends as the notice moves", async () => {
    const { pushes, outstanding } = await run([
      { notices: [closure, detour] },
      { notices: [onLine] },
      { notices: [onLine] },
    ]);

    expect(pushes).toEqual([both, ["alert closure", "clear 15"], []]);
    expect(outstanding).toBe(1);
  });

  it("pushes every re-sent wording, including the earlier one returning", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [closure] },
    ]);

    expect(pushes).toEqual([["alert closure"], ["alert closure"], ["alert closure"]]);
  });

  it("retries the earlier target's rejected all-clear", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine], rejected: true },
      { notices: [onLine] },
    ]);

    expect(pushes.slice(2)).toEqual([[], ["clear 15"]]);
  });

  it("sends the earlier target's all-clear at the next open window", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [], asleep: true },
      { notices: [] },
    ]);

    expect(pushes.slice(2)).toEqual([[], ["clear 15"]]);
  });

  it("moves the earlier target to the rider's new language with its notice", async () => {
    const moved = downgraded(onLine);

    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [moved], locale: "fr-CA", asleep: true },
      { notices: [], locale: "fr-CA" },
    ]);

    expect([...pushes[3]!].sort()).toEqual(["clear 15", "clear R1"]);
  });

  it("leaves the earlier target's all-clear until the caller's other work is done", async () => {
    const { pushes } = await run([
      { notices: [closure, notice("detour", { routeIds: ["1"] })] },
      { notices: [onLine] },
      { notices: [], deferring: true },
    ]);

    expect(pushes[2]).toEqual(["clear R1", "caller", "clear 15"]);
  });

  it("starts no deferred all-clear after the run's deadline, and sends it later", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine], deferring: true, overrun: true },
      { notices: [onLine] },
    ]);

    expect(pushes.slice(2)).toEqual([["caller"], ["clear 15"]]);
  });

  it("keeps its own all-clear when another notice's row for the target ends unheard", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine, detour] },
      { notices: [onLine, detour] },
      { notices: [onLine], asleep: true },
      { notices: [onLine] },
    ]);

    expect(pushes.slice(2)).toEqual([["alert detour"], [], [], ["clear 15"]]);
  });

  it("waits while a notice the rider never received may still disrupt its target", async () => {
    const slow = downgraded(detour);

    const { pushes, texts } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine, slow] },
      { notices: [onLine] },
    ]);

    expect(pushes.slice(2)).toEqual([[], ["clear 15"]]);
    expect(texts.at(-1)!.title).toBe("✅ Service Resumed: Route 15");
  });

  it("holds one earlier target's all-clear while another still reaches it", async () => {
    const moved = [onLine, notice("detour", { routeIds: ["1"] })];
    // Postponed, so only a hold keeps it: no current disruption names the route.
    const postponed = [startingAt(onBoth, START + 1_000 * MINUTE), moved[1]!];

    const { pushes } = await run([
      { notices: [closure, detour] },
      { notices: moved },
      // Without the line's rows, only the debts can hold each other.
      { notices: postponed, lineless: true },
      { notices: [], lineless: true },
    ]);

    expect(pushes.slice(2)).toEqual([[], ["clear 15"]]);
  });

  it.each([
    { change: "disappears", merged: [["twin"], [], []] },
    { change: "changes on every read", merged: [["twin"], ["second"], ["third"]] },
  ])("sends on the first clear read while a merged copy $change", async ({ merged }) => {
    // Identical wording folds each copy into the notice, which then names only the line.
    const [first, ...later] = merged.map((ids) => [
      onLine,
      ...ids.map((id) => notice(id, { title: closure.title, routeIds: ["1"] })),
    ]);
    const start = [closure, notice("twin", { title: closure.title })];

    const { pushes } = await run([
      { notices: start },
      { notices: first! },
      ...later.map((notices) => ({ notices })),
    ]);

    expect(pushes[2]).toEqual(["clear 15"]);
  });

  const routeDebt = "\u001fdebt:route:15\u001fclosure";
  /** The notice's wording again, which folds into it as a copy. */
  const copy = notice("detour", { title: closure.title, routeIds: ["1"] });
  const bulletin = { title: "Bulletin", effect: "OTHER_EFFECT" };
  const normalCopy: Notice = { ...copy, ...bulletin, routeIds: ["15"] };
  const postponedCopy = startingAt({ ...copy, routeIds: ["15"] }, START + 10_000 * MINUTE);

  it.each([
    { send: "is refused", read: { rejected: true }, then: "of normal severity", later: normalCopy },
    { send: "is refused", read: { rejected: true }, then: "postponed", later: postponedCopy },
    {
      send: "has its claim held elsewhere",
      read: { refused: routeDebt },
      then: "of normal severity",
      later: normalCopy,
    },
    {
      send: "has its claim held elsewhere",
      read: { refused: routeDebt },
      then: "postponed",
      later: postponedCopy,
    },
  ])(
    "holds on a copy merged while its all-clear $send, once that copy is $then",
    async ({ read, later }) => {
      const { pushes } = await run([
        { notices: [closure] },
        { notices: [onLine] },
        { notices: [onLine, copy], ...read },
        { notices: [later], lineless: true },
        { notices: [], lineless: true },
      ]);

      expect(pushes.slice(2)).toEqual([[], [], ["clear 15"]]);
    },
  );

  const second = notice("detour", { routeIds: ["15"] });
  const twin = notice("twin", { title: second.title });
  /** Both notices on the route, then the same two, in the same wording, on the line only. */
  const resent = (notices: readonly Notice[]): readonly Read[] => [
    { notices },
    { notices: notices.map((entry) => ({ ...entry, routeIds: ["1"] })) },
  ];

  it.each([
    {
      returns: "of normal severity",
      copies: [second],
      back: { ...second, ...bulletin },
      send: { rejectedClear: "15" },
    },
    {
      returns: "postponed",
      copies: [second],
      back: startingAt(second, START + 10_000 * MINUTE),
      send: { rejectedClear: "15" },
    },
    {
      returns: "as a merged copy only",
      copies: [second, twin],
      back: { ...twin, ...bulletin },
      send: { rejectedClear: "15" },
    },
    {
      returns: "of normal severity after a claim held elsewhere",
      copies: [second],
      back: { ...second, ...bulletin },
      send: { refused: routeDebt },
    },
  ])(
    "holds a refused shared all-clear while the other notice returns $returns",
    async ({ copies, back, send }) => {
      const { pushes, outstanding } = await run([
        ...resent([closure, ...copies]),
        { notices: [], ...send },
        { notices: [back], lineless: true },
        { notices: [], lineless: true },
        { notices: [], lineless: true },
      ]);

      expect(pushes[3]).toEqual([]);
      expect(pushes.slice(4)).toEqual([["clear 15"], []]);
      expect(outstanding).toBe(0);
    },
  );

  it("keeps a row beside a held debt of its target instead of handing it over", async () => {
    const unsent = notice("unsent", { routeIds: ["15"] });
    const postponed = startingAt(onBoth, START + 10_000 * MINUTE);

    const { outstanding } = await run([
      { notices: [closure, detour] },
      { notices: [onLine, detour] },
      // The detour row ends under a severe notice never sent, with only the held debt beside it.
      { notices: [postponed, unsent], refused: "unsent" },
    ]);

    // The line's row, the debt, the detour's row and the owed push.
    expect(outstanding).toBe(4);
  });

  it("keeps a debt released beside one that is still held", async () => {
    const held = [startingAt(onBoth, START + 10_000 * MINUTE), { ...second, routeIds: ["1"] }];

    const { pushes } = await run([
      ...resent([closure, second]),
      { notices: held, lineless: true },
      { notices: [{ ...second, ...bulletin }], lineless: true },
      { notices: [], lineless: true },
    ]);

    expect(pushes.slice(2)).toEqual([[], [], ["clear 15"]]);
  });

  it("leaves the owed push of a recipient read only for a debt", async () => {
    const follower = {
      ...subscription,
      favouriteSurfaceRoutes: [
        ...subscription.favouriteSurfaceRoutes,
        { agencyId: "sample", routeId: "16" },
      ],
    };
    const first = notice("closure", { routeIds: ["16"] });
    const moved = { ...first, routeIds: ["1"] };
    const owed = notice("other", { routeIds: ["15"] });

    const { pushes } = await run(
      [
        { notices: [first] },
        { notices: [moved] },
        // The line's row ends unheard, leaving only the route's debt outstanding.
        { notices: [], asleep: true },
        { notices: [owed], rejected: true },
        // Read for the debt alone: the owed notice is missing from this complete read.
        { notices: [], asleep: true },
        { notices: [downgraded(owed)] },
      ],
      follower,
    );

    expect(pushes.at(-1)).toContain("alert other");
  });

  it("keeps a merged copy of a debt an earlier refusal skipped", async () => {
    const other = notice("other", { routeIds: ["16"] });
    const moved = [onLine, { ...other, routeIds: ["1"] }];
    const folded = notice("twin", { title: other.title, routeIds: ["1"] });
    const follower = {
      ...subscription,
      favouriteSurfaceRoutes: [
        ...subscription.favouriteSurfaceRoutes,
        { agencyId: "sample", routeId: "16" },
      ],
    };

    const { pushes } = await run(
      [
        { notices: [closure, other] },
        { notices: moved },
        // The first debt's refusal leaves the second one unsent.
        { notices: [...moved, folded], rejected: true },
        { notices: [{ ...folded, ...bulletin, routeIds: ["16"] }], lineless: true },
        { notices: [], lineless: true },
      ],
      follower,
    );

    expect(pushes[3]).toEqual(["clear 15"]);
    expect(pushes[4]).toEqual(["clear 16"]);
  });

  it("replaces the earlier alert's notification with its all-clear", async () => {
    const { pushes, tags } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine] },
    ]);

    expect(pushes[2]).toEqual(["clear 15"]);
    expect(tags[2]).toBe(tags[0]);
  });

  const incident = (source: Notice, value: string): Notice => ({
    ...source,
    incidentIdentity: identity(value),
  });
  const quarry = incident(closure, "quarry");
  const quarryOnLine = incident(onLine, "quarry");
  const bridge = incident(onLine, "bridge");
  const other = incident(notice("other", { routeIds: ["1"] }), "quarry");

  it.each<{ kept: string; reads: readonly Read[] }>([
    {
      kept: "the re-sent alert",
      reads: [
        { notices: [quarry] },
        { notices: [downgraded(quarry)] },
        { notices: [quarryOnLine] },
        { notices: [quarryOnLine] },
      ],
    },
    {
      kept: "the re-sent alert's own all-clear",
      reads: [
        { notices: [quarry] },
        { notices: [downgraded(quarry)] },
        { notices: [quarryOnLine] },
        { notices: [detour], refused: "detour" },
        { notices: [] },
      ],
    },
    {
      kept: "another severe alert of that incident",
      reads: [{ notices: [quarry] }, { notices: [bridge] }, { notices: [bridge, other] }],
    },
    {
      kept: "a late alert pushed moments earlier",
      reads: [
        { notices: [quarry] },
        { notices: [bridge] },
        { notices: [bridge, other], rejected: true },
        { notices: [bridge, downgraded(other)] },
      ],
    },
    {
      kept: "another held alert of that incident",
      reads: [
        { notices: [quarry] },
        { notices: [bridge] },
        { notices: [bridge, other, detour], refused: "detour" },
        { notices: [bridge, downgraded(other)] },
      ],
    },
  ])("leaves the notification of $kept in place", async ({ reads }) => {
    const { pushes, tags } = await run(reads);

    const sent = pushes.flat();
    const earlier = sent.indexOf("clear 15");
    expect(earlier).toBeGreaterThan(-1);
    // The first alert is the only earlier push whose notification may be replaced.
    expect(tags.slice(1).filter((tag) => tag === tags[earlier])).toHaveLength(1);
  });

  it("leaves the tag of a severe incident whose alert has yet to go out", async () => {
    const { pushes, tags } = await run([
      { notices: [quarry] },
      { notices: [bridge] },
      { notices: [bridge, other], refused: "other" },
    ]);

    expect(pushes[2]).toEqual(["clear 15"]);
    expect(tags.at(-1)).not.toBe(tags[0]);
  });

  it("records nothing for an earlier target the rider no longer follows", async () => {
    const { outstanding } = await run(
      [{ notices: [closure] }, { notices: [onLine], unfavourited: true }],
      { ...lineRider, favouriteSurfaceRoutes: rider.favouriteSurfaceRoutes },
    );

    expect(outstanding).toBe(1);
  });

  it("closes it after eight days for a rider who can never be notified", async () => {
    const { pushes, outstanding } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [], closed: true, minutes: 9 * 24 * 60 },
    ]);

    expect(pushes[2]).toEqual([]);
    expect(outstanding).toBe(0);
  });

  it("retires it silently once partial reads keep lacking its notice", async () => {
    const gap = { notices: [], partial: true, retiring: true } as const;

    const { pushes, outstanding } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      gap,
      gap,
    ]);

    expect(pushes.slice(2)).toEqual([[], []]);
    expect(outstanding).toBe(0);
  });
});

describe("an earlier target under a query budget", () => {
  it("takes no query from a later language's push", async () => {
    const binding = await createMemoryD1();
    const repository = (limit?: number) =>
      makeD1SubscriptionRepositoryService(binding, {
        fallbackTimezone: "UTC",
        queryBudget: limit === undefined ? undefined : createInvocationBudget(limit),
      });
    const sent: string[] = [];
    const evaluator = createLiveAlertEvaluatorService().pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(SubscriptionRepository, repository()),
          createMockVapidClient(async (subscription, payload) => {
            sent.push(`${subscription.id} ${payload.data?.alertId}`);
            return { success: true, statusCode: 201, expired: false };
          }),
        ),
      ),
    );
    const french: PushSubscriptionRecord = {
      ...lineRider,
      id: "french",
      endpoint: "https://push.example.test/french",
      locale: "fr-CA",
      favouriteLines: [{ agencyId: "sample", lineId: "R2" }],
    };
    const english = { ...rider, favouriteLines: lineRider.favouriteLines };
    const flood = notice("flood", { routeIds: ["2"] });

    await Effect.runPromise(
      Effect.gen(function* () {
        const { evaluateAndDispatch } = yield* AlertEvaluatorService;
        const unbudgeted = repository();
        yield* unbudgeted.upsertSubscription(english);
        yield* unbudgeted.getActiveSubscriptions();
        yield* evaluateAndDispatch(snapshotOf([closure], START), START, { locale: "en-CA" });
        yield* unbudgeted.upsertSubscription(french);
        // Three reads and a push for each language, with nothing spare for a third write.
        const shared = repository(15);
        const later: Effect.Effect<void>[] = [];
        const now = START + MINUTE;
        const notices = [{ ...closure, routeIds: ["1"] }, flood];
        for (const locale of ["en-CA", "fr-CA"] as const) {
          yield* evaluateAndDispatch(snapshotOf(notices, now), now, {
            locale,
            repository: shared,
            deferAbsenceObservation: (work) => void later.push(work),
          });
        }
        yield* Effect.all(later, { discard: true });
      }).pipe(Effect.provide(evaluator)),
    );

    expect(sent).toEqual(["rider closure", "rider closure", "french flood"]);
  });
});

describe("an earlier target left alone in the ledger", () => {
  it("holds no query during an agency read", async () => {
    const binding = await createMemoryD1();
    const budgeted = makeD1SubscriptionRepositoryService(binding, {
      fallbackTimezone: "UTC",
      queryBudget: createInvocationBudget(500),
    });
    const reserveDeliveryWrite = vi.fn(budgeted.reserveDeliveryWrite!);
    const evaluator = createLiveAlertEvaluatorService().pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(SubscriptionRepository, { ...budgeted, reserveDeliveryWrite }),
          createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
        ),
      ),
    );
    const follower = { ...rider, favouriteLines: lineRider.favouriteLines };
    const onLine = { ...closure, routeIds: ["1"] };

    await Effect.runPromise(
      Effect.gen(function* () {
        const { evaluateAndDispatch } = yield* AlertEvaluatorService;
        yield* budgeted.upsertSubscription(follower);
        yield* evaluateAndDispatch(snapshotOf([closure], START), START);
        yield* evaluateAndDispatch(snapshotOf([onLine], START + MINUTE), START + MINUTE);
        // The line's row closes unheard outside the window; only the route's debt is left.
        yield* budgeted.upsertSubscription({ ...follower, commuteSchedules: [] });
        yield* evaluateAndDispatch(snapshotOf([], START + 2 * MINUTE), START + 2 * MINUTE);
        reserveDeliveryWrite.mockClear();
        yield* evaluateAndDispatch(snapshotOf([], START + 3 * MINUTE), START + 3 * MINUTE);
      }).pipe(Effect.provide(evaluator)),
    );

    expect(reserveDeliveryWrite).not.toHaveBeenCalled();
  });
});
