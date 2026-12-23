import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { processArchiveCsv, readGtfsArchive } from "~/infrastructure/gtfs/archive";
import {
  buildStationTimetableArchive,
  stationTimetableIndex,
} from "~/infrastructure/gtfs/stationTimetableArchive";
import { decodeStationTimetablesDocument } from "~/infrastructure/realtime/stationTimetables/stationTimetablesDecoder";
import {
  createStationTimetablesRealtimeSource,
  createStationTimetablesStationsSource,
} from "~/infrastructure/realtime/stationTimetables/stationTimetablesSource";

type Feed = Extract<RealtimeFeedConfig, { kind: "station_timetables" }>;

const now = Date.parse("2026-07-01T15:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const URL_TEMPLATE = "https://boards.example.test/{station}/{board}?from={from}&to={to}&key=public";

const feed: Feed = {
  kind: "station_timetables",
  url: URL_TEMPLATE,
  format: "json",
  cityRegions: ["ON", "DC"],
  lookbackHours: 2,
  lookaheadHours: 2,
  routeStations: { L1: ["owned"] },
  directions: { L1: { "North Town": 0, "South Port": 1 } },
};

interface CallFixture {
  readonly stop: string;
  readonly city: string;
  readonly departure?: { readonly scheduled: string; readonly deviation?: Record<string, unknown> };
  readonly arrival?: { readonly scheduled: string; readonly deviation?: Record<string, unknown> };
}

const estimated = (
  minutes: number,
  updatedMinutesAgo = 2,
  extra: Record<string, unknown> = {},
) => ({
  deviation_timestamp: at(minutes),
  deviation_seconds: 120,
  deviation_class: "LATE",
  deviation_type: "ESTIMATED",
  updated_at: at(-updatedMinutesAgo),
  ...extra,
});

function ride(
  id: string,
  calls: readonly CallFixture[],
  options: { line?: string; direction?: string; fixMinutesAgo?: number } = {},
) {
  return {
    id,
    line: {
      code: options.line ?? "[L1]",
      name: "Fixture Line",
      direction: options.direction ?? "North Town",
    },
    vehicle: { id: `${id}-bus` },
    location:
      options.fixMinutesAgo === undefined
        ? null
        : {
            coordinates: { latitude: 43.6, longitude: -79.4 },
            updated_at: at(-options.fixMinutesAgo),
          },
    calls: calls.map((call, index) => ({
      sequence: index + 1,
      stop: {
        id: call.stop,
        name: `${call.stop} stop`,
        code: call.stop.toUpperCase(),
        city: { name: call.city },
        location: { latitude: 43 + index / 10, longitude: -79 },
      },
      arrival: call.arrival ?? null,
      departure: call.departure ?? null,
    })),
  };
}

const decode = (board: unknown) =>
  decodeStationTimetablesDocument(new TextEncoder().encode(JSON.stringify(board)), feed, now);

describe("station timetables decoder", () => {
  it("skips a cancelled call", () => {
    const deviation = estimated(30, 2, { deviation_class: "CANCELLED" });

    const snapshot = decode({
      rides: [
        ride("r1", [
          { stop: "owned", city: "Lakeside, ON", departure: { scheduled: at(28), deviation } },
        ]),
      ],
    });

    expect(snapshot.arrivals).toEqual([]);
  });

  it("places a coach only with a current fix on a ride that serves an owned stop", () => {
    const owned = { stop: "owned", city: "Lakeside, ON", departure: { scheduled: at(30) } };
    const snapshot = decode({
      rides: [
        ride("fresh", [owned], { fixMinutesAgo: 3, direction: "South Port" }),
        ride("stale", [owned], { fixMinutesAgo: 11 }),
        ride("foreign", [{ ...owned, city: "Elsewhere, NY" }], { fixMinutesAgo: 1 }),
      ],
    });

    expect(snapshot.vehicles).toEqual([
      expect.objectContaining({
        vehicleId: "fresh-bus",
        tripId: "fresh",
        routeId: "L1",
        directionId: 1,
        latitude: 43.6,
        longitude: -79.4,
      }),
    ]);
  });

  it("keeps decoding when one ride is malformed", () => {
    const snapshot = decode({
      rides: [
        { id: "broken" },
        ride("r1", [
          {
            stop: "owned",
            city: "Lakeside, ON",
            departure: { scheduled: at(28), deviation: estimated(30) },
          },
        ]),
      ],
    });

    expect(snapshot.arrivals).toHaveLength(1);
  });

  it.each([
    ["an estimate older than an hour", estimated(30, 61)],
    ["a departure already made", estimated(-1)],
  ])("skips %s", (_case, deviation) => {
    const snapshot = decode({
      rides: [
        ride("r1", [
          { stop: "owned", city: "Lakeside, ON", departure: { scheduled: at(28), deviation } },
        ]),
      ],
    });

    expect(snapshot.arrivals).toEqual([]);
  });
});

describe("station timetables source", () => {
  const boardOf = (...ids: readonly string[]) => ({
    rides: ids.map((id) =>
      ride(
        id,
        [
          {
            stop: "owned",
            city: "Lakeside, ON",
            departure: { scheduled: at(28), deviation: estimated(30) },
          },
          {
            stop: "next",
            city: "Midway, ON",
            departure: { scheduled: at(58), deviation: estimated(60) },
          },
        ],
        { fixMinutesAgo: 1 },
      ),
    ),
  });
  /** Serves one board per `stop/board` path; a missing board is an outage. */
  const boardFetch = (boards: Readonly<Record<string, unknown>>) =>
    vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const board = boards[new URL(String(input)).pathname.slice(1)];
      return board ? Response.json(board) : new Response("down", { status: 429 });
    });
  const polled = (fetch: ReturnType<typeof boardFetch>) =>
    fetch.mock.calls.map(([url]) => new URL(String(url)).pathname.slice(1)).sort();
  const station = (id: string, name: string) => ({
    id: id.toUpperCase(),
    name,
    lat: 43,
    lon: -79,
    lines: ["corridor"],
    platformIds: [id],
  });
  const topology = { agencyId: "fixture", generatedAt: now, routes: [] };

  it("polls only the station's own departures board and labels rows with the line", async () => {
    const fetch = boardFetch({ "owned/departures": boardOf("r1") });
    const source = createStationTimetablesStationsSource({
      agencyId: "fixture-coach",
      feed,
      fetch,
      now: () => now,
      routeLineMap: { L1: "corridor" },
      stations: [station("owned", "Lakeside"), station("next", "Midway")],
    });

    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["OWNED"] }));

    expect(polled(fetch)).toEqual(["owned/departures"]);
    expect(card).toMatchObject({
      livePredictionsOnly: true,
      arrivals: [{ label: "L1 → North Town", lineId: "corridor", times: [now + 30 * 60_000] }],
    });
  });

  it("marks only the station whose board failed as stale", async () => {
    const source = createStationTimetablesStationsSource({
      agencyId: "fixture-one-board-down",
      feed,
      fetch: boardFetch({ "owned/departures": boardOf("r1") }),
      now: () => now,
      stations: [station("owned", "Lakeside"), station("next", "Midway")],
    });

    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["OWNED", "NEXT"] }));

    expect(
      cards.map(({ id, arrivals, arrivalsStale }) => [id, arrivals.length, arrivalsStale]),
    ).toEqual([
      ["OWNED", 1, undefined],
      ["NEXT", 0, true],
    ]);
  });

  it("keeps the other boards' coaches and says the read is partial when one fails", async () => {
    const source = createStationTimetablesRealtimeSource({
      agencyId: "fixture-partial",
      feed,
      fetch: boardFetch({ "owned/departures": boardOf("r1") }),
      now: () => now,
    });

    const snapshot = await Effect.runPromise(
      source.fetchRealtime(topology, { stopIds: new Set(["owned", "next"]) }),
    );

    expect(snapshot.vehicles).toHaveLength(1);
    expect(snapshot.partial).toBe(true);
  });

  it("says the read is partial when it needs more boards than the caller allows", async () => {
    const fetch = boardFetch({
      "owned/departures": boardOf("r1"),
      "next/departures": boardOf("r2"),
    });
    const source = createStationTimetablesRealtimeSource({
      agencyId: "fixture-budget",
      feed,
      fetch,
      now: () => now,
    });

    const snapshot = await Effect.runPromise(
      source.fetchRealtime(topology, {
        stopIds: new Set(["owned", "next"]),
        maxSubrequests: 1,
      }),
    );

    expect(polled(fetch)).toEqual(["owned/departures"]);
    expect(snapshot.partial).toBe(true);
  });
});

describe("station timetables credentials", () => {
  const keyed: Feed = {
    ...feed,
    auth: { type: "query_param", parameterName: "apiKey", secretName: "FEED_FIXTURE_API_KEY" },
  };
  const getSecret = (name: string) => (name === "FEED_FIXTURE_API_KEY" ? "app-key" : undefined);
  const board = {
    rides: [
      ride("r1", [{ stop: "owned", city: "Lakeside, ON", departure: { scheduled: at(28) } }]),
    ],
  };

  it("shares the boards at the edge without the key that fetched them", async () => {
    const stored: { key: string; body: string }[] = [];
    vi.stubGlobal("caches", {
      default: {
        match: async () => undefined,
        put: async (request: Request, response: Response) => {
          stored.push({ key: request.url, body: await response.text() });
        },
      },
    });
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(board),
    );
    const source = createStationTimetablesStationsSource({
      agencyId: "fixture-keyed-coach",
      feed: keyed,
      fetch,
      getSecret,
      now: () => now,
      stations: [
        { id: "OWNED", name: "Lakeside", lat: 43, lon: -79, lines: ["L1"], platformIds: ["owned"] },
      ],
    });

    await Effect.runPromise(source.fetchByIds({ stationIds: ["OWNED"] }));
    vi.unstubAllGlobals();

    expect(fetch).toHaveBeenCalledTimes(1);
    for (const [url] of fetch.mock.calls)
      expect(new URL(String(url)).searchParams.get("apiKey")).toBe("app-key");
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain("app-key");
  });
});

describe("station timetable archive", () => {
  const boards: Record<string, unknown> = {
    departures: {
      rides: [
        ride("out-1", [
          { stop: "a", city: "Lakeside, ON", departure: { scheduled: at(0) } },
          { stop: "b", city: "Midway, ON", departure: { scheduled: at(60) } },
          { stop: "x", city: "Elsewhere, NY", arrival: { scheduled: at(180) } },
        ]),
        ride("out-2", [
          { stop: "a", city: "Lakeside, ON", departure: { scheduled: at(120) } },
          { stop: "b", city: "Midway, ON", departure: { scheduled: at(180) } },
          { stop: "x", city: "Elsewhere, NY", arrival: { scheduled: at(300) } },
        ]),
      ],
    },
    arrivals: {
      rides: [
        ride(
          "back-1",
          [
            { stop: "x", city: "Elsewhere, NY", departure: { scheduled: at(0) } },
            { stop: "a", city: "Lakeside, ON", arrival: { scheduled: at(150) } },
          ],
          { direction: "South Port" },
        ),
      ],
    },
  };
  const archive = () =>
    buildStationTimetableArchive({
      feed: {
        name: "Fixture boards",
        url: URL_TEMPLATE,
        stationTimetables: {
          stations: ["hub-a"],
          cityRegions: ["ON"],
          timeZone: "America/Toronto",
        },
      },
      fetch: vi.fn(async (input: RequestInfo | URL) =>
        Response.json(boards[String(input).includes("/departures") ? "departures" : "arrivals"]),
      ) as typeof fetch,
      now,
    });

  const rows = async (bytes: Uint8Array, name: string, column: string) => {
    const values: string[] = [];
    await processArchiveCsv(readGtfsArchive(bytes), name, [column], (get) =>
      values.push(get(column)),
    );
    return values;
  };

  it("keeps owned stops and one trip per stop pattern", async () => {
    const bytes = await archive();

    expect(await rows(bytes, "routes.txt", "route_id")).toEqual(["L1"]);
    expect(await rows(bytes, "stops.txt", "stop_id")).toEqual(["a", "b"]);
    expect((await rows(bytes, "trips.txt", "trip_headsign")).sort()).toEqual([
      "North Town",
      "South Port",
    ]);
    expect(await rows(bytes, "stop_times.txt", "departure_time")).toContain("11:00:00");
  });

  it("orients a cross-border line by its full call order", async () => {
    const { directions } = await stationTimetableIndex(await archive(), {
      lookbackHours: 12,
      lookaheadHours: 12,
    });
    expect(directions).toEqual({ L1: { "North Town": 0, "South Port": 1 } });
  });

  it("covers a line with a second stop when the run outlasts the window", async () => {
    const hours = 4;
    const expected = ["middle", "early"];

    const call = (stop: string, hour: number) => ({
      stop,
      city: "Lakeside, ON",
      departure: { scheduled: at(hour * 60) },
    });
    const bytes = await buildStationTimetableArchive({
      feed: {
        url: URL_TEMPLATE,
        stationTimetables: {
          stations: ["hub-a"],
          cityRegions: ["ON"],
          timeZone: "America/Toronto",
        },
      },
      fetch: vi.fn(async () =>
        Response.json({
          rides: [
            ride("long", [call("start", 0), call("early", 1), call("middle", 6), call("end", 9)]),
            ride("short", [call("middle", 6), call("end", 9)]),
          ],
        }),
      ) as typeof fetch,
      now,
    });

    const { routeStations } = await stationTimetableIndex(bytes, {
      lookbackHours: hours,
      lookaheadHours: hours,
    });

    expect(routeStations).toEqual({ L1: expected });
  });

  it("refuses to build from a partial board read", async () => {
    await expect(
      buildStationTimetableArchive({
        feed: {
          url: URL_TEMPLATE,
          stationTimetables: {
            stations: ["hub-a"],
            cityRegions: ["ON"],
            timeZone: "America/Toronto",
          },
        },
        fetch: vi.fn(async () => new Response("down", { status: 503 })) as typeof fetch,
        now,
      }),
    ).rejects.toThrow("HTTP 503");
  });

  it("keeps a line that next runs six days from now", async () => {
    const sixDays = 6 * 24 * 60;
    const weekly = ride("weekly", [
      { stop: "a", city: "Lakeside, ON", departure: { scheduled: at(sixDays) } },
      { stop: "c", city: "Far Point, ON", departure: { scheduled: at(sixDays + 60) } },
    ]);
    const bytes = await buildStationTimetableArchive({
      feed: {
        url: URL_TEMPLATE,
        stationTimetables: {
          stations: ["hub-a"],
          cityRegions: ["ON"],
          timeZone: "America/Toronto",
        },
      },
      // Like the live API: 36 hours at most, and only rides inside the window.
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const query = new URL(String(input)).searchParams;
        const from = Date.parse(query.get("from")!);
        const to = Date.parse(query.get("to")!);
        if (to - from > 36 * 3_600_000) return new Response("too long", { status: 400 });
        const departure = now + sixDays * 60_000;
        return Response.json({ rides: from <= departure && departure < to ? [weekly] : [] });
      }) as typeof fetch,
      now,
    });

    expect(await rows(bytes, "stops.txt", "stop_id")).toEqual(["a", "c"]);
  });
});
