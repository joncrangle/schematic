import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { readsStaticSchedules } from "~/infrastructure/gtfs/schedules/artifacts";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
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
  it("counts minutes from the document's clock and joins the nearest scheduled call", async () => {
    const result = await departures("mid", () => board("mid", [{ ET: 9 }]));
    expect(result).toMatchObject({
      partial: false,
      arrivals: [
        {
          tripId: "noon",
          routeId: "LP",
          stopId: "mid",
          stopSequence: 5,
          predictedTime: clock("12:27"),
          isRealtime: true,
        },
      ],
    });
  });

  it.each([
    ["another project's buses", board("mid", [{ ET: 9 }], { project: 1 })],
    ["another route", board("mid", [{ ET: 9 }], { route: "9" })],
    ["a timetable time without a prediction", board("mid", [{ ET: null, ST: "12:25 PM" }])],
    ["a quiet stop", { Tag: "mid", Created: "12:18 PM", Projects: [] }],
  ])("lists nothing for %s", async (_name, document) => {
    expect(await departures("mid", () => document)).toMatchObject({ partial: false, arrivals: [] });
  });

  it.each([
    ["the arrival that ends a loop", 26, []],
    ["a late arrival still nearer the loop's end than an early start", 33, []],
    ["the next trip's departure", 42, [{ tripId: "one", stopSequence: 1 }]],
    ["a start rounded a minute or two early", 40, [{ tripId: "one", stopSequence: 1 }]],
  ])("reads a hub prediction as %s", async (_name, minutes, expected) => {
    const result = await departures("hub", () => board("hub", [{ ET: minutes }]));
    expect(result.arrivals).toEqual(expected.map((entry) => expect.objectContaining(entry)));
  });

  it("keeps a prediction no published call explains where no trip can end", async () => {
    const result = await departures(
      "extra",
      () => board("extra", [{ ET: 4 }]),
      schedule([call("noon", "extra", "16:00")]),
    );
    expect(result.arrivals).toEqual([
      expect.objectContaining({ stopId: "extra", predictedTime: clock("12:22") }),
    ]);
    expect(result.arrivals[0].tripId).toMatch(/^connexionz:/);
  });

  it("drops a prediction no published call explains where a trip ends", async () => {
    const result = await departures(
      "hub",
      () => board("hub", [{ ET: 4 }]),
      schedule([call("evening", "hub", "18:40", { boardable: false })]),
    );
    expect(result.arrivals).toEqual([]);
  });

  it.each([
    ["a stale document", board("mid", [{ ET: 9 }], { created: "11:58 AM" })],
    ["another stop's document", board("other", [{ ET: 9 }])],
    ["an unreadable clock", board("mid", [{ ET: 9 }], { created: "soon" })],
    ["an error page", { message: "error" }],
  ])("fails on %s instead of reporting an empty board", async (_name, document) => {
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

  it("keeps the stops that answered when one board fails", async () => {
    const result = await Effect.runPromise(
      source((url) =>
        url.pathname.endsWith("/RoutePosition")
          ? { trips: [], created: "12:18 PM" }
          : url.searchParams.get("Tag") === "mid"
            ? board("mid", [{ ET: 9 }])
            : undefined,
      ).fetchRealtime(topology, { stopIds: new Set(["mid", "hub"]) }),
    );
    expect(result).toMatchObject({ partial: true, arrivals: [{ tripId: "noon" }] });
  });

  it("bounds the stops one read asks for and reports the rest as partial", async () => {
    let requests = 0;
    const result = await Effect.runPromise(
      source((url) => {
        if (url.pathname.endsWith("/RoutePosition")) return { trips: [], created: "12:18 PM" };
        requests++;
        return { Tag: url.searchParams.get("Tag"), Created: "12:18 PM", Projects: [] };
      }).fetchRealtime(topology, {
        stopIds: new Set(Array.from({ length: 30 }, (_, index) => `s${index}`)),
      }),
    );
    expect(requests).toBeLessThanOrEqual(14);
    expect(result.partial).toBe(true);
  });

  it.each([
    ["before", "2027-03-13T10:30:20Z"],
    ["after", "2027-03-15T09:30:20Z"],
  ])("reads a 2:30 clock the day %s clocks skip that hour", async (_name, instant) => {
    const at = Date.parse(instant);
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

  it.each([
    ["one route", 1, 30],
    ["several routes", 6, 30],
    ["more routes than one read can poll", 30, 30],
  ])("counts vehicle and board requests against one cap for %s", async (_name, routes, stops) => {
    const asked = { boards: 0, vehicles: 0 };
    const routeNames = Object.fromEntries(
      Array.from({ length: routes }, (_, index) => [`R${index}`, `route ${index}`]),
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
        stopIds: new Set(Array.from({ length: stops }, (_, index) => `s${index}`)),
      }),
    );
    expect(asked.boards + asked.vehicles).toBe(14);
    expect(asked.boards).toBeGreaterThanOrEqual(7);
    expect(result.partial).toBe(true);
  });

  it("serves station cards from the station's own platforms", async () => {
    const asked: string[] = [];
    const stations = createGenericStationsSource({
      agencyId: "sample",
      routeType: "bus",
      now: () => now,
      feeds: [feed()],
      stations: [
        {
          id: "mid",
          name: "Mid",
          lat: 44,
          lon: -123,
          lines: ["LP"],
          platformIds: ["mid"],
          departureRouteIds: ["LP"],
        },
      ],
      getScheduledStopTimes: schedule(),
      fetch: fetcher((url) => {
        asked.push(url.searchParams.get("Tag") ?? url.pathname);
        return board("mid", [{ ET: 9 }]);
      }),
    });
    const [station] = await Effect.runPromise(stations.fetchByIds({ stationIds: ["mid"] }));
    expect(station.arrivals).toEqual([expect.objectContaining({ times: [clock("12:27")] })]);
    expect(station.arrivalsStale ?? false).toBe(false);
    expect(asked).toEqual(["mid"]);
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

  it.each([
    ["a stale document", { created: "11:58 AM", trips: [] }],
    ["a bus without a position", { created: "12:18 PM", trips: [{ tag: 713 }] }],
    ["an error page", { message: "error" }],
  ])("fails on %s", async (_name, document) => {
    await expect(vehicles(document)).rejects.toThrow();
  });
});

it("publishes static schedules for agencies that join their boards to them", () => {
  expect(readsStaticSchedules(feed())).toBe(true);
});
