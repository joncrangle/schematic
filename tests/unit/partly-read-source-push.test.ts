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
  /** Route codes by bulletin name, for a BusTime text board. An empty list is system-wide. */
  readonly bulletins?: Readonly<Record<string, readonly string[]>>;
}

/** The boards and bulletin pages a BusTime tracker would serve for these bulletins. */
function trackerPage(url: URL, bulletins: NonNullable<Read["bulletins"]>) {
  const name = url.searchParams.get("serviceBulletinName");
  if (name) {
    const affected = bulletins[name]!.map((code) => `${code} [Road]`).join(", ") || "System-Wide";
    return `<p><strong>Subject: </strong>${name}</p><table><tr><td><strong>Affected Service:</strong></td><td>${affected}</td></tr></table><hr/>`;
  }
  const links = Object.entries(bulletins)
    .filter(([, codes]) => !codes.length || codes.includes(url.searchParams.get("route")!))
    .map(([title]) => `<a href="servicebulletindetail.jsp?serviceBulletinName=${title}">x</a>`);
  return `<li>Selected Stop #: ${url.searchParams.get("id")}</li>${links.join("")}`;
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
          manifest: makeTestProvider({
            alertInterpretation: {
              minimumSeverity: "severe",
              rules: sources.some(({ type }) => type === "web")
                ? [
                    {
                      priority: 10,
                      match: { textPatterns: ["\\bno service\\b"] },
                      result: { kind: "suspension", severity: "severe" },
                    },
                  ]
                : [],
            },
          }).manifest,
          fetch: async (input) => {
            if (String(input) === feed.url)
              return new Response(
                new Uint8Array(encodeFeed(at / 1000, [...(read.entities ?? [])])),
              );
            if (read.bulletins)
              return new Response(trackerPage(new URL(String(input)), read.bulletins));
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

describe("a partial GTFS-RT feed that selects its routes", () => {
  const notice = (id: string, selectors: readonly { agencyId?: string; routeId?: string }[]) =>
    encodeAlertEntity({ id, effect: 1, selectors, headline: `No service: ${id}` });

  it("pushes a notice to the listed routes it selects, and an agency-wide one to all", async () => {
    const selective: AlertSource = {
      ...feed,
      coverage: "partial",
      publisherRouteIds: ["9", "41"],
    };
    const ticks = await deliver(
      [selective],
      [
        { entities: [notice("other", [{ routeId: "9" }])] },
        { entities: [notice("unlisted", [{ routeId: "12" }])] },
        { entities: [notice("own", [{ routeId: "41" }])] },
        { entities: [notice("wide", [{ agencyId: "1" }])] },
      ],
    );

    expect(ticks.map(({ pushed }) => pushed)).toEqual([[], [], ["own"], ["wide"]]);
  });
});

describe("a partial BusTime bulletin source", () => {
  const tracker: AlertSource = {
    type: "web",
    parser: "bustime-text-bulletins",
    url: "https://transit.example.test/eta.jsp",
    coverage: "partial",
    routeStops: { "9": "1", "41": "2" },
  };

  it("pushes each bulletin to the routes it names, and a system-wide one to all", async () => {
    const ticks = await deliver(
      [tracker],
      [
        { bulletins: { "No service on route 9": ["9"] } },
        { bulletins: { "No service on Quarry Road": ["41"] }, minute: 15 },
        { bulletins: { "No service today": [] }, minute: 30 },
        { bulletins: { "DETOUR Quarry Road": ["41"] }, minute: 45 },
      ],
    );

    expect(ticks.map(({ pushed }) => pushed)).toEqual([
      [],
      ["No service on Quarry Road"],
      ["No service today"],
      ["DETOUR Quarry Road"],
    ]);
  });
});

describe("a partly read source", () => {
  const partly = advisories(["Lift works"], 1);
  const whole = advisories(["Lift works"]);

  it.each([
    ["alone", [board], { board: partly }, ["Lift works"]],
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
});
