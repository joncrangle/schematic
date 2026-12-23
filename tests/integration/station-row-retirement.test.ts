import { makeRider, makeSuspension, openScheduler, ALL_DAY } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert, SchematicStationId } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Behind the real clock, so subscription retention never prunes the fixture.
const BASE = Date.now() - 30 * DAY;
const schematic = makeStationSchematic(["Elm Street"], "1");

/** Closes the Elm Street card for riders who follow only the station, not the line. */
const lift = makeSuspension("lift", {
  title: "Elm Street elevator closed",
  copyStationScopes: [
    {
      station: { stationId: "elm-street" as SchematicStationId, stationName: "Elm Street" },
      routeIds: ["1"],
      equipmentTitle: true,
    },
  ],
});

const follower = makeRider("rider", {
  favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
  createdAt: BASE,
  updatedAt: BASE,
});

interface Read {
  /** Minutes after the first read. */
  readonly at: number;
  readonly alerts: readonly AgencyAlert[];
  /** One source covers only part of the agency, so no read is ever complete. */
  readonly partial?: boolean;
  /** How the push service answers station sends, until it answers them all again. */
  readonly stationSend?: "503" | "429" | "503 with Retry-After" | "gone";
  /** The feed takes so long that the run is past the time it may start station work. */
  readonly slow?: boolean;
  /** The rider's saved preferences from this read on. */
  readonly saves?: Partial<PushSubscriptionRecord>;
}

/** Runs one scheduled Workers tick per read and returns the pushes each one sent. */
async function runWith(store: "memory" | "SQL", reads: readonly Read[]) {
  let index = 0;
  let elapsed = 0;
  let sent: string[] = [];
  const now = () => BASE + (reads[index]?.at ?? 0) * MINUTE + elapsed;
  const { repository } = await openScheduler({
    agencies: ["alpha"],
    network: schematic,
    read: () => {
      if (reads[index]!.slow) elapsed = 50_000;
      return {
        ...(reads[index]!.partial
          ? { freshness: "stale", partialRead: true, partialCoverage: true }
          : {}),
        alerts: reads[index]!.alerts,
      };
    },
    send: (_subscription, payload) => {
      const answer = payload.tag!.endsWith("-title") ? reads[index]!.stationSend : undefined;
      if (answer === "gone") return { success: false, statusCode: 410, expired: true };
      if (answer !== undefined)
        return {
          success: false,
          statusCode: answer === "429" ? 429 : 503,
          expired: false,
          ...(answer.endsWith("Retry-After") ? { retryAfterAt: now() + 10 * MINUTE } : {}),
        };
      const isAlert = payload.data!.url!.startsWith("/?alert=");
      sent.push(isAlert ? `alert ${payload.data!.alertId}` : "clear");
    },
    ...(store === "memory"
      ? {
          repository: await Effect.runPromise(
            SubscriptionRepository.pipe(
              Effect.provide(createMemorySubscriptionRepository({ now: () => Date.now() })),
            ),
          ),
        }
      : {}),
  });
  vi.spyOn(Date, "now").mockImplementation(now);
  let preferences = follower;
  await Effect.runPromise(repository.upsertSubscription(preferences));
  const sends: string[][] = [];
  for (; index < reads.length; index += 1) {
    elapsed = 0;
    if (reads[index]!.saves !== undefined) {
      preferences = { ...preferences, ...reads[index]!.saves };
      await Effect.runPromise(repository.upsertSubscription(preferences));
    }
    await runEvaluationCycle({
      presenceTypes: FAST_ALERT_SOURCE_TYPES,
      onAggregate: "swallow+debug",
    });
    sends.push(sent.splice(0));
  }
  const rows = await Effect.runPromise(
    repository.getDeliveriesForSubscriptions("alpha", [follower.id]),
  );
  const subscribers = (await Effect.runPromise(repository.getActiveSubscriptions())).length;
  return { sends, outstanding: rows.length, subscribers };
}

describe.each(["memory", "SQL"] as const)("a station row nothing else reads (%s)", (store) => {
  const run = (reads: readonly Read[]) => runWith(store, reads);

  it("closes once its rider leaves every station there, so following again pushes", async () => {
    const { sends } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [lift], saves: { favouriteStations: [] } },
      { at: 2, alerts: [] },
      { at: 24 * 60, alerts: [], saves: { favouriteStations: follower.favouriteStations } },
      { at: 24 * 60 + 1, alerts: [lift] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], [], ["alert lift"]]);
  });

  it("stays for a rider whose window is merely closed, and clears when it opens", async () => {
    const hour = (new Date(BASE).getUTCHours() + 12) % 23;
    const clock = (value: number) => `${String(value).padStart(2, "0")}:00`;
    const later = { ...ALL_DAY, start: clock(hour), end: clock(hour + 1) };
    // The same time on a later day, moved into the window.
    const open = 9 * 24 * 60 + ((hour - new Date(BASE).getUTCHours() + 24) % 24) * 60 + 5;

    const { sends } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], saves: { commuteSchedules: [later] } },
      { at: 9 * 24 * 60, alerts: [] },
      { at: open - new Date(BASE).getUTCMinutes(), alerts: [] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], ["clear"]]);
  });

  it.each([
    { schedules: "dayless", commuteSchedules: [{ ...ALL_DAY, days: [] }] },
    { schedules: "no", commuteSchedules: [] },
    { schedules: "only disabled", commuteSchedules: [{ ...ALL_DAY, enabled: false }] },
  ])(
    "closes after eight days for a rider with $schedules schedules",
    async ({ commuteSchedules }) => {
      const never = { at: 1, alerts: [], saves: { commuteSchedules } };

      const early = await run([{ at: 0, alerts: [lift] }, never, { at: 7 * 24 * 60, alerts: [] }]);

      expect(early.outstanding).toBe(1);

      const { sends } = await run([
        { at: 0, alerts: [lift] },
        never,
        { at: 9 * 24 * 60, alerts: [] },
        { at: 9 * 24 * 60 + 1, alerts: [lift], saves: { commuteSchedules: [ALL_DAY] } },
      ]);

      expect(sends).toEqual([["alert lift"], [], [], ["alert lift"]]);
    },
  );

  const quiet = (...minutes: number[]) =>
    minutes.map((at): Read => ({ at, alerts: [], partial: true }));

  it("retires a row left in the rider's earlier language", async () => {
    const { sends } = await run([
      { at: 0, alerts: [lift], partial: true },
      { at: 1, alerts: [], partial: true, saves: { locale: "fr-CA" } },
      ...quiet(30, 70, 140),
      { at: 24 * 60, alerts: [], partial: true, saves: { locale: "en-CA" } },
      { at: 24 * 60 + 1, alerts: [lift], partial: true },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], [], [], [], ["alert lift"]]);
  });

  it("stays while partial reads keep listing its notice", async () => {
    const listed = [1, 70, 140].map((at): Read => ({ at, alerts: [lift], partial: true }));

    const { sends, outstanding } = await run([{ at: 0, alerts: [lift], partial: true }, ...listed]);

    expect(sends).toEqual([["alert lift"], [], [], []]);
    expect(outstanding).toBe(1);
  });

  it.each([
    { run: "past its cutoff", slow: true, left: 1 },
    { run: "inside it", slow: false, left: 0 },
  ])("leaves $left unfollowed rows after a run $run", async ({ slow, left }) => {
    // A line favourite elsewhere keeps the agency polled.
    const saves = {
      favouriteStations: [],
      favouriteLines: [{ agencyId: "alpha", lineId: "9" }],
    };

    const { outstanding } = await run([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], saves, slow },
    ]);

    expect(outstanding).toBe(left);
  });
});

describe.each(["memory", "SQL"] as const)("a rejected station send (%s)", (store) => {
  const closure: AgencyAlert = {
    ...lift,
    id: "closure",
    title: "Line 9 suspended",
    affectedLineIds: ["9"],
    copyStationScopes: undefined,
  };

  const replay = (reads: readonly Read[]) =>
    runWith(store, [
      {
        ...reads[0]!,
        saves: { favouriteLines: [{ agencyId: "alpha", lineId: "9" }], ...reads[0]!.saves },
      },
      ...reads.slice(1),
    ]);

  it("treats a rejected station all-clear the same way", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift] },
      { at: 1, alerts: [], stationSend: "503" },
      { at: 3, alerts: [], stationSend: "503" },
      { at: 4, alerts: [closure] },
    ]);

    expect(sends).toEqual([["alert lift"], [], [], ["alert closure"]]);
  });

  it("removes the subscription when the endpoint is gone", async () => {
    const { sends, subscribers } = await replay([
      { at: 0, alerts: [lift], stationSend: "gone" },
      { at: 5, alerts: [lift, closure] },
    ]);

    expect(sends).toEqual([[], []]);
    expect(subscribers).toBe(0);
  });

  it("holds that rider's station sends for two minutes, then tries again", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift], stationSend: "503" },
      { at: 1, alerts: [lift] },
      { at: 3, alerts: [lift] },
    ]);

    expect(sends).toEqual([[], [], ["alert lift"]]);
  });

  it("delays the rider's other pushes when the push service sends a Retry-After", async () => {
    const { sends } = await replay([
      { at: 0, alerts: [lift], stationSend: "503 with Retry-After" },
      { at: 1, alerts: [lift, closure] },
      { at: 11, alerts: [lift, closure] },
    ]);

    expect(sends).toEqual([[], [], ["alert closure", "alert lift"]]);
  });
});
