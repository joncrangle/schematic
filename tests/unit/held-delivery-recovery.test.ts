import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";
import {
  MERGED_ALERT_ID_LIMIT,
  type AlertDeliveryRecord,
  type PushSubscriptionRecord,
} from "~/domain/notifications/types";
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
  type StationNetwork,
} from "~/services/notifications/AlertEvaluatorService";
import { createMemoryD1 } from "../helpers/memoryD1";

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
  it("sends one all-clear for a line only after its last notice leaves", async () => {
    const subscription = lineRider;
    const routeIds = ["1"];

    const first = { ...closure, routeIds };
    const second = { ...detour, routeIds };

    const { pushes, statuses } = await replay(
      [{ notices: [first, second] }, { notices: [second] }, { notices: [] }, { notices: [] }],
      { subscription },
    );

    expect(pushes).toEqual([both, [], ["clear R1"], []]);
    expect(statuses).toEqual({ closure: "cleared_sent", detour: "cleared_silent" });
  });

  it("pushes a returning notice that ended while another push was rejected (memory)", async () => {
    const store: Store = "memory";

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
  });
});

describe.each<Store>(["memory", "SQL"])("a route whose other notice goes away (%s)", (store) => {
  const subscription: PushSubscriptionRecord = {
    ...rider,
    favouriteSurfaceRoutes: ["15", "20"].map((routeId) => ({ agencyId: "sample", routeId })),
  };
  const moved = { ...detour, routeIds: ["20"] };
  const storm = { ...detour, routeIds: undefined };

  it.each<{ way: string; other: Notice; reads: readonly Read[]; then: string[][] }>([
    {
      way: "one that eases, then moves",
      other: detour,
      reads: [{ notices: [downgraded(detour)] }, { notices: [downgraded(moved)] }, { notices: [] }],
      then: [[], [], ["clear 15"]],
    },
    {
      way: "one that ends while the commute window is shut",
      other: detour,
      reads: [{ notices: [], asleep: true }, { notices: [] }],
      then: [[], ["clear 15"]],
    },
    {
      way: "one whose move could not be pushed",
      other: detour,
      reads: [{ notices: [moved], rejected: true }, { notices: [moved] }, { notices: [] }],
      then: [[], ["alert detour", "clear 15"], ["clear 20"]],
    },
    {
      way: "a network suspension that ends beside another route's notice",
      other: storm,
      reads: [{ notices: [notice("later", { routeIds: ["20"] })] }, { notices: [] }],
      then: [
        ["alert later", "clear 15"],
        ["clear service", "clear 20"],
      ],
    },
  ])("still gets the all-clear of a notice that ended beside $way", async (row) => {
    const { pushes, outstanding } = await replay(
      [
        { notices: [closure] },
        { notices: [closure, row.other] },
        { notices: [row.other] },
        ...row.reads,
      ],
      { subscription, store },
    );

    expect(pushes).toEqual([["alert closure"], ["alert detour"], [], ...row.then]);
    expect(outstanding).toBe(0);
  });
});

describe.each<Store>(["memory", "SQL"])("two owed pushes folded into one notice (%s)", (store) => {
  const folded = [closure, detour].map((source) => ({ ...source, title: "No service: bridge" }));

  it.each([
    { then: "is severe", notices: folded },
    { then: "has eased", notices: folded.map((entry) => ({ ...entry, effect: "DETOUR" })) },
  ])("arrive once when that notice $then", async ({ notices }) => {
    const { pushes, outstanding } = await replay(
      [{ notices: [closure, detour], rejected: true }, { notices }, { notices }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([[], ["alert closure"], [], ["clear 15"]]);
    expect(outstanding).toBe(0);
  });

  it("still arrive for their own route when that notice is pushed for another one", async () => {
    const onBoth = folded.map((entry) => ({ ...entry, routeIds: ["20", "15"] }));
    const follower = {
      ...rider,
      favouriteSurfaceRoutes: ["20", "15"].map((routeId) => ({ agencyId: "sample", routeId })),
    };

    const { pushes } = await replay(
      [{ notices: [closure, detour], rejected: true }, { notices: onBoth }, { notices: [] }],
      { subscription: follower, store },
    );

    expect(pushes).toEqual([[], ["alert closure", "alert detour"], ["clear 20", "clear 15"]]);
  });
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
});

describe.each<Store>(["memory", "SQL"])("a push a rider could not receive yet (%s)", (store) => {
  const eased = downgraded(closure);
  /** A first rejection holds the recipient back for two minutes. */
  const soon = 1;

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
});

describe.each<Store>(["memory", "SQL"])("repeated rejections (%s)", (store) => {
  const eased = downgraded(closure);

  const everyMinute = (notices: readonly Notice[]) =>
    Array.from({ length: 31 }, (): Read => ({ notices, rejected: true, minutes: 1 }));

  it.each([
    // A first all-clear backs off from its first failure.
    { send: "a first all-clear", before: [closure], failing: [], expected: [0, 2, 6, 14, 30] },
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

describe("held notices", () => {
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

  it("sends a held all-clear at the next open window", async () => {
    const { pushes } = await replay([
      { notices: [closure] },
      { notices: [downgraded(closure)] },
      { notices: [], closed: true },
      { notices: [] },
    ]);

    expect(pushes).toEqual([["alert closure"], [], [], ["clear 15"]]);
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

describe.each<Store>(["memory", "SQL"])("an older evaluation saving late (%s)", (store) => {
  const copy = (id: string) => notice(id, { title: "Alpha" });
  const [alpha, bravo] = [copy("closure"), copy("detour")];
  const eased = (source: Notice) => ({ ...downgraded(source), title: "Delays: Alpha" });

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

  it("keeps it through complete reads in another language", async () => {
    const middle = [
      { notices: [alpha], locale: "fr-CA" as const },
      { notices: [alpha], locale: "fr-CA" as const },
    ];

    const { pushes } = await replay(
      [{ notices: [alpha, bravo] }, ...middle, { notices: [eased] }, { notices: [] }],
      { store },
    );

    expect(pushes).toEqual([["alert closure"], [], [], [], ["clear 15"]]);
  });
});

describe.each<Store>(["memory", "SQL"])("narrow guards (%s)", (store) => {
  const day = 24 * 60;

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

  it("says delays may remain (fr-CA)", async () => {
    const body =
      "Itinéraire 15 : la perturbation majeure est terminée, mais des retards sont encore possibles.";

    expect(await allClear(closure, [delays("slow")], rider, "fr-CA")).toMatchObject({
      title: "⚠️ Mise à jour du service : Itinéraire 15",
      body,
    });
  });

  it.each([
    {
      reached: "a route by a trips-only notice naming none",
      ended: {},
      remaining: { ...networkWide, tripScoped: true as const, tripIds: ["t1"] },
      subscription: rider,
    },
    {
      reached: "a station rider's line by delays at the station on another line",
      ended: { routeIds: ["1"], affectedStations: ["Campus"] },
      remaining: { routeIds: ["2"], affectedStations: ["Campus"] },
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

  it("reports normal service beside delays at a station, for a route", async () => {
    const ended = closure;
    const other = delays("slow", atStation);
    const subscription = { ...stationRider, favouriteSurfaceRoutes: rider.favouriteSurfaceRoutes };

    const text = await allClear(ended, [other], subscription);

    expect(text.body).toBe(`Normal service has resumed on ${"Route 15"}.`);
  });
});

describe.each<Store>(["memory", "SQL"])(
  "a previous-language delivery under a network suspension (%s)",
  (store) => {
    const flood = notice("flood", networkWide);
    const french = "fr-CA" as const;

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

  it("takes no other row's all-clear while its eased notice names only a station elsewhere", async () => {
    const left = downgraded({ ...first, routeIds: [], affectedStations: ["stop-park"] });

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
  const run = (reads: readonly Read[], rider = subscription) =>
    replay(reads, { subscription: rider, store });

  it.each([
    { reach: "the eased notice names it", notices: [downgraded(onBoth)] },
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

  const routeDebt = "\u001fdebt:route:15\u001fclosure";
  /** The notice's wording again, which folds into it as a copy. */
  const bulletin = { title: "Bulletin", effect: "OTHER_EFFECT" };

  const second = notice("detour", { routeIds: ["15"] });
  const twin = notice("twin", { title: second.title });
  /** Both notices on the route, then the same two, in the same wording, on the line only. */
  const resent = (notices: readonly Notice[]): readonly Read[] => [
    { notices },
    { notices: notices.map((entry) => ({ ...entry, routeIds: ["1"] })) },
  ];

  it.each([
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
  ])("leaves the notification of $kept in place", async ({ reads }) => {
    const { pushes, tags } = await run(reads);

    const sent = pushes.flat();
    const earlier = sent.indexOf("clear 15");
    expect(earlier).toBeGreaterThan(-1);
    // The first alert is the only earlier push whose notification may be replaced.
    expect(tags.slice(1).filter((tag) => tag === tags[earlier])).toHaveLength(1);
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

  it("starts no deferred all-clear after the run's deadline, and sends it later", async () => {
    const { pushes } = await run([
      { notices: [closure] },
      { notices: [onLine] },
      { notices: [onLine], deferring: true, overrun: true },
      { notices: [onLine] },
    ]);

    expect(pushes.slice(2)).toEqual([["caller"], ["clear 15"]]);
  });

  it.each([{ reach: "names only routes the rider ignores", routeIds: ["20"], cleared: true }])(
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

  it("says the earlier target resumed once when a sibling ends as the notice moves", async () => {
    const { pushes, outstanding } = await run([
      { notices: [closure, detour] },
      { notices: [onLine] },
      { notices: [onLine] },
    ]);

    expect(pushes).toEqual([both, ["alert closure", "clear 15"], []]);
    expect(outstanding).toBe(1);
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
});

describe.each<Store>(["memory", "SQL"])("rows left in another language (%s)", (store) => {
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

describe.each<Store>(["memory", "SQL"])("a rejected extra push (%s)", (store) => {
  const eased = downgraded(closure);

  it.each([
    {
      extra: "repeat",
      reads: [{ notices: [closure] }, { notices: [eased] }, { notices: [closure], rejected: true }],
      next: ["alert detour", "alert closure"],
    },
  ])("after a $extra does not delay the next incident", async ({ reads, next }) => {
    const { pushes } = await replay([...reads, { notices: [eased, detour], minutes: 1 }], {
      store,
    });

    expect(pushes.at(-1)).toEqual(next);
  });
});
