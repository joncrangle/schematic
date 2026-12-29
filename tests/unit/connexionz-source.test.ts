import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  fetchConnexionzArrivals,
  fetchConnexionzBoardCalls,
} from "~/infrastructure/realtime/connexionz/connexionzSource";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import type { StaticSnapshot } from "~/domain/surface/topologySource";

// 12:18:20 in Los Angeles; documents state their minute as "12:18 PM".
const now = Date.parse("2027-01-12T20:18:20Z");
const clock = (value: string) => Date.parse(`2027-01-12T${value}:00-08:00`);
const topology: StaticSnapshot = { agencyId: "sample", generatedAt: now, routes: [] };
let serial = 0;
const feed = () =>
  ({
    kind: "connexionz",
    format: "json",
    url: `https://boards-${++serial}.test/api/transit`,
    projectTag: 7,
    timeZone: "America/Los_Angeles",
    routeNames: { LP: "loop/campus" },
  }) as const satisfies RealtimeFeedConfig;

function call(
  tripId: string,
  stopId: string,
  time: string,
  overrides: Partial<ScheduledCall> = {},
): ScheduledCall {
  return {
    tripId,
    routeId: "LP",
    stopId,
    stopSequence: 5,
    time: clock(time),
    first: false,
    boardable: true,
    ...overrides,
  };
}
const calls = [
  call("noon", "mid", "12:25"),
  call("one", "mid", "13:25"),
  call("noon", "hub", "12:40", { stopSequence: 42, boardable: false }),
  call("one", "hub", "13:00", { stopSequence: 1, first: true }),
];
function schedule(published: readonly ScheduledCall[] = calls): ScheduledStopLookup {
  return Object.assign(() => Effect.succeed(new Map()), {
    callsAt: (_routes: readonly string[], stops: ReadonlySet<string>) =>
      Effect.succeed(published.filter((entry) => stops.has(entry.stopId))),
  });
}
function board(
  stop: string,
  trips: readonly { ET: number | null; ST?: string | null }[],
  overrides: { created?: string; project?: number; route?: string } = {},
) {
  return {
    Tag: stop,
    Created: overrides.created ?? "12:18 PM",
    Projects: [
      {
        Tag: overrides.project ?? 7,
        Routes: [
          {
            No: overrides.route ?? "LP",
            Name: "loop/campus",
            Destinations: [{ Name: "Hub", Trips: trips }],
          },
        ],
      },
    ],
  };
}
function fetcher(respond: (url: URL) => unknown) {
  return (async (input: RequestInfo | URL) => {
    const body = respond(new URL(input instanceof Request ? input.url : String(input)));
    return body === undefined ? new Response("unavailable", { status: 404 }) : Response.json(body);
  }) as typeof fetch;
}
function source(
  respond: (url: URL) => unknown,
  getScheduledStopTimes: ScheduledStopLookup | undefined = schedule(),
) {
  return createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [feed()],
    now: () => now,
    getScheduledStopTimes,
    fetch: fetcher(respond),
  });
}
const departures = (
  stopId: string,
  respond: (url: URL) => unknown,
  lookup: ScheduledStopLookup | undefined = schedule(),
) =>
  Effect.runPromise(
    source(
      (url) =>
        url.pathname.endsWith("/RoutePosition") ? { trips: [], created: "12:18 PM" } : respond(url),
      lookup,
    ).fetchRealtime(topology, { stopIds: new Set([stopId]), routeIds: new Set(["LP"]) }),
  );

describe("Connexionz platform departures", () => {
  it.each([
    ["a late arrival still nearer the loop's end than an early start", 33, []],
    ["a start rounded a minute or two early", 40, [{ tripId: "one", stopSequence: 1 }]],
  ])("reads a hub prediction as %s", async (_name, minutes, expected) => {
    const result = await departures("hub", () => board("hub", [{ ET: minutes }]));
    expect(result.arrivals).toEqual(expected.map((entry) => expect.objectContaining(entry)));
  });

  it("fails on a stale document instead of reporting an empty board", async () => {
    const document = board("mid", [{ ET: 9 }], { created: "11:58 AM" });

    const result = await departures("mid", () => document);
    expect(result).toMatchObject({ partial: true, arrivals: [] });
  });

  it("is partial when the published calls cannot be read", async () => {
    const failing = Object.assign(() => Effect.succeed(new Map()), {
      callsAt: () => Effect.fail(new Error("asset unavailable")),
    });
    const result = await departures("mid", () => board("mid", [{ ET: 9 }]), failing);
    expect(result).toMatchObject({ partial: true, arrivals: [] });
  });

  it("reads a 2:30 clock the day before clocks skip that hour", async () => {
    const at = Date.parse("2027-03-13T10:30:20Z");
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({
        agencyId: "sample",
        feeds: [feed()],
        now: () => at,
        getScheduledStopTimes: schedule([]),
        fetch: fetcher((url) =>
          url.pathname.endsWith("/RoutePosition")
            ? { trips: [], created: "2:30 AM" }
            : board("mid", [{ ET: 9 }], { created: "2:30 AM" }),
        ),
      }).fetchRealtime(topology, { stopIds: new Set(["mid"]) }),
    );
    expect(result).toMatchObject({
      partial: false,
      arrivals: [{ predictedTime: at - 20_000 + 9 * 60_000 }],
    });
  });

  it("counts vehicle and board requests against one cap for more routes than one read can poll", async () => {
    const asked = { boards: 0, vehicles: 0 };
    const routeNames = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`R${index}`, `route ${index}`]),
    );
    const result = await Effect.runPromise(
      createGenericGtfsRealtimeSource({
        agencyId: "sample",
        feeds: [{ ...feed(), routeNames }],
        now: () => now,
        getScheduledStopTimes: schedule(),
        fetch: fetcher((url) => {
          if (url.pathname.endsWith("/RoutePosition")) {
            asked.vehicles++;
            return { trips: [], created: "12:18 PM" };
          }
          asked.boards++;
          return { Tag: url.searchParams.get("Tag"), Created: "12:18 PM", Projects: [] };
        }),
      }).fetchRealtime(topology, {
        stopIds: new Set(Array.from({ length: 30 }, (_, index) => `s${index}`)),
      }),
    );
    expect(asked.boards + asked.vehicles).toBe(14);
    expect(asked.boards).toBeGreaterThanOrEqual(7);
    expect(result.partial).toBe(true);
  });

  it.each([["another stop's document", board("other", [{ ET: 9 }])]])(
    "fails on %s instead of reporting an empty board",
    async (_name, document) => {
      const result = await departures("mid", () => document);
      expect(result).toMatchObject({ partial: true, arrivals: [] });
    },
  );
});

describe("Connexionz host with its own numbering", () => {
  const requests: string[] = [];
  const read = (stops: readonly string[]) =>
    Effect.runPromise(
      createGenericGtfsRealtimeSource({
        agencyId: "sample",
        feeds: [
          {
            ...feed(),
            routeNames: { ROCK: "rocket", TRIP: "tripper" },
            routeIds: { ROCK: "LP", TRIP: "LP" },
            stopTags: { mid: "452" },
          },
        ],
        now: () => now,
        getScheduledStopTimes: schedule(),
        fetch: fetcher((url) => {
          requests.push(url.searchParams.get("Tag") ?? url.searchParams.get("No")!);
          return url.pathname.endsWith("/RoutePosition")
            ? {
                created: "12:18 PM",
                trips:
                  url.searchParams.get("Name") === "rocket"
                    ? [{ tag: 713, pos: { x: -13734197, y: -5549272 } }]
                    : [],
              }
            : board("452", [{ ET: 9 }], { route: "TRIP" });
        }),
      }).fetchRealtime(topology, { stopIds: new Set(stops), routeIds: new Set(["LP"]) }),
    );

  it("reads boards and positions under the host's ids and reports static ones", async () => {
    const result = await read(["mid", "unlisted"]);
    expect(requests.sort()).toEqual(["452", "ROCK", "TRIP"]);
    expect(result.partial).toBe(false);
    expect(result.arrivals).toEqual([
      expect.objectContaining({ tripId: "noon", routeId: "LP", stopId: "mid" }),
    ]);
    // The host's trip tag could equal the id of some other static trip.
    expect(result.vehicles).toEqual([expect.objectContaining({ vehicleId: "713", routeId: "LP" })]);
    expect(result.vehicles[0]).not.toHaveProperty("tripId");
  });
});

describe("Connexionz boards beside trip updates", () => {
  const listedCall = (tripId: string, time: string, stopSequence: number): ArrivalPrediction => ({
    tripId,
    routeId: "LP",
    stopId: "hub",
    directionId: 0,
    stopSequence,
    predictedTime: clock(time),
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: true,
  });
  const start = (tripId: string, time: string) =>
    call(tripId, "hub", time, { stopSequence: 1, first: true });
  const added = async (
    minutes: readonly number[],
    published: readonly ScheduledCall[],
    listed: readonly ArrivalPrediction[],
    signs: Readonly<Record<string, string>> = {},
  ) => {
    const { arrivals } = await fetchConnexionzBoardCalls(
      { ...feed(), kind: "connexionz_boards" },
      {
        fetch: fetcher(() =>
          board(
            "hub",
            minutes.map((ET) => ({ ET })),
          ),
        ),
        now: () => now,
        stopIds: new Set(["hub"]),
        getScheduledStopTimes: schedule(published),
        getTripTerminals: (_route, tripIds) =>
          Effect.succeed(
            new Map(
              tripIds.map((id) => [id, { stopId: "end", stopSequence: 99, headsign: signs[id] }]),
            ),
          ),
        listed,
      },
    );
    return arrivals.map(({ tripId, predictedTime }) => [
      tripId,
      new Date(predictedTime - 8 * 3600_000).toISOString().slice(11, 16),
    ]);
  };

  it("adds buses further out and leaves the one trip updates already list", async () => {
    const published = [call("near", "hub", "12:25"), call("far", "hub", "12:55")];
    expect(await added([8, 39], published, [listedCall("near", "12:25", 5)])).toEqual([
      ["far", "12:57"],
    ]);
  });

  it("shows the next bus when the one ahead has just left", async () => {
    const published = [call("left", "hub", "12:15"), call("next", "hub", "12:20")];
    expect(await added([2], published, [listedCall("left", "12:18", 5)])).toEqual([
      ["next", "12:20"],
    ]);
  });

  it("keeps two buses whose nearest scheduled call is the same", async () => {
    const published = [call("first", "hub", "12:40"), call("second", "hub", "12:55")];
    expect(await added([20, 26], published, [])).toEqual([
      ["first", "12:38"],
      [expect.any(String), "12:44"],
    ]);
  });

  it("matches a sign shortened past its via stops while a direct trip carries the short one", async () => {
    const published = [call("via", "hub", "12:40"), start("direct", "13:40")];
    const signs = { via: "Mid → Hub", direct: "Hub" };
    expect(await added([22], published, [], signs)).toEqual([["via", "12:40"]]);
  });

  it.each([
    [
      "shows a later start at its departure, not when its bus pulls in",
      [32],
      [],
      [["later", "13:00"]],
    ],
    ["repeats no start that trip updates list", [32], [listedCall("later", "13:00", 1)], []],
    ["shows no overdue start that trip updates do not list", [1], [], []],
  ])("%s", async (_name, minutes, listed, expected) => {
    const published = [start("overdue", "12:15"), start("later", "13:00")];
    expect(await added(minutes, published, listed)).toEqual(expected);
  });
});

describe("Connexionz vehicles", () => {
  const vehicles = (document: unknown) =>
    Effect.runPromise(
      source((url) =>
        url.pathname.endsWith("/RoutePosition") &&
        url.searchParams.get("ProjectTag") === "7" &&
        url.searchParams.get("No") === "LP" &&
        url.searchParams.get("Name") === "loop/campus"
          ? document
          : undefined,
      ).fetchRealtime(topology, { vehiclesOnly: true }),
    );

  it("places a bus from the publisher's projected coordinates, under its static trip", async () => {
    const result = await vehicles({
      created: "12:18 PM",
      trips: [{ tag: 713, pos: { x: -13734197, y: -5549272 } }],
    });
    expect(result.partial).toBe(false);
    expect(result.vehicles).toEqual([
      expect.objectContaining({ tripId: "713", routeId: "LP", timestamp: clock("12:18") }),
    ]);
    expect(result.vehicles[0].latitude).toBeCloseTo(44.55, 1);
    expect(result.vehicles[0].longitude).toBeCloseTo(-123.377, 2);
  });

  it.each([["a stale document", { created: "11:58 AM", trips: [] }]])(
    "fails on %s",
    async (_name, document) => {
      await expect(vehicles(document)).rejects.toThrow();
    },
  );
});

// At 12:18, 7 minutes is the 12:25 trip's call; 40 minutes is nobody's.
it.each([
  { name: "lists a matched estimate", minutes: 7, dropUnmatched: true, listed: 1 },
  { name: "drops an unmatched one", minutes: 40, dropUnmatched: true, listed: 0 },
  { name: "keeps an unmatched one unless told", minutes: 40, dropUnmatched: undefined, listed: 1 },
] as const)("a Connexionz feed $name", async ({ minutes, dropUnmatched, listed }) => {
  const { arrivals, partial } = await fetchConnexionzArrivals(
    { ...feed(), ...(dropUnmatched ? { dropUnmatched } : {}) },
    {
      agencyId: "sample",
      now: () => now,
      getScheduledStopTimes: schedule(),
      stopIds: new Set(["mid"]),
      fetch: fetcher(() => board("mid", [{ ET: minutes }])),
    },
  );
  expect(partial).toBe(false);
  expect(arrivals).toHaveLength(listed);
});
