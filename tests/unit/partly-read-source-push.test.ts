import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-03-03T12:00:00Z");
const feed: AlertSource = { type: "gtfs-rt", url: "https://transit.example.test/alerts" };
const board: AlertSource = {
  type: "json",
  parser: "attribute-advisories",
  url: "https://transit.example.test/board",
};
const messages: AlertSource = {
  type: "json",
  parser: "infopoint-public-messages",
  url: "https://transit.example.test/messages",
};

/** One route 41 notice from the GTFS-RT feed. */
const closure = encodeAlertEntity({
  id: "closure",
  effect: 1,
  selectors: [{ routeId: "41" }],
  headline: "No service on Quarry Road",
});
/** A board document that reads partly when it counts more notices than it holds. */
const advisories = (titles: readonly string[], unread = 0) => ({
  data: titles.map((title) => ({
    id: title,
    attributes: { title, description: title, startDate: "01-03-2026", endDate: "30-03-2026" },
  })),
  meta: { pagination: { total: titles.length + unread } },
});
const listed = (title: string, route = 41) => ({
  MessageId: title,
  Header: title,
  Routes: [route],
});

interface Read {
  readonly entities?: readonly Uint8Array[];
  readonly board?: ReturnType<typeof advisories>;
  readonly messages?: readonly ReturnType<typeof listed>[];
  /** Minutes after the first read. */
  readonly minute?: number;
  readonly relayedStale?: boolean;
}

/** What one rider on route 41 receives as each successive read is evaluated. */
function deliver(sources: readonly AlertSource[], reads: readonly Read[]) {
  let pushed: (string | undefined)[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async (_subscription, payload) => {
      pushed.push(payload.data?.alertId);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    dependencies,
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
  );

  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription({
        id: "rider",
        endpoint: "https://push.example.test/rider",
        p256dh: "key",
        auth: "auth",
        favouriteLines: [],
        favouriteStations: [],
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "41" }],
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
        timezone: "UTC",
        createdAt: NOW,
        updatedAt: NOW,
      });
      const ticks: {
        pushed: (string | undefined)[];
        cleared: number;
        freshness: string;
        partialRead: boolean;
        listed: string[];
      }[] = [];
      for (const read of reads) {
        const at = NOW + (read.minute ?? 0) * 60_000;
        const snapshot = yield* fetchAgencyAlerts({
          agencyId: "sample",
          sources,
          manifest: makeTestProvider({ alertInterpretation: { minimumSeverity: "severe" } })
            .manifest,
          fetch: async (input) => {
            if (String(input) === feed.url)
              return new Response(
                new Uint8Array(encodeFeed(at / 1000, [...(read.entities ?? [])])),
              );
            const body = String(input) === board.url ? read.board : read.messages;
            return new Response(JSON.stringify(body), {
              headers: read.relayedStale ? { Warning: '110 - "Response is Stale"' } : {},
            });
          },
          now: () => at,
          timeZone: "UTC",
          getSourceAgencyScope: () =>
            Effect.succeed({
              agencyIds: new Set<string>(),
              routeIds: new Set(["9", "41"]),
              stopIds: new Set<string>(),
              routesByShortName: new Map<string, readonly string[]>(),
              stopsByCode: new Map<string, readonly string[]>(),
            }),
        });
        const summary = yield* evaluator.evaluateAndDispatch(snapshot, at);
        ticks.push({
          pushed: pushed.slice(0, pushed.length - summary.clearedPushesSent),
          cleared: summary.clearedPushesSent,
          freshness: snapshot.freshness,
          partialRead: snapshot.partialRead === true,
          listed: snapshot.alerts.map(({ title }) => title).sort(),
        });
        pushed = [];
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

describe("a partly read source", () => {
  const partly = advisories(["Lift works"], 1);
  const whole = advisories(["Lift works"]);

  it.each([
    ["alone", [board], { board: partly }, ["Lift works"]],
    [
      "beside a source read in full",
      [feed, board],
      { entities: [closure], board: partly },
      ["Lift works", "closure"],
    ],
    [
      "beside only an empty message list",
      [board, messages],
      { board: partly, messages: [] },
      ["Lift works"],
    ],
  ])("pushes what it read once across recurring reads when %s", async (_, sources, read, ids) => {
    const complete = { ...read, board: whole };
    const ticks = await deliver(sources, [read, read, complete, read]);

    expect(ticks[0]).toMatchObject({ freshness: "stale", partialRead: true });
    expect(ticks.map(({ pushed, cleared }) => [[...pushed].sort(), cleared])).toEqual([
      [ids, 0],
      [[], 0],
      [[], 0],
      [[], 0],
    ]);
  });

  it("sends no all-clear from either source until every source reads in full", async () => {
    const ticks = await deliver(
      [feed, board],
      [
        { entities: [closure], board: whole },
        { board: advisories([], 1) },
        { board: advisories([]) },
      ],
    );

    expect(ticks.map(({ cleared }) => cleared)).toEqual([0, 0, 2]);
  });

  it.each([
    ["alone", [board], [], ["Lift works"]],
    ["beside a source read in full", [feed, board], [closure], ["Lift works", "closure"]],
  ])(
    "silently retires a notice gone for an hour of partial reads %s, so it pushes again",
    async (_, sources, entities, ids) => {
      const listed = { entities, board: advisories(["Lift works"], 1) };
      const gone = { board: advisories([], 1) };
      const ticks = await deliver(sources, [
        listed,
        { ...gone, minute: 1 },
        { ...gone, minute: 62 },
        { ...listed, minute: 63 },
      ]);

      expect(ticks.map(({ pushed, cleared }) => [[...pushed].sort(), cleared])).toEqual([
        [ids, 0],
        [[], 0],
        [[], 0],
        [ids, 0],
      ]);
    },
  );

  it("stays display-only when it declares partial coverage", async () => {
    const [tick] = await deliver(
      [feed, { ...board, coverage: "partial" }],
      [{ entities: [closure], board: partly }],
    );

    expect(tick).toMatchObject({
      pushed: ["closure"],
      listed: ["Lift works", "No service on Quarry Road"],
    });
  });

  it("holds every push when it serves a relayed last good copy", async () => {
    const ticks = await deliver(
      [feed, board],
      [{ entities: [closure], board: whole, relayedStale: true }],
    );

    expect(ticks).toMatchObject([
      { pushed: [], cleared: 0, freshness: "stale", partialRead: false },
    ]);
  });
});

describe("an empty message list beside another source", () => {
  it("lets the other source push, and clears nothing however long it stays empty", async () => {
    const ticks = await deliver(
      [feed, messages],
      [
        { messages: [listed("Stop moved")] },
        { entities: [closure], messages: [], minute: 1 },
        { messages: [], minute: 90 },
        { messages: [listed("Elsewhere", 9)], minute: 91 },
      ],
    );

    expect(ticks.map(({ pushed, cleared, freshness }) => [pushed, cleared, freshness])).toEqual([
      [["Stop moved"], 0, "live"],
      [["closure"], 0, "stale"],
      [[], 0, "stale"],
      [[], 1, "live"],
    ]);
  });
});
