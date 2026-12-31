import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agencyDate } from "~/domain/alerts/manifestClosures";
import type {
  AgencyAlert,
  AgencyManifest,
  AgencySnapshot,
  AlertSource,
  GenericAlert,
} from "~/agencies/types";
import { MERGED_ALERT_ID_LIMIT } from "~/domain/notifications/types";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import {
  closedDayClock,
  endedClosureIdentities,
  recordedClosureSnapshot,
} from "~/services/notifications/recordedClosures";
import type { UiLocale } from "~/domain/locale";
import type { RouteRunsOn } from "~/domain/surface/scheduledStopTimes";
import { makeTestManifest } from "../helpers/agency-fixtures";

const at = (iso: string) => Date.parse(iso);
const url = "https://example.com/news";
const closure = (date: string) => ({ date, text: "No buses run on this day.", url });
const manifest = {
  ...makeTestManifest(),
  id: "fictional",
  name: "Fictional County Transit",
  timezone: "America/New_York",
  alertInterpretation: {
    datedSentencesTimezone: "America/New_York",
    statedClosures: [closure("2026-12-24"), closure("2026-12-25"), closure("2027-01-01")],
  },
};
/** The same agency when its page is read, so nothing is recorded. */
const unrecorded = {
  ...manifest,
  alertInterpretation: { datedSentencesTimezone: "America/New_York" },
};
const page: AlertSource = {
  type: "web",
  url,
  parser: "notice-blocks",
  noticeBlocks: { block: ".notice" },
  coverage: "partial",
  partialOnFailure: true,
  retireWhileFailed: true,
};
const boardUrl = "https://example.com/board";
const board = { ...page, url: boardUrl };
const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example/rider",
  p256dh: "key",
  auth: "auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [{ agencyId: "fictional", lineId: "1" }],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [
    {
      id: "window",
      label: "Window",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  createdAt: at("2026-12-20T05:00:00Z"),
  updatedAt: at("2026-12-20T05:00:00Z"),
};
const stationNetwork = {
  stations: [{ id: "hub", name: "Hub", x: 10, y: 10, lines: ["1", "2"] }],
  stationIndex: [],
};
const NOTICE =
  '<div class="notice"><h2>Holiday closures</h2><p>There will be no services on December 24th, 25th and January 1st.</p></div>';

// A send is claimed at the wall clock, which must match the read's for a backoff to pass.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const OTHER_NEWS =
  '<div class="notice"><h2>New fares</h2><p>New fares are posted on our website.</p></div>';

interface Read {
  readonly now: string;
  /** The page's HTML, which otherwise refuses the server. */
  readonly html?: string;
  /** The second page's HTML. */
  readonly board?: string;
  /** The notices of a JSON feed, in place of a page. */
  readonly feed?: object;
  readonly isRejected?: boolean;
  readonly extra?: AgencyAlert;
  /** The published timetable can't be loaded. */
  readonly isTimetableDown?: boolean;
  /** The language the rider uses from now on. */
  readonly locale?: UiLocale;
  /** Shows closures in this language instead, as a release that knew no other did. */
  readonly shownIn?: UiLocale;
}

/** The [push, all-clear] counts of each read, and every payload sent. */
async function replay(
  reads: readonly Read[],
  {
    start = "00:00",
    source = page,
    manifest: agency = manifest,
    hasBoard = false,
    hasOldRow = false,
    follows = {},
    timetable,
    hasLanguageFeeds,
  }: {
    start?: string;
    /** Null for an agency with no alert source. */
    source?: AlertSource | null;
    manifest?: AgencyManifest;
    /** Adds a second page, which is read in full. */
    hasBoard?: boolean;
    /** The rider got the first read's closure before closed days pushed by date. */
    hasOldRow?: boolean;
    follows?: Partial<PushSubscriptionRecord>;
    /** The weekdays each route runs, 0 for Sunday. */
    timetable?: Readonly<Record<string, readonly number[]>>;
    /** The agency publishes a feed for each language. */
    hasLanguageFeeds?: boolean;
  } = {},
) {
  const sources: AlertSource[] = [
    ...(source ? [source] : []),
    ...(hasBoard ? [{ ...board, coverage: undefined } as AlertSource] : []),
  ];
  let clock = 0;
  let isRejected = false;
  const payloads: PushPayload[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => clock }),
    createMockVapidClient(async (_sub, payload) => {
      if (isRejected) return { success: false, statusCode: 503, expired: false };
      payloads.push(payload);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const sent: [number, number][] = [];
  const snapshots: AgencySnapshot[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const subscription = {
        ...rider,
        ...follows,
        commuteSchedules: rider.commuteSchedules.map((window) => ({ ...window, start })),
      };
      yield* (yield* SubscriptionRepository).upsertSubscription(subscription);
      let locale: UiLocale | undefined;
      const evaluator = yield* AlertEvaluatorService;
      for (const read of reads) {
        clock = at(read.now);
        vi.setSystemTime(clock);
        isRejected = read.isRejected === true;
        if (read.locale) {
          locale = read.locale;
          yield* (yield* SubscriptionRepository).upsertSubscription({ ...subscription, locale });
        }
        const fetched = yield* fetchAgencyAlerts({
          agencyId: "fictional",
          sources,
          fetch: (async (input: RequestInfo | URL) => {
            if (read.feed) return Response.json(read.feed);
            const html = String(input).startsWith(boardUrl) ? read.board : read.html;
            return html
              ? new Response(`<html><body>${html}</body></html>`, {
                  headers: { "Content-Type": "text/html" },
                })
              : new Response("denied", { status: 403 });
          }) as unknown as typeof fetch,
          now: () => clock,
          timeZone: agency.timezone,
          manifest: agency,
          locale: read.shownIn ?? locale,
          hostingTarget: "cloudflare",
        }).pipe(Effect.catch(() => Effect.succeed(undefined)));
        const snapshot = recordedClosureSnapshot(agency, fetched, clock, sources)!;
        snapshots.push(snapshot);
        if (hasOldRow && sent.length === 0) {
          const closure = snapshot.alerts.find(
            (alert) => alert.severity === "severe" && alert.lifecycle === "active",
          )!;
          yield* (yield* SubscriptionRepository).recordDelivery({
            id: "old",
            agencyId: "fictional",
            alertId: closure.id,
            incidentKey: "v1-old",
            subscriptionId: rider.id,
            locale: rider.locale,
            status: "active_sent",
            deliveredAt: clock - 60_000,
          });
        }
        const summary = yield* evaluator.evaluateAndDispatch(
          read.extra ? { ...snapshot, alerts: [...snapshot.alerts, read.extra] } : snapshot,
          clock,
          {
            locale,
            hasLanguageFeeds,
            closedDayToday: closedDayClock(agency, clock, sources),
            endedClosures: endedClosureIdentities(agency, clock),
            localDate: agencyDate(clock, agency.timezone),
            stationNetwork,
            routeDays:
              timetable &&
              (() =>
                read.isTimetableDown
                  ? Effect.fail(new Error("unread"))
                  : Effect.succeed(
                      new Map(
                        Object.entries(timetable).map(([route, days]): [string, RouteRunsOn] => [
                          route,
                          (date) => days.includes(new Date(date).getUTCDay()),
                        ]),
                      ),
                    )),
          },
        );
        sent.push([summary.activePushesSent, summary.clearedPushesSent]);
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          dependencies,
          createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
        ),
      ),
    ),
  );
  return { sent, payloads, snapshots };
}

it.each([
  ["a page that only leaves a gap", page],
  ["a source whose failure fails the read", { ...page, partialOnFailure: undefined }],
] as const)("ends consecutive closed days with one all-clear beside %s", async (_, source) => {
  const { sent, payloads } = await replay(
    [
      { now: "2026-12-23T17:00:00Z" },
      { now: "2026-12-24T06:00:00Z" },
      { now: "2026-12-24T17:00:00Z" },
      { now: "2026-12-25T06:00:00Z" },
      { now: "2026-12-26T06:00:00Z" },
      { now: "2026-12-26T17:00:00Z" },
    ],
    { source: source as AlertSource },
  );
  expect(sent).toEqual([
    [0, 0],
    [1, 0],
    [0, 0],
    [1, 0],
    [0, 1],
    [0, 0],
  ]);
  expect(payloads.at(-1)!.body).toBe(
    "The closure for December 25 is over. Check the schedule for the next service.",
  );
});

it("pushes and clears each run of recorded days once at an agency with no alert source", async () => {
  const { sent } = await replay(
    [
      { now: "2026-12-23T17:00:00Z" },
      { now: "2026-12-24T06:00:00Z" },
      { now: "2026-12-24T17:00:00Z" },
      { now: "2026-12-25T06:00:00Z" },
      { now: "2026-12-26T06:00:00Z" },
      { now: "2026-12-26T17:00:00Z" },
    ],
    { source: null },
  );
  expect(sent).toEqual([
    [0, 0],
    [1, 0],
    [0, 0],
    [1, 0],
    [0, 1],
    [0, 0],
  ]);
});

it("shows a recorded closure without claiming that notices were read", async () => {
  const now = at("2026-12-24T17:00:00Z");
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [],
      fetch,
      now: () => now,
      timeZone: manifest.timezone,
      manifest,
    }),
  );
  expect(snapshot.freshness).toBe("unavailable");
  expect(
    snapshot.alerts.filter(({ lifecycle }) => lifecycle === "active").map(({ title }) => title),
  ).toEqual(["No service on December 24, 2026."]);
});

it("clears the last recorded date once while every source still fails", async () => {
  const { sent } = await replay([
    { now: "2027-01-01T06:00:00Z" },
    { now: "2027-01-02T06:00:00Z" },
    { now: "2027-01-05T06:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 1],
    [0, 0],
  ]);
});

it.each([
  ["only supplements", page],
  ["fully covers", { ...page, coverage: undefined, partialOnFailure: undefined }],
] as const)("pushes and clears once when a page that %s loads on and off", async (_, source) => {
  const reads = [
    { now: "2027-01-01T06:00:00Z" },
    { now: "2027-01-01T07:00:00Z", html: NOTICE },
    { now: "2027-01-01T08:00:00Z" },
    { now: "2027-01-02T06:00:00Z", html: NOTICE },
    { now: "2027-01-02T07:00:00Z" },
    { now: "2027-01-02T08:00:00Z", html: NOTICE },
  ];
  const { sent } = await replay(reads, { source: source as AlertSource });
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
    [0, 0],
    [0, 0],
  ]);
});

it("keeps the all-clear of a closed day whose next day's push fails, and retries a failed one", async () => {
  const { sent } = await replay([
    { now: "2026-12-24T06:00:00Z" },
    { now: "2026-12-25T06:00:00Z", isRejected: true },
    { now: "2026-12-26T06:00:00Z", isRejected: true },
    { now: "2026-12-26T08:00:00Z" },
    { now: "2026-12-26T09:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
    [0, 0],
  ]);
});

it("holds the all-clear for a later commute window, even when its page no longer lists it", async () => {
  const { sent } = await replay(
    [
      { now: "2027-01-01T17:00:00Z" },
      { now: "2027-01-02T06:00:00Z", html: OTHER_NEWS },
      { now: "2027-01-02T15:00:00Z", html: OTHER_NEWS },
      { now: "2027-01-02T17:00:00Z" },
    ],
    { start: "16:00" },
  );
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
  ]);
});

it("waits while any other severe alert reaches the rider, even one that can't push", async () => {
  const extra: AgencyAlert = {
    id: "storm",
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "network",
    title: "All service suspended",
    startsAt: at("2027-01-01T20:00:00Z"),
    updatedAt: at("2027-01-01T20:00:00Z"),
    partialSourceOnly: true,
  };
  const { sent } = await replay([
    { now: "2027-01-01T17:00:00Z" },
    { now: "2027-01-02T06:00:00Z", extra },
    { now: "2027-01-02T09:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 1],
  ]);
});

describe("a severe stop notice that stays listed after a closed day", () => {
  const names = ["Hub", "Elm Street", "Oak Street", "Pine Street", "Mill Road"];
  const stationIndex = names.map((name, index) => ({
    id: `S${index}`,
    name,
    lat: 43,
    lon: -79,
    // Line 2 stops at the first three alone.
    lines: index < 3 ? ["1", "2"] : ["1"],
    platformIds: [`S${index}`],
  }));
  const ELM = { routeId: "1", stopId: "S1" };
  const CLOSED = "Elm Street stop closed until further notice";
  /** A notice as the app reads it from a feed that says these stops have no service. */
  const read = (
    title: string,
    targets: readonly { routeId?: string; stopId?: string }[] = [ELM],
    more: Partial<GenericAlert> = {},
    copies: readonly string[] = [],
  ): AgencyAlert =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: at("2027-01-01T17:00:00Z") },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [title, ...copies].map((words) => ({
          id: "stop",
          title: words,
          effect: "NO_SERVICE",
          routeIds: ["1"],
          targets,
          startsAt: at("2026-06-01T04:00:00Z"),
          updatedAt: at("2026-06-01T04:00:00Z"),
          partialSourceOnly: true,
          ...more,
        })),
      },
      {
        agencyId: "fictional",
        now: at("2027-01-01T17:00:00Z"),
        manifest: unrecorded,
        lineIds: ["1", "2"],
        stationIndex,
        schematic: { lines: [{ id: "1" }, { id: "2" }], stations: [] },
      } as unknown as Parameters<typeof interpretSnapshot>[1],
    ).alerts[0]!;
  const all = names.map((_, index) => ({ routeId: "1", stopId: `S${index}` }));
  const follows = (stationName: string, line = true): Partial<PushSubscriptionRecord> => ({
    favouriteStations: [{ agencyId: "fictional", stationName }],
    ...(line ? {} : { favouriteLines: [] }),
  });
  const pushable = { partialSourceOnly: undefined };

  it.each<[string, AgencyAlert, Partial<PushSubscriptionRecord>, number]>([
    ["a closed stop", read(CLOSED), {}, 1],
    ["a pushed closed stop", read(CLOSED, [ELM], pushable), {}, 1],
    ["a detour round stops", read("Route 1 detoured, Elm Street stop closed"), {}, 1],
    ["a pair of stops and no words", read("Transit Alert", all.slice(3)), {}, 1],
    ["a closed stop beside another station", read(CLOSED), follows("Oak Street"), 1],
    ["two copies of a closed stop", read(CLOSED, [ELM], {}, ["Elm Street stop closed"]), {}, 1],
    ["a closed stop merged with a loss", read(CLOSED, [ELM], {}, ["Route 1 suspended"]), {}, 0],
    ["the rider's own stop", read(CLOSED), follows("Elm Street"), 0],
    [
      "a stop it can't name",
      read("Stop 99 closed", [{ routeId: "1", stopId: "99" }]),
      follows("Elm Street"),
      0,
    ],
    ["a suspended route at every stop", read("Route 1 suspended", all), {}, 0],
    ["a suspended route at one stop", read("Route 1 suspended"), {}, 0],
    ["a route selected beside a stop", read(CLOSED, [{ routeId: "1" }, { stopId: "S1" }]), {}, 0],
    [
      "a route selected beside a stop, for another station",
      read(CLOSED, [{ routeId: "1" }, { stopId: "S1" }]),
      follows("Hub", false),
      0,
    ],
    [
      "no trains at a line's stations",
      read("No trains are running at Hub, Elm Street and Oak Street", all.slice(0, 3)),
      {},
      0,
    ],
    [
      "every station of a line",
      read("Hub, Elm Street and Oak Street stations closed", all.slice(0, 3)),
      {},
      0,
    ],
    [
      "a route out from one stop",
      read("No Service on #1 East 79 South", [ELM], {
        description: "STOPS AFFECTED: BROADWAY & UNION AV",
      }),
      {},
      0,
    ],
    [
      "a route out, said only in its text",
      read(CLOSED, [ELM], { description: "Route 1 is out of service." }),
      {},
      0,
    ],
    ["several stops and no words", read("Transit Alert", all.slice(0, 3)), {}, 0],
  ])("%s", async (_, extra, rides, clears) => {
    expect(extra).toMatchObject({ severity: "severe", scope: "station", affectedLineIds: ["1"] });
    const { sent } = await replay(
      [
        { now: "2027-01-01T17:00:00Z", extra },
        { now: "2027-01-02T06:00:00Z", extra },
      ],
      { follows: rides },
    );
    expect(sent[1]).toEqual([0, clears]);
  });

  it.each([
    // Said in words we know as a loss, or in words we don't know at all.
    "Shuttle buses replace trains between Hub and Mill Road.",
    "Bus bridge in effect. Trains are turning back at Hub.",
    "Trains are stopped until further notice.",
    "Route ends at Hub",
    "Trains terminate at Hub",
    "Trains cannot run past Hub",
    "Service has stopped",
    "Route 1 is withdrawn",
    "Route 1 no longer runs",
    "Line 1 is shut",
    "Line 1: closed",
    "Line 1: closed at Elm Street station",
    "Closure on Route 1",
    "Major outage on Route 1",
    "Buses will take passengers between Hub and Mill Road.",
    "No stops on Route 1 are served",
    "Route 1 is having a rest",
    "Des navettes remplacent le train jusqu'à nouvel ordre.",
    "Le circuit 1 n'est pas en service",
    "Service arrêté",
    "Le circuit 1 se termine à Hub",
    "Autobuses reemplazan los trenes",
    "Servicio detenido",
    "La ruta 1 no estará disponible",
    "La ruta 1 dejará de funcionar",
  ])("holds beside a closed stop for: %s", (description) => {
    for (const title of [CLOSED, "Station Elm Street fermée", "Parada Elm Street cerrada"]) {
      expect(read(title, [ELM], { description }).leavesRoutesRunning).toBeUndefined();
    }
  });

  it.each([
    [
      "pairs",
      Array.from({ length: 16 }, (_, i) => `Routes ${2 * i + 1} & ${2 * i + 2}`).join(", "),
    ],
    ["routes joined by &", `Routes ${Array.from({ length: 24 }, (_, i) => i + 1).join(" & ")}`],
  ])("reads a long list of %s without stalling", (_, routes) => {
    const started = performance.now();
    read(CLOSED, [ELM], { description: `${routes} are affected` });
    // Milliseconds normally, and several seconds if the pattern backtracks.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each(["1 & 2", "1, 2 & 3", "1, 2, & 3", "1/2", "1 and 2"])(
    "knows only a stop is closed on Routes %s",
    (routes) => {
      expect(read(`Stop Closure on Routes ${routes}`).leavesRoutesRunning).toBe(true);
    },
  );

  it("holds for a detour that skips most stops", () => {
    const description = "Buses will skip most stops until further notice.";
    expect(read("Route 1 detour", [ELM], { description }).leavesRoutesRunning).toBeUndefined();
  });

  it.each([
    [CLOSED, "Affected routes:\n1\nGet on/off buses at:\nOak Street"],
    ["Stop Closure on Routes 1 and 2", "On Routes 1 and 2, stop Elm Street will be closed."],
    ["Line 1: Elm Street station closed", "Stop #1 (northbound) is closed for Route 1."],
    [
      "Stop Closure @ 1",
      "Affected routes 1, 2\nRoute 1 Hub Inbound - Elm Street (1) - stop is closed for construction",
    ],
    ["Bus Stop ID# 1 Closed Until Further Notice", "For service walk north to the bus stop sign."],
    [
      "1 HUB LINE detoured effective May 1 until further notice",
      "The following bus stops will be closed during the service disruption:\nElm Street",
    ],
    ["Station Elm Street fermée", "Circuits touchés : 1, 2\nArrêt d'autobus fermé."],
    ["Parada de autobús Elm Street cerrada", "Rutas afectadas: 1 y 2"],
  ])("knows only stops are closed in: %s", (title, description) => {
    expect(read(title, [ELM], { description }).leavesRoutesRunning).toBe(true);
  });

  it("holds for more closed stops than a route may have", () => {
    const stops = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ routeId: "1", stopId: `X${index}` }));
    expect(read(CLOSED, stops(15)).leavesRoutesRunning).toBe(true);
    expect(read(CLOSED, stops(16)).leavesRoutesRunning).toBeUndefined();
  });

  it("holds while a pushed row may have dropped a notice it merged", async () => {
    const merged = {
      ...read(CLOSED, [ELM], pushable),
      mergedAlertIds: Array.from({ length: MERGED_ALERT_ID_LIMIT + 8 }, (_, index) => `c${index}`),
    };
    const { sent } = await replay([
      { now: "2027-01-01T17:00:00Z", extra: merged },
      { now: "2027-01-02T06:00:00Z", extra: merged },
    ]);
    expect(sent[1]).toEqual([0, 0]);
  });

  it.each(["Route 1 suspended", CLOSED])(
    "holds while a source of the pushed notice is unread, when the other says %s",
    async (title) => {
      const merged = {
        ...read("Route 1 suspended", [ELM], pushable),
        id: "route",
        mergedAlertIds: ["stop"],
      };
      const { sent } = await replay([
        { now: "2027-01-01T17:00:00Z", extra: merged },
        { now: "2027-01-02T06:00:00Z", extra: read(title) },
      ]);
      expect(sent[1]).toEqual([0, 0]);
    },
  );
});

const notice = (title: string, text: string) =>
  `<div class="notice"><h2>${title}</h2><p>${text}</p></div>`;

describe("a closed day a partial source states", () => {
  const read = { manifest: unrecorded };

  it("pushes once a day however its notice changes, then ends with one all-clear by the clock", async () => {
    const { sent, payloads } = await replay(
      [
        { now: "2026-12-23T17:00:00Z", html: NOTICE },
        { now: "2026-12-24T06:00:00Z", html: NOTICE },
        {
          now: "2026-12-24T09:00:00Z",
          html: notice(
            "Christmas",
            "There will be no service on December 24 and December 25, 2026.",
          ),
        },
        // Gone for longer than an absence takes to retire a row, then posted again.
        { now: "2026-12-24T12:00:00Z", html: OTHER_NEWS },
        { now: "2026-12-24T14:00:00Z", html: OTHER_NEWS },
        { now: "2026-12-24T15:00:00Z", html: NOTICE },
        // Unread as the next closed day begins, and again when that one ends.
        { now: "2026-12-25T06:00:00Z" },
        { now: "2026-12-25T07:00:00Z", html: NOTICE },
        { now: "2026-12-25T18:00:00Z", html: OTHER_NEWS },
        { now: "2026-12-26T04:30:00Z", html: OTHER_NEWS },
        { now: "2026-12-26T06:00:00Z" },
        { now: "2026-12-26T09:00:00Z", html: NOTICE },
      ],
      { ...read, source: { ...page, partialOnFailure: undefined } as AlertSource },
    );
    expect(sent.map(([pushes]) => pushes)).toEqual([0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
    expect(sent.map(([, clears]) => clears)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
    expect(payloads.at(-1)!.body).toBe(
      "The closure for December 25 is over. Check the schedule for the next service.",
    );
  });

  it.each([
    ["is corrected before the day", "Buses run as usual on December 24, 2026."],
    ["ends early", "Buses will stop running at 3 p.m. on December 24, 2026."],
    ["names one route", "Route 5 will not operate on December 24, 2026."],
    ["names another agency", "Neighbour Transit will be closed on December 24, 2026."],
    ["is severe only by a manifest rule", "Emergency on December 24, 2026."],
  ])("pushes nothing when its notice %s", async (_, text) => {
    const { sent } = await replay(
      [
        { now: "2026-12-23T17:00:00Z", html: NOTICE },
        { now: "2026-12-24T17:00:00Z", html: notice("Holiday service", text) },
        { now: "2026-12-25T06:00:00Z", html: OTHER_NEWS },
      ],
      {
        manifest: {
          ...unrecorded,
          alertInterpretation: {
            ...unrecorded.alertInterpretation,
            rules: [
              {
                match: { textIncludes: ["emergency"] },
                result: { kind: "suspension", severity: "severe" },
              },
            ],
          },
        },
      },
    );
    expect(sent).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });

  it.each([
    [
      "ends early on some days and closes on others",
      {
        title: "Temporary Service Change Notice: 2026 Holiday Schedule",
        description:
          "UCAT bus service will end early on Thursday, December 24 (Christmas Eve) and Thursday, December 31 (New Years Eve). Please refer to the table below for specific route information.\nAs a reminder, there is no service on Friday, December 25 (Christmas Day) and Friday, January 1, 2027 (New Years Day) per the holiday schedule.",
      },
      [0, 1],
    ],
    [
      "stops one route the next day",
      {
        title: "INDUSTRIAL ROUTE WILL NOT RUN ON 12.24.2026",
        description:
          "DUE TO THE HOLIDAY, OUR INDUSTRIAL ROUTE WILL NOT RUN ON DECEMBER 24TH, 2026.",
        activePeriod: { start: "2026-12-23T11:00:00Z", end: "2026-12-25T03:00:00Z" },
      },
    ],
    [
      "ends early the next day and closes the day after",
      {
        title: "CHRISTMAS HALF- DAY EARLY SERVICE TERMINATION",
        description:
          "CITIBUS WILL END SERVICES EARLY DUE TO THE HOLIDAY, BUS SERVICE ROUTES WILL STOP AT 3PM ON THURSDAY DECEMBER 24TH, 2026 AND WE WILL BE CLOSED ON CHRISTMAS DAY.",
        activePeriod: { start: "2026-12-23T16:00:00Z", end: "2026-12-26T02:00:00Z" },
      },
      [0, 1],
    ],
    [
      "lists each day's service",
      {
        title: "Holiday Schedule",
        description: "Thursday, Dec. 24: Weekend/Holiday schedule\nFriday, Dec. 25: No service",
        activePeriod: { start: "2026-12-23T07:00:00Z", end: "2026-12-26T06:59:59Z" },
      },
    ],
    [
      "stops some routes for days",
      {
        title: "Route 37/48/85 No Service from December 23rd - January 3rd Service.",
        description:
          "GVSU routes 37/48/85 will not be running from December 23rd through January 3rd. Service with the route 85 will resume January 4th.",
        activePeriod: { start: "2026-12-23T05:00:00Z", end: "2027-01-04T04:59:00Z" },
      },
    ],
    [
      "names no day, though its feed gives one",
      {
        title: "Service suspended",
        description: "There is no service.",
        activePeriod: { start: "2026-12-23T05:00:00Z", end: "2026-12-24T05:00:00Z" },
      },
    ],
    [
      "closes on later days alone",
      {
        title: "Holiday closures",
        description:
          "Please note that there will be no services on December 24th, 25th and January 1st.",
      },
      [1],
    ],
  ])(
    "pushes nothing today for a severe NO_SERVICE notice that %s",
    async (_, fields, laterDays = [0]) => {
      const feed = [{ id: "notice", effect: "NO_SERVICE", ...fields }];
      const { sent, snapshots } = await replay(
        [0, ...laterDays].map((_, day) => ({ now: `2026-12-${23 + day}T17:00:00Z`, feed })),
        {
          manifest: {
            ...unrecorded,
            alertInterpretation: {
              ...unrecorded.alertInterpretation,
              rules: [
                {
                  match: { effects: ["NO_SERVICE"] },
                  result: { kind: "suspension", severity: "severe" },
                },
              ],
            },
          },
          source: { type: "json", url, parser: "generic-alert-feed", coverage: "partial" },
        },
      );
      expect(snapshots[0]!.alerts).toContainEqual(
        expect.objectContaining({ scope: "network", lifecycle: "active" }),
      );
      // What keeps it from pushing is not how it is rated, as one of its days rates severe.
      expect(snapshots.flatMap(({ alerts }) => alerts)).toContainEqual(
        expect.objectContaining({ severity: "severe", scope: "network", lifecycle: "active" }),
      );
      expect(sent).toEqual([[0, 0], ...laterDays.map((pushes) => [pushes, 0])]);
    },
  );

  it("shares its push with a complete source and with a record of the same day", async () => {
    const closed = notice("Closed", "There will be no service on December 25, 2026.");
    const reads = [
      { now: "2026-12-25T06:00:00Z", html: closed },
      { now: "2026-12-25T07:00:00Z", html: closed, board: NOTICE },
      { now: "2026-12-25T08:00:00Z", board: NOTICE },
      { now: "2026-12-26T06:00:00Z", board: OTHER_NEWS },
    ];
    const expected = [
      [1, 0],
      [0, 0],
      [0, 0],
      [0, 1],
    ];
    for (const agency of [unrecorded, manifest])
      expect((await replay(reads, { manifest: agency, hasBoard: true })).sent).toEqual(expected);
  });

  it("keeps to one push when another source states that day in words no date reader knows", async () => {
    const calendar: AgencyAlert = {
      id: "calendar",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      scope: "network",
      title: "Service suspended",
      startsAt: at("2026-12-25T05:00:00Z"),
      endsAt: at("2026-12-26T05:00:00Z"),
      updatedAt: at("2026-12-20T05:00:00Z"),
    };
    const { sent } = await replay(
      [
        { now: "2026-12-25T06:00:00Z", html: NOTICE },
        { now: "2026-12-25T07:00:00Z", extra: calendar },
        { now: "2026-12-26T06:00:00Z", html: OTHER_NEWS },
      ],
      read,
    );
    expect(sent).toEqual([
      [1, 0],
      [0, 0],
      [0, 1],
    ]);
  });

  it("still pushes a longer suspension, and a loss on the rider's own line, on a closed day", async () => {
    const storm: AgencyAlert = {
      id: "storm",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      scope: "network",
      title: "Storm damage",
      startsAt: at("2026-12-25T06:30:00Z"),
      endsAt: at("2026-12-28T05:00:00Z"),
      updatedAt: at("2026-12-25T06:30:00Z"),
    };
    const washout: AgencyAlert = {
      ...storm,
      id: "washout",
      scope: "line",
      title: "Line 1 washout",
      affectedLineIds: ["1"],
      endsAt: at("2026-12-26T05:00:00Z"),
    };
    for (const extra of [storm, washout]) {
      const { sent, payloads } = await replay(
        [
          { now: "2026-12-25T06:00:00Z", html: NOTICE },
          { now: "2026-12-25T07:00:00Z", html: NOTICE, extra },
        ],
        read,
      );
      expect(sent).toEqual([
        [1, 0],
        [1, 0],
      ]);
      expect(payloads.at(-1)!.data?.alertId).toBe(extra.id);
    }
  });

  it("pushes a closed day although its notice was last sent the evening before", async () => {
    const { sent } = await replay([{ now: "2026-12-25T05:00:30Z", board: NOTICE }], {
      ...read,
      hasBoard: true,
      hasOldRow: true,
    });
    expect(sent).toEqual([[1, 0]]);
  });

  it("gives a row sent before days had an identity its one all-clear", async () => {
    const { sent } = await replay(
      [
        { now: "2026-12-25T18:00:00Z", board: NOTICE },
        { now: "2026-12-26T06:00:00Z", board: NOTICE },
        { now: "2026-12-26T09:00:00Z", board: NOTICE },
      ],
      { ...read, hasBoard: true, hasOldRow: true },
    );
    expect(sent).toEqual([
      [0, 0],
      [0, 1],
      [0, 0],
    ]);
  });
});

it("clears a closed day beside a delay across the whole network", async () => {
  const extra: AgencyAlert = {
    id: "ice",
    kind: "delay",
    severity: "degraded",
    lifecycle: "active",
    scope: "network",
    title: "Expect delays",
    startsAt: at("2027-01-01T20:00:00Z"),
    updatedAt: at("2027-01-01T20:00:00Z"),
  };
  const { sent, payloads } = await replay([
    { now: "2027-01-01T17:00:00Z" },
    { now: "2027-01-02T06:00:00Z", extra },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 1],
  ]);
  expect(payloads.at(-1)!.body).toBe(
    "The closure for January 1 is over. Check the schedule for the next service.",
  );
});

describe("a closed day's all-clear and the timetable", () => {
  // December 25, 2026 is a Friday.
  const closedFriday = {
    ...manifest,
    alertInterpretation: { statedClosures: [closure("2026-12-25")] },
  };
  const days = ["2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29"];
  const read = (day: string): Read => ({ now: `${day}T06:00:00Z` });
  const weekdays = [1, 2, 3, 4, 5];
  const station = { agencyId: "fictional", stationName: "Hub" };
  const RESUMED = "The severe disruption on Transit service has ended; delays may remain.";
  const OVER = "The closure for December 25 is over. Check the schedule for the next service.";

  it.each([
    ["waits for a weekday line", { "1": weekdays }, {}, [0, 0, 0, 1, 0]],
    [
      "goes at once to a rider with another line that runs",
      { "1": weekdays, "2": [6] },
      { favouriteLines: ["1", "2"].map((lineId) => ({ agencyId: "fictional", lineId })) },
      [0, 1, 0, 0, 0],
    ],
    [
      "goes once any line at a saved station runs",
      { "1": weekdays, "2": [0], "3": [6] },
      { favouriteLines: [], favouriteStations: [station] },
      [0, 0, 1, 0, 0],
    ],
  ] as const)("%s", async (_, timetable, follows, clears) => {
    const { sent, payloads } = await replay(days.map(read), {
      manifest: closedFriday,
      timetable,
      follows,
    });
    expect(sent).toEqual(clears.map((clear, index) => [index === 0 ? 1 : 0, clear]));
    expect(payloads.slice(1).map(({ body }) => body)).toEqual([RESUMED]);
  });

  it("says only that the closure is over when the line won't run for days", async () => {
    const { sent, payloads } = await replay(days.map(read), {
      manifest: closedFriday,
      timetable: { "1": [2] },
    });
    expect(sent.map(([, clears]) => clears)).toEqual([0, 1, 0, 0, 0]);
    expect(payloads.at(-1)!.body).toBe(OVER);
  });

  it.each([
    ["en-CA", OVER],
    [
      "fr-CA",
      "La fermeture du 25 décembre est terminée. Consultez l’horaire pour connaître le prochain service.",
    ],
  ] as const)(
    "says only that the closure is over without a timetable, in %s",
    async (locale, body) => {
      const { sent, payloads } = await replay(days.map(read), {
        manifest: closedFriday,
        follows: { locale },
      });
      expect(sent.map(([, clears]) => clears)).toEqual([0, 1, 0, 0, 0]);
      expect(payloads.at(-1)!.body).toBe(body);
    },
  );

  it.each([
    ["sends once a failed timetable loads", 1, [0, 0, 1, 0, 0], RESUMED],
    ["falls back when the timetable never loads", 9, [0, 0, 0, 1, 0], OVER],
  ])("%s", async (_, failures, clears, body) => {
    const { sent, payloads } = await replay(
      days.map((day, index) => ({
        ...read(day),
        isTimetableDown: index > 0 && index <= failures,
      })),
      { manifest: closedFriday, timetable: { "1": [0, 1, 2, 3, 4, 5, 6] } },
    );
    expect(sent.map(([, clear]) => clear)).toEqual(clears);
    expect(payloads.at(-1)!.body).toBe(body);
  });

  it("names the line a route closure stopped, and still pushes a disruption meanwhile", async () => {
    const extra: AgencyAlert = {
      id: "washout",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      scope: "line",
      title: "Line 1 washout",
      affectedLineIds: ["1"],
      startsAt: at("2026-12-26T05:00:00Z"),
      updatedAt: at("2026-12-26T05:00:00Z"),
    };
    const agency = {
      ...manifest,
      alertInterpretation: { statedClosures: [{ ...closure("2026-12-25"), routeIds: ["1"] }] },
    };
    const follows = {
      favouriteLines: [],
      favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "1" }],
    };
    const { payloads } = await replay(days.map(read), { manifest: agency, follows });
    expect(payloads.at(-1)!.body).toBe(
      "The closure for December 25 is over. Check the schedule for the next service on Route 1.",
    );
    const held = await replay(
      days.map((day, index) => ({ ...read(day), ...(index === 1 && { extra }) })),
      { manifest: closedFriday, timetable: { "1": weekdays } },
    );
    expect(held.sent.map(([pushes]) => pushes)).toEqual([1, 1, 0, 0, 0]);
  });
});

describe("a closed day that only a complete source states", () => {
  const source: AlertSource = { type: "json", url, parser: "generic-alert-feed" };
  const agency = {
    ...unrecorded,
    alertInterpretation: {
      rules: [
        {
          match: { effects: ["NO_SERVICE"] },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    },
  } as const;
  const posted = (title: string, start: string, end: string) => [
    { id: "notice", effect: "NO_SERVICE", title, activePeriod: { start, end } },
  ];
  const friday = ["2026-12-25T05:00:00Z", "2026-12-26T05:00:00Z"] as const;
  // Hours of complete reads without the mark's own ID must not drop it.
  const times = ["2026-12-25T06:00:00Z", "2026-12-25T07:00:00Z", "2026-12-25T23:00:00Z"];
  const after = ["2026-12-26T06:00:00Z", "2026-12-27T06:00:00Z", "2026-12-28T06:00:00Z"];
  const run = (title: string, timetable?: Readonly<Record<string, readonly number[]>>) =>
    replay(
      [
        ...times.map((now) => ({ now, feed: posted(title, ...friday) })),
        ...after.map((now) => ({ now, feed: [] })),
      ],
      { manifest: agency, source, timetable },
    );

  it.each([
    [
      "says only that the closure is over",
      "No service on December 25",
      undefined,
      [0, 0, 0, 1, 0, 0],
      "The closure for December 25 is over. Check the schedule for the next service.",
    ],
    [
      "waits for a day the line runs",
      "No service on December 25",
      { "1": [1, 2, 3, 4, 5] },
      [0, 0, 0, 0, 0, 1],
      "Normal service has resumed on Transit service.",
    ],
    [
      "leaves an ordinary disruption as it was",
      "No service: storm damage",
      { "1": [1, 2, 3, 4, 5] },
      [0, 0, 0, 1, 0, 0],
      "Normal service has resumed on Transit service.",
    ],
  ])("%s", async (_, title, timetable, clears, body) => {
    const { sent, payloads } = await run(title, timetable);
    expect(sent).toEqual(clears.map((clear, index) => [index === 0 ? 1 : 0, clear]));
    expect(payloads.at(-1)!.body).toBe(body);
  });

  it.each([
    ["its closed day", "No service on December 25", friday[1], "December 25", [0, 0, 0, 1, 0]],
    [
      "the first of two closed days",
      "Holiday break (Dec. 25 and 26): offices and buses closed",
      "2026-12-27T05:00:00Z",
      "December 26",
      [0, 0, 0, 0, 1],
    ],
  ])("waits when the notice is withdrawn on %s", async (_, title, end, day, clears) => {
    const { sent, payloads } = await replay(
      [
        { now: times[0]!, feed: posted(title, friday[0], end) },
        ...[times[1]!, times[2]!, after[0]!, after[1]!].map((now) => ({ now, feed: [] })),
      ],
      { manifest: agency, source },
    );
    expect(sent).toEqual(clears.map((clear, index) => [index === 0 ? 1 : 0, clear]));
    expect(payloads.at(-1)!.body).toContain(`The closure for ${day} is over.`);
  });

  it.each([
    [
      "several closed days, ending with the last bus",
      "Holiday break (Dec. 25 and 26): offices and buses closed",
      "2026-12-27T09:00:00Z",
      "2026-12-26",
    ],
    ["French words", "Aucun service le 25 décembre", friday[1], "2026-12-25"],
    ["part of the day", "No service on December 25", "2026-12-25T15:00:00Z", undefined],
    ["a longer break", "No service December 25 to January 8", "2027-01-09T05:00:00Z", undefined],
    ["works until that day", "No service until December 25", friday[1], undefined],
  ])("reads the closed day of a notice with %s", async (_, title, end, day) => {
    const { snapshots } = await replay(
      [{ now: "2026-12-25T06:00:00Z", feed: posted(title, friday[0], end) }],
      { manifest: agency, source },
    );
    expect(snapshots[0]!.alerts.map(({ closedDay }) => closedDay)).toContain(day);
  });
});

it("closes only the named routes, and ends them apart from a whole closure that day", () => {
  const partial = {
    ...manifest,
    alertInterpretation: {
      statedClosures: [
        closure("2026-12-24"),
        { ...closure("2026-12-24"), text: "No Route 9 buses.", routeIds: ["9"] },
      ],
    },
  };
  const open = recordedClosureSnapshot(partial, undefined, at("2026-12-24T17:00:00Z"));
  expect(open?.alerts.map(({ scope, affectedRouteIds }) => [scope, affectedRouteIds])).toEqual([
    ["network", undefined],
    ["route", ["9"]],
  ]);
  expect(
    endedClosureIdentities(partial, at("2026-12-26T17:00:00Z")).map(({ value }) => value),
  ).toEqual(["2026-12-24", "2026-12-24 9"]);
});

describe("a recorded closure in the rider's language", () => {
  const agency = {
    ...manifest,
    alertInterpretation: {
      statedClosures: [
        { ...closure("2026-12-28"), text: "Circuit 9 : FERMÉ", routeIds: ["9"] },
        closure("2027-01-01"),
        closure("2027-01-02"),
      ],
    },
  };
  const follows = {
    favouriteLines: [],
    favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId: "9" }],
  };

  it.each([
    [
      "en-CA",
      "🚨 Transit: ",
      "December 28, 2026: Circuit 9 : FERMÉ",
      "No service on January 1, 2027.",
    ],
    [
      "fr-CA",
      "🚨 Transport : ",
      "28 décembre 2026 : Circuit 9 : FERMÉ",
      "Aucun service le 1er janvier 2027.",
    ],
    [
      "es-US",
      "🚨 Transporte: ",
      "28 de diciembre de 2026: Circuit 9 : FERMÉ",
      "Sin servicio el 1 de enero de 2027.",
    ],
  ] as const)("is titled in %s on screen and in its push", async (locale, lead, routes, whole) => {
    const { payloads, snapshots } = await replay(
      [
        { now: "2026-12-28T17:00:00Z", locale },
        { now: "2026-12-29T17:00:00Z" },
        { now: "2027-01-01T17:00:00Z" },
      ],
      { manifest: agency, follows },
    );
    expect(snapshots[0]!.alerts.map(({ title }) => title).slice(0, 2)).toEqual([routes, whole]);
    expect(
      payloads.filter(({ title }) => title.startsWith("🚨")).map(({ title }) => title),
    ).toEqual([lead + routes, lead + whole]);
    // A read that fails outright is evaluated from the manifest alone.
    const unread = recordedClosureSnapshot(
      agency,
      undefined,
      at("2026-12-28T17:00:00Z"),
      undefined,
      locale,
    );
    expect(unread!.alerts.map(({ title }) => title).slice(0, 2)).toEqual([routes, whole]);
  });

  it.each([
    ["one feed", false],
    ["a feed for each language", true],
  ])("neither repeats nor loses its all-clear in a new language beside %s", async (_, isSplit) => {
    const { sent, payloads } = await replay(
      [
        { now: "2026-12-28T15:00:00Z", locale: "es-US", shownIn: "en-CA" },
        { now: "2026-12-28T16:00:00Z" },
        { now: "2026-12-28T17:00:00Z", locale: "fr-CA" },
        { now: "2026-12-29T17:00:00Z" },
        { now: "2027-01-01T16:00:00Z" },
        { now: "2027-01-01T17:00:00Z", locale: "es-US" },
        { now: "2027-01-02T17:00:00Z" },
        { now: "2027-01-03T17:00:00Z" },
        { now: "2027-01-03T17:05:00Z" },
      ],
      { manifest: agency, follows, hasLanguageFeeds: isSplit },
    );
    expect(sent).toEqual([
      [1, 0],
      [0, 0],
      [0, 0],
      [0, 1],
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 1],
      [0, 0],
    ]);
    expect(payloads.map(({ title }) => title)).toEqual([
      "🚨 Transporte: December 28, 2026: Circuit 9 : FERMÉ",
      "ℹ️ Fermeture terminée : Itinéraire 9",
      "🚨 Transport : Aucun service le 1er janvier 2027.",
      "🚨 Transporte: Sin servicio el 2 de enero de 2027.",
      "ℹ️ Cierre terminado: Servicio de transporte",
    ]);
  });
});

it("keeps only closed days that may push from an outdated read", () => {
  const day = (id: string, value: string, isPartial?: true): AgencyAlert => ({
    id,
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "network",
    title: "Closed",
    startsAt: at(`${value}T05:00:00Z`),
    updatedAt: 0,
    partialSourceOnly: isPartial,
    incidentIdentity: { namespace: "stated-closure", value },
  });
  const outdated: AgencySnapshot = {
    agencyId: "fictional",
    generatedAt: 0,
    freshness: "stale",
    alerts: [
      day("recorded", "2026-12-25"),
      day("complete", "2026-12-26"),
      day("partial", "2026-12-26", true),
      { ...day("other", "2026-12-26"), incidentIdentity: { namespace: "board", value: "7" } },
    ],
  };
  const evaluated = recordedClosureSnapshot(manifest, outdated, at("2026-12-26T17:00:00Z"))!;

  expect(evaluated).toMatchObject({ freshness: "stale", partialRead: true });
  expect(
    evaluated.alerts.map((alert) => [
      alert.id,
      alert.partialSourceOnly,
      alert.incidentIdentity?.value,
    ]),
  ).toEqual([
    ["recorded", true, "2026-12-25"],
    ["complete", true, undefined],
    ["partial", true, "2026-12-26"],
    ["other", true, "7"],
  ]);
});

it("pushes once for a notice whose flags split it into a line part and a stop part", async () => {
  const alert = {
    id: 1,
    begin: at("2026-12-22T12:00:00Z"),
    desc: "Line 1 service is suspended between Harbor and Summit stations.",
    route: [{ id: 1 }],
    location: [{ id: 31, no_service_flag: true }, { id: 32 }],
  };
  const other = { id: 2, begin: alert.begin, desc: "New fares are posted." };
  const { sent } = await replay(
    [
      { now: "2026-12-22T17:00:00Z", feed: { resultSet: { alert: [alert] } } },
      { now: "2026-12-22T17:05:00Z", feed: { resultSet: { alert: [other] } } },
    ],
    {
      source: { type: "json", url, parser: "flagged-service-alerts" },
      manifest: { ...unrecorded, alertInterpretation: { lineIds: ["1"] } },
    },
  );
  expect(sent).toEqual([
    [1, 0],
    [0, 1],
  ]);
});

it("pushes a closed day after the routes its notice cancels the day before", async () => {
  const html =
    '<div class="notice"><h2>Holiday service</h2><p>Routes 1 and 2 will not operate on December 24, 2026. No service on December 25, 2026.</p></div>';
  const { sent } = await replay(
    ["2026-12-22T17", "2026-12-24T17", "2026-12-25T17", "2026-12-26T17"].map((hour) => ({
      now: `${hour}:00:00Z`,
      html,
    })),
    {
      source: { ...page, coverage: undefined } as AlertSource,
      manifest: {
        ...manifest,
        alertInterpretation: {
          rules: [
            {
              match: { textPatterns: ["\\bwill not operate|\\bno service"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
    },
  );
  expect(sent.map(([pushes]) => pushes)).toEqual([0, 1, 1, 0]);
});
