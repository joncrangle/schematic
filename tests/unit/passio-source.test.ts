import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { encodeFeed, encodeSurfaceVehiclePositionEntity } from "../helpers/gtfs-rt-binary";
import {
  decodePassioEtas,
  createPassioRealtimeSource,
  fetchPassioArrivals,
} from "../../src/infrastructure/realtime/passio/passioSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
const now = Date.parse("2026-11-12T15:00:00Z");
const row = {
  busId: 8,
  tripId: "t",
  routeId: "pattern",
  etaUtc: now / 1000 + 120,
  created: "2026-11-12 09:00:00",
  outdated: 0,
  OOS: 0,
  error: null,
  theStop: { stopId: "s" },
};
describe("Passio estimates", () => {
  it("joins a live trip pattern to its public route using the response stop identity", () => {
    expect(
      decodePassioEtas({ ETAs: { s: [row] } }, { pattern: "1" }, "America/Chicago", now),
    ).toMatchObject([
      { tripId: "t", routeId: "1", stopId: "s", predictedTime: now + 120000, isRealtime: true },
    ]);
  });
  it("fails an incomplete board", () => {
    expect(() => decodePassioEtas({ solidETAfailed: true }, {}, "America/Chicago", now)).toThrow();
  });
});

it("names where a bus's pattern goes, keeping its last call on the board", async () => {
  const call = (position: number, tripId: string) => ({
    ...row,
    ...{ tripId, etaUtc: row.etaUtc + position * 600 },
    theStop: { stopId: "s", position },
  });
  const source = createGenericStationsSource({
    ...{ agencyId: "sample", routeType: "bus", now: () => now },
    feeds: [
      {
        ...{ kind: "passio", format: "json", userId: "1", timeZone: "America/Chicago" },
        url: "https://passio-ends.example.test/board",
        routeMap: { pattern: "1", outbound: "1" },
        stopRoutes: { s: ["pattern", "outbound"] },
      },
    ],
    stations: [{ id: "hub", name: "Hub", lat: 45, lon: -90, lines: ["1"], platformIds: ["s"] }],
    getTripTerminals: () =>
      Effect.succeed(
        new Map([
          ["pattern", { stopId: "s", stopSequence: 5 }],
          ["outbound", { stopId: "far", stopSequence: 9 }],
        ]),
      ),
    getStopNames: () => Effect.succeed(new Map([["far", "Far Mall"]])),
    fetch: (async () =>
      Response.json({
        ETAs: { s: [call(2, "a"), call(5, "b"), { ...call(3, "c"), routeId: "outbound" }] },
      })) as typeof fetch,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  expect(card!.arrivals.map(({ label }) => label)).toEqual(["Loop", "→ Far Mall", "→ Hub"]);
});

describe("Passio stop reads", () => {
  const feed = {
    kind: "passio" as const,
    format: "json" as const,
    url: "https://passio.example.test/board",
    userId: "1",
    timeZone: "America/Chicago",
    routeMap: { pattern: "1", board: "1" },
    stopRoutes: { s: ["pattern", "board"] },
  };
  it("keeps a vehicle on an unmapped route, and one unreadable row never fails the fleet", async () => {
    const bus = {
      busId: 8,
      userId: "1",
      routeId: "unmapped",
      tripId: "t",
      latitude: "41.8",
      longitude: "-87.6",
      calculatedCourse: "90",
      created: "09:00 AM",
      outdated: 0,
      outOfService: 0,
    };
    const source = createPassioRealtimeSource({
      agencyId: "sample",
      feed,
      now: () => now,
      fetch: async () =>
        Response.json({ buses: { a: [bus, { ...bus, busId: 9, created: "unreadable" }] } }),
    });
    const snapshot = await Effect.runPromise(
      source.fetchRealtime(
        { agencyId: "sample", generatedAt: now, routes: [] },
        {
          vehiclesOnly: true,
          routeIds: new Set(["1"]),
        },
      ),
    );
    expect(snapshot.vehicles).toMatchObject([{ vehicleId: "8", routeId: "" }]);
  });
  it("fails a stale nonempty board instead of clearing previous predictions", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ETAs: { s: [{ ...row, created: "2026-11-12 08:00:00" }] } })),
    );
    await expect(
      fetchPassioArrivals(
        { ...feed, url: "https://passio.example.test/stale" },
        { fetch, now: () => now },
      ),
    ).rejects.toThrow();
  });

  it("keeps a read complete beside a bus that stopped reporting", async () => {
    const silent = { ...row, tripId: "u", created: "2026-11-12 08:00:00" };
    const read = await fetchPassioArrivals(
      { ...feed, url: "https://passio.example.test/silent" },
      { fetch: async () => Response.json({ ETAs: { s: [silent, row] } }), now: () => now },
    );
    expect([read.partial, read.arrivals.map((call) => call.tripId)]).toEqual([false, ["t"]]);
  });

  it("lists a timed row whatever notice it carries, and a dwelling bus as due", async () => {
    const at = (tripId: string, seconds: number, error: unknown, etaR = "1") => ({
      ...row,
      ...{ tripId, error, etaR, etaUtc: now / 1000 + seconds },
    });
    const read = await fetchPassioArrivals(
      { ...feed, url: "https://passio.example.test/noted" },
      {
        fetch: async () =>
          Response.json({
            ETAs: {
              s: [
                at("dwelling", -10, ["Bus dwelling", 0]),
                at("noted", 300, ["route configuration issue (0>5400)"]),
                at("untimed", 300, null, ""),
                { ...at("unplaced", 0, ["No valid GPS from the bus"]), eta: "--" },
              ],
            },
          }),
        now: () => now,
      },
    );
    expect(read.partial).toBe(false);
    expect(read.arrivals.map((call) => [call.tripId, call.predictedTime - now])).toEqual([
      ["dwelling", 30_000],
      ["noted", 300_000],
    ]);
  });

  it("keeps the legible rows of a stop beside an unreadable one", async () => {
    const read = await fetchPassioArrivals(
      { ...feed, url: "https://passio.example.test/mixed" },
      {
        fetch: async () => Response.json({ ETAs: { s: [{ eta: "soon" }, row] } }),
        now: () => now,
      },
    );
    expect([read.partial, read.arrivals.map((call) => call.tripId)]).toEqual([true, ["t"]]);
  });

  it("reads only a placeholder that says no vehicles as an empty board", async () => {
    const board = (eta: string) =>
      fetchPassioArrivals(
        { ...feed, url: `https://passio.example.test/${encodeURIComponent(eta)}` },
        { fetch: async () => Response.json({ ETAs: { "0000": [{ eta }] } }), now: () => now },
      );
    await expect(board("no vehicles")).resolves.toMatchObject({ arrivals: [], partial: false });
    await expect(board("error")).rejects.toThrow();
  });

  it("reads the placeholder for a network with no vehicles as a quiet fleet", async () => {
    const source = createPassioRealtimeSource({
      agencyId: "sample",
      feed: { ...feed, url: "https://passio.example.test/quiet" },
      now: () => now,
      fetch: async () => Response.json({ buses: { "-1": [{ "-1": [] }] } }),
    });
    const snapshot = await Effect.runPromise(
      source.fetchRealtime(
        { agencyId: "sample", generatedAt: now, routes: [] },
        { vehiclesOnly: true },
      ),
    );
    expect(snapshot).toMatchObject({ vehicles: [], partial: false });
  });
});

describe("Passio stop boards beside GTFS-RT vehicles", () => {
  const depot = "platform-loop-depot";
  const market = "platform-market";
  const loop = makeStationSchematic(["Loop Depot", "Market"], "10");
  const schematic = {
    ...loop,
    stationIndex: loop.stationIndex!.map((entry) => ({ ...entry, departureRouteIds: ["10"] })),
  };
  const boardRow = (
    tripId: string,
    stopId: string,
    minutes: number,
    patch: Record<string, unknown> = {},
  ) => ({
    busId: 8,
    tripId,
    routeId: "pattern",
    routeGroupId: "10",
    etaUtc: now / 1000 + minutes * 60,
    etaR: String(minutes),
    created: "2026-11-12 10:00:00",
    outdated: 0,
    OOS: 0,
    error: null,
    theStop: { stopId, position: 2 },
    ...patch,
  });
  const topology = {
    agencyId: "sample",
    generatedAt: now,
    routes: [
      {
        routeId: "10",
        shortName: "10",
        longName: "Loop",
        color: "#123456",
        textColor: "#ffffff",
        routeType: "bus" as const,
        polyline: "",
        directionId: 0,
        headsign: "Loop",
        stops: [depot, market].map((id) => ({ id, code: id, name: id, lat: 43.5, lon: -79.5 })),
      },
    ],
  };
  const vehicles = encodeFeed(now / 1000, [
    encodeSurfaceVehiclePositionEntity({
      entityId: "v",
      vehicleId: "8",
      tripId: "a",
      routeId: "10",
      latitude: 43.5,
      longitude: -79.5,
      timestampSec: now / 1000,
    }),
  ]);
  // Wire documents are cached process-wide, so every case reads its own host.
  let hosts = 0;
  function setup(
    board: unknown,
    options: {
      readFirstCalls?: boolean;
      collapseStackedCalls?: boolean;
      stopsPerRequest?: number;
      readPatternBoards?: boolean;
      maxEarlyMinutes?: number;
    } = {},
    drawing: Parameters<typeof makeTestProvider>[1] = schematic,
  ) {
    const host = `https://boards-${++hosts}.example.test`;
    const provider = makeTestProvider(
      {
        modes: ["bus"],
        stationService: { routeType: "bus" },
        realtime: {
          feeds: [
            { kind: "vehicle_positions", url: `${host}/vehicles`, format: "protobuf" },
            {
              kind: "passio_boards",
              url: `${host}/board`,
              format: "json",
              userId: "77",
              timeZone: "America/Toronto",
              ...options,
            },
          ],
        },
      },
      drawing,
    );
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/vehicles") return new Response(new Uint8Array(vehicles));
      const body = typeof board === "function" ? await board(url.searchParams) : board;
      return body instanceof Response
        ? body.clone()
        : new Response(typeof body === "string" ? body : JSON.stringify(body));
    });
    const boardRequests = () =>
      fetch.mock.calls
        .map(([input]) => new URL(input instanceof Request ? input.url : input))
        .filter((url) => url.pathname === "/board");
    return { provider, fetch, boardRequests };
  }
  const stationCards = (
    provider: ReturnType<typeof makeTestProvider>,
    context: Parameters<NonNullable<typeof provider.createStationsSource>>[0],
  ) =>
    Effect.runPromise(
      provider.createStationsSource!(context).fetchByIds({
        stationIds: ["loop-depot", "market"],
      }),
    );
  const times = (card: { arrivals: readonly { times: readonly number[] }[] }) =>
    card.arrivals.flatMap((group) => group.times).sort();

  const at = (stopId: string, position: number) => ({ theStop: { stopId, position } });
  // The plain board lists the arrival ending trip "a" and no departure for that bus.
  const hubBoard = (firstCalls: unknown) => (query: URLSearchParams) =>
    query.get("position") === "1"
      ? firstCalls
      : {
          ETAs: {
            [depot]: [
              boardRow("a", depot, 1, at(depot, 5)),
              boardRow("plain-id", depot, 8, { busId: 9, ...at(depot, 1) }),
            ],
          },
        };

  it("lists a bus gone quiet as delayed, without a time, until it is long silent", async () => {
    vi.useFakeTimers({ now });
    try {
      const quiet = { created: "2026-11-12 09:55:00", error: ["No valid GPS from the bus"] };
      let listed = [boardRow("a", market, 6, quiet), boardRow("b", market, 9, { busId: 9 })];
      const { provider, fetch } = setup(() => ({ ETAs: { [market]: listed } }));
      const source = provider.createStationsSource!({ fetch, now: Date.now });
      const read = async () => {
        const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["market"] }));
        return {
          stale: card!.arrivalsStale ?? false,
          times: times(card!),
          delayed: card!.arrivals.some((group) => group.hasDelayed),
        };
      };
      expect(await read()).toEqual({ stale: false, times: [now + 9 * 60_000], delayed: true });

      // Only the quiet bus is listed, which a frozen feed would look like too, so the card
      // warns and keeps the other bus's last time.
      vi.setSystemTime(now + 60_000);
      listed = [boardRow("a", market, 7, quiet)];
      expect(await read()).toEqual({ stale: true, times: [now + 9 * 60_000], delayed: true });

      // It is silent past the limit: the delayed call kept from before expires too.
      vi.setSystemTime(now + 7 * 60_000);
      listed = [boardRow("a", market, 8, { created: "2026-11-12 09:40:00" })];
      expect(await read()).toEqual({ stale: true, times: [now + 9 * 60_000], delayed: false });

      // A quiet bus the board flags is left out.
      vi.setSystemTime(now + 8 * 60_000);
      listed = [
        boardRow("c", market, 10, { created: "2026-11-12 10:02:00", busId: 10, outdated: 1 }),
        boardRow("d", market, 12, { created: "2026-11-12 10:08:00", busId: 11 }),
      ];
      expect(await read()).toEqual({ stale: false, times: [now + 12 * 60_000], delayed: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists a time its own countdown contradicts as scheduled, on both readers", async () => {
    // The bus counts down to now, while its time is the timetable's for a later trip.
    const later = { eta: "arriving", etaR: "0" };
    const board = {
      ETAs: {
        [market]: [
          boardRow("later", market, 90, later),
          boardRow("tracked", market, 71, { busId: 9, eta: "1h 11min ", etaR: "1h:11m" }),
        ],
      },
    };
    const { provider, fetch } = setup(board);
    const cards = await stationCards(provider, { fetch, now: () => now });
    expect(cards[1]!.arrivals[0]).toMatchObject({
      times: [now + 71 * 60_000, now + 90 * 60_000],
      timetabledTimes: [now + 90 * 60_000],
    });
    expect(decodePassioEtas(board, { pattern: "10" }, "America/Toronto", now)).toMatchObject([
      { tripId: "later", isRealtime: false, isTimetabled: true },
      { tripId: "tracked", isRealtime: true },
    ]);
  });

  it("lists a bus well ahead of the trip it names at that trip's timetable time", async () => {
    const minute = 60_000;
    const { provider, fetch } = setup(
      {
        ETAs: {
          [market]: [
            boardRow("early", market, 6, { busId: 1 }),
            boardRow("late", market, 7, { busId: 2 }),
            boardRow("unlisted", market, 8, { busId: 3 }),
          ],
          [depot]: [boardRow("early", depot, 1, { busId: 1 })],
        },
      },
      { maxEarlyMinutes: 10 },
    );
    const call = (tripId: string, stopId: string, minutes: number) => ({
      ...{ tripId, stopId, routeId: "10", stopSequence: 2, first: false, boardable: true },
      time: now + minutes * minute,
    });
    const [atDepot, atMarket] = await stationCards(provider, {
      fetch,
      now: () => now,
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: () =>
          Effect.succeed([
            call("early", market, 30),
            call("late", market, -40),
            call("early", depot, 25),
          ]),
      }),
    });
    expect(atMarket!.arrivals[0]).toMatchObject({
      times: [now + 7 * minute, now + 8 * minute, now + 30 * minute],
      timetabledTimes: [now + 30 * minute],
    });
    // A bus about to arrive is listed as it is.
    expect(times(atDepot!)).toEqual([now + minute]);
  });

  it("keeps the estimate of a bus whose named trip is hours away", async () => {
    const { provider, fetch } = setup(
      { ETAs: { [market]: [boardRow("evening", market, 20)] } },
      { maxEarlyMinutes: 10 },
    );
    const call = { tripId: "evening", stopId: market, routeId: "10", stopSequence: 2 };
    const [, atMarket] = await stationCards(provider, {
      fetch,
      now: () => now,
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: () =>
          Effect.succeed([{ ...call, first: false, boardable: true, time: now + 7 * 3_600_000 }]),
      }),
    });
    expect(times(atMarket!)).toEqual([now + 20 * 60_000]);
    expect(atMarket!.arrivals[0]!.timetabledTimes).toBeUndefined();
  });

  describe("a loop's first stop, listed under the trip that has left it", () => {
    const minute = 60_000;
    /** Departures at the depot, where trip "a" was due five minutes ago. */
    const depotTimes = async (
      {
        estimate,
        next,
        passed,
        signed = "a",
      }: { estimate: number; next: number[]; passed?: number; signed?: string },
      { fix, options = { untrackedTrips: "timetable" } }: { fix?: object; options?: object } = {},
    ) => {
      const { provider, fetch } = setup(
        {
          ETAs: {
            [depot]: [boardRow(signed, depot, estimate, at(depot, 1))],
            [market]: passed === undefined ? [] : [boardRow("a", market, passed, at(market, 4))],
          },
        },
        options,
      );
      const calls = [-65, -5, ...next].map((due) => ({
        ...{ tripId: due === -5 ? "a" : `trip${due}`, stopId: depot, routeId: "10" },
        ...{ stopSequence: 1, first: true, boardable: true, time: now + due * minute },
      }));
      const [card] = await stationCards(provider, {
        fetch: ((input) =>
          String(input).endsWith("/vehicles")
            ? Promise.resolve(
                new Response(
                  encodeFeed(
                    now / 1000,
                    fix
                      ? [
                          encodeSurfaceVehiclePositionEntity({
                            ...{ entityId: "8", vehicleId: "8", tripId: "a", routeId: "10" },
                            ...{ latitude: 43.8, longitude: -79.9, currentStopSequence: 4 },
                            ...{ timestampSec: now / 1000 - 20, ...fix },
                          }),
                        ]
                      : [],
                  ) as BodyInit,
                ),
              )
            : fetch(input)) as typeof globalThis.fetch,
        now: () => now,
        getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
          callsAt: () => Effect.succeed(calls),
        }),
      });
      return card!.arrivals.flatMap((group) =>
        group.times.map(
          (time) => `${group.timetabledTimes?.includes(time) ? "~" : ""}${(time - now) / minute}`,
        ),
      );
    };

    it("lists the timetable's next departure once the bus has left", async () => {
      const isGone = { estimate: 23, next: [40] };
      expect(await depotTimes({ ...isGone, passed: 1 })).toEqual(["~40"]);
      expect(await depotTimes(isGone, { fix: {} })).toEqual(["~40"]);
      // The board can sign the row with an older trip than the bus is on.
      expect(await depotTimes({ ...isGone, signed: "trip-65" }, { fix: {} })).toEqual(["~40"]);
      // A feed that lists no timetable of its own still names the bus's next departure.
      const options = { maxEarlyMinutes: 10 };
      expect(await depotTimes({ ...isGone, passed: 1 }, { options })).toEqual(["~40"]);
    });

    it("keeps the bus live for its next lap, in place of that departure", async () => {
      expect(await depotTimes({ estimate: 23, next: [20, 60], passed: 1 })).toEqual(["23", "~60"]);
      // It is too late for the same-bus reach, but no other bus is running that departure.
      expect(await depotTimes({ estimate: 23, next: [8, 60], passed: 1 })).toEqual(["23", "~60"]);
    });

    it("keeps a late bus that nothing shows to have left", async () => {
      const late = { estimate: 2, next: [40] };
      expect(await depotTimes({ ...late, passed: 6 })).toEqual(["2", "~40"]);
      const depotStation = schematic.stationIndex![0]!;
      const atStop = { latitude: depotStation.lat, longitude: depotStation.lon };
      expect(await depotTimes(late, { fix: atStop })).toEqual(["2", "~40"]);
      expect(await depotTimes(late, { fix: { currentStopSequence: 1 } })).toEqual(["2", "~40"]);
      const stale = { timestampSec: now / 1000 - 600 };
      expect(await depotTimes(late, { fix: stale })).toEqual(["2", "~40"]);
    });

    it("leaves the board alone where the agency declares no timetable for it", async () => {
      expect(
        await depotTimes({ estimate: 23, next: [40], passed: 1 }, { fix: {}, options: {} }),
      ).toEqual(["23"]);
    });
  });

  it("lists the departure of a bus dwelling where its loop ends and starts", async () => {
    const dwelling = [1, 5].map((position) => boardRow("a", depot, 0, at(depot, position)));
    const { provider, fetch } = setup({ ETAs: { [depot]: dwelling } });
    const [card] = await stationCards(provider, {
      fetch,
      now: () => now,
      getTripTerminals: () => Effect.succeed(new Map([["a", { stopId: depot, stopSequence: 5 }]])),
    });
    expect(times(card!)).toEqual([now + 30_000]);
  });

  it("marks a board incomplete when its only buses have no time", async () => {
    const card = async (row: object, options = {}) => {
      const { provider, fetch } = setup({ ETAs: { [market]: [row] } }, options);
      const [, read] = await stationCards(provider, { fetch, now: () => now });
      return [times(read!), read!.arrivalsStale ?? false];
    };
    const untimed = boardRow("a", market, 0, { eta: "--", etaR: "1" });
    expect(await card(untimed)).toEqual([[], true]);
    expect(await card({ ...untimed, OOS: 1 })).toEqual([[], false]);
    expect(await card(untimed, { untrackedTrips: "timetable" })).toEqual([[], false]);
  });

  it("leaves a long-silent bus out without keeping any earlier time", async () => {
    vi.useFakeTimers({ now });
    try {
      let listed = [boardRow("a", market, 6), boardRow("b", market, 9, { busId: 9 })];
      const { provider, fetch } = setup(() => ({ ETAs: { [market]: listed } }));
      const source = provider.createStationsSource!({ fetch, now: Date.now });
      const read = async () => {
        const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["market"] }));
        return [card!.arrivalsStale ?? false, times(card!)];
      };
      expect(await read()).toEqual([false, [now + 6 * 60_000, now + 9 * 60_000]]);

      // Bus 8 stops reporting and bus 9 leaves the board.
      vi.setSystemTime(now + 60_000);
      listed = [
        boardRow("a", market, 6, { created: "2026-11-12 09:00:00" }),
        boardRow("c", market, 12, { busId: 10 }),
      ];
      expect(await read()).toEqual([false, [now + 12 * 60_000]]);

      // Every listed bus is silent, as on a frozen feed: the card warns instead of emptying.
      vi.setSystemTime(now + 120_000);
      listed = [boardRow("c", market, 12, { busId: 10, created: "2026-11-12 09:00:00" })];
      expect(await read()).toEqual([true, [now + 12 * 60_000]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the plain departures when the first-call read fails", async () => {
    const { provider, fetch } = setup(hubBoard(new Response("busy", { status: 503 })), {
      readFirstCalls: true,
    });
    const read = await readStop(provider.createRealtimeSource!({ fetch, now: () => now }), depot);
    expect([read.partial, read.arrivals.map((call) => call.tripId)]).toEqual([
      true,
      ["a", "plain-id"],
    ]);
  });

  // One bus, listed at adjacent pattern positions; the market stop is position 3.
  const stackBoard = (
    positions: readonly number[],
    patch: (position: number) => object = () => ({}),
  ) => ({
    ETAs: Object.fromEntries(
      positions.map((position) => {
        const stopId = position === 3 ? market : `neighbour-${position}`;
        return [
          stopId,
          [boardRow("a", stopId, 6, { ...at(stopId, position), ...patch(position) })],
        ];
      }),
    ),
  });
  const readMarket = async (
    board: unknown,
    options: { collapseStackedCalls?: boolean } = { collapseStackedCalls: true },
  ) => {
    const { provider, fetch } = setup(board, options);
    const source = provider.createRealtimeSource!({
      fetch,
      now: () => now,
      getNetworkStopIds: () =>
        Effect.succeed([market, ...[1, 2, 4, 5].map((position) => `neighbour-${position}`)]),
    });
    return readStop(source, market);
  };

  it("keeps stacked calls unless the feed declares them placeholders", async () => {
    const read = await readMarket(stackBoard([2, 3]), {});
    expect(read.arrivals).toHaveLength(1);
  });

  it("reads the chunk holding a neighbour no card asked for, and marks a failed one partial", async () => {
    const { provider, fetch, boardRequests } = setup(
      (query: URLSearchParams) =>
        query.get("stopIds")!.includes(market)
          ? stackBoard([3])
          : new Response("busy", { status: 503 }),
      { collapseStackedCalls: true },
    );
    const crowd = Array.from({ length: 200 }, (_, index) => `a-neighbour-${index}`);
    const source = provider.createRealtimeSource!({
      fetch,
      now: () => now,
      getNetworkStopIds: () => Effect.succeed([...crowd, market]),
    });
    const read = await readStop(source, market);
    expect([read.arrivals.length, read.partial, boardRequests().length]).toEqual([1, true, 2]);
  });

  it("lets a station card see the stack head at a stop no card lists, asking the lookup once", async () => {
    const { provider, fetch } = setup(stackBoard([2, 3]), { collapseStackedCalls: true });
    const lookup = vi.fn(() => Effect.succeed([market, "neighbour-2"]));
    const context = { fetch, now: () => now, getNetworkStopIds: lookup };
    const first = await stationCards(provider, context);
    const second = await stationCards(provider, context);
    expect([...first, ...second].map((card) => times(card).length)).toEqual([0, 0, 0, 0]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("reports a board with no vehicles as an empty result", async () => {
    const board = { ETAs: { "0000": [{ eta: "no vehicles", routeId: "", busName: "" }] } };

    const { provider, fetch } = setup(board);
    const snapshot = await Effect.runPromise(
      provider.createRealtimeSource!({ fetch, now: () => now }).fetchRealtime(topology),
    );
    expect([snapshot.partial, snapshot.arrivals]).toEqual([undefined, []]);
  });

  const readStop = (
    source: ReturnType<NonNullable<ReturnType<typeof makeTestProvider>["createRealtimeSource"]>>,
    stopId: string,
  ) => Effect.runPromise(source.fetchRealtime(topology, { stopIds: new Set([stopId]) }));

  it.each([
    { name: "a challenge page", board: "<html></html>" },
    { name: "a response with no legible row", board: { ETAs: { [market]: [{ eta: "soon" }] } } },
  ])("fails a stop read on $name, so callers keep their last departures", async ({ board }) => {
    const { provider, fetch } = setup(board);
    const source = provider.createRealtimeSource!({ fetch, now: () => now });
    await expect(readStop(source, market)).rejects.toThrow(/Passio departure boards/);
  });

  it("keeps the legible rows of a board holding a malformed one", async () => {
    const { provider, fetch } = setup({
      ETAs: { [market]: [{ eta: "14 min", etaR: "14" }, boardRow("a", market, 6)] },
    });
    const read = await readStop(provider.createRealtimeSource!({ fetch, now: () => now }), market);
    expect([read.partial, read.arrivals.map((call) => call.tripId)]).toEqual([true, ["a"]]);
  });

  it("joins by the row's own route for a tenant without route groups", async () => {
    const { provider, fetch } = setup({
      ETAs: {
        [market]: [
          boardRow("a", market, 6, {
            routeGroupId: null,
            routeId: "10",
            etaR: null,
            theStop: { stopId: market, position: null },
          }),
        ],
      },
    });
    const read = await readStop(provider.createRealtimeSource!({ fetch, now: () => now }), market);
    expect(read.arrivals.map((call) => [call.tripId, call.routeId])).toEqual([["a", "10"]]);
  });

  describe("a board too full to list every departure", () => {
    const twoRoutes = {
      ...schematic,
      stationIndex: schematic.stationIndex.map((entry) => ({
        ...entry,
        departureRouteIds: ["10", "20"],
      })),
    };
    const call = (tripId: string, busId: number, routeGroupId: string, minutes: number) =>
      boardRow(tripId, depot, minutes, {
        busId,
        routeGroupId,
        ...at(depot, 1),
      });
    // Three rows of route 10 fill the depot's board; route 20's bus is left out.
    const listed = [call("a", 1, "10", 2), call("b", 2, "10", 4), call("c", 3, "10", 6)];
    const hub =
      (routeBoards: Record<string, unknown>, running = ["pattern-10", "pattern-20"]) =>
      (query: URLSearchParams) => {
        if (query.has("getRoutes"))
          return [
            { myid: "pattern-10", groupId: "10" },
            { myid: "pattern-20", groupId: "20" },
          ];
        if (query.has("getBuses")) return { buses: { a: running.map((routeId) => ({ routeId })) } };
        const route = query.get("routeId");
        return route ? routeBoards[route] : { ETAs: { [depot]: listed } };
      };
    const card = async (board: unknown) => {
      const { provider, fetch, boardRequests } = setup(board, {}, twoRoutes);
      const source = provider.createStationsSource!({ fetch, now: () => now });
      const read = () =>
        Effect.runPromise(source.fetchByIds({ stationIds: ["loop-depot"] })).then(
          ([station]) => station!,
        );
      const routesAsked = () =>
        boardRequests().flatMap((url) => url.searchParams.get("routeId") ?? []);
      return { read, routesAsked };
    };

    it("lists what each route's own board adds, never one call twice", async () => {
      const { read } = await card(
        hub({
          "pattern-10": {
            ETAs: {
              [depot]: [
                // The same calls, under a re-signed trip id and a re-estimated time.
                call("other-id", 1, "10", 3),
                call("b", 2, "10", 9),
                call("c", 3, "10", 6),
              ],
            },
          },
          "pattern-20": { ETAs: { [depot]: [call("d", 4, "20", 5)] } },
        }),
      );
      expect(times(await read())).toEqual(
        [2, 4, 5, 6].map((minutes) => now + minutes * 60000).sort(),
      );
    });

    it("asks for missing routes first, three a read, and the rest once those are cached", async () => {
      const routes = Array.from({ length: 9 }, (_, i) => String(20 + i));
      const many = {
        ...schematic,
        stationIndex: schematic.stationIndex.map((entry) => ({
          ...entry,
          departureRouteIds: ["10", ...routes],
        })),
      };
      const asked: string[] = [];
      let clock = now;
      const { provider, fetch } = setup(
        (query: URLSearchParams) => {
          if (query.has("getRoutes"))
            return ["10", ...routes].map((id) => ({ myid: `pattern-${id}`, groupId: id }));
          if (query.has("getBuses"))
            return { buses: { a: ["10", ...routes].map((id) => ({ routeId: `pattern-${id}` })) } };
          const route = query.get("routeId");
          if (!route) return { ETAs: { [depot]: listed } };
          asked.push(route.replace("pattern-", ""));
          return { ETAs: { [depot]: [] } };
        },
        {},
        many,
      );
      const source = provider.createRealtimeSource!({ fetch, now: () => clock });
      const manyRoutes = {
        ...topology,
        routes: ["10", ...routes].map((routeId) => ({ ...topology.routes[0]!, routeId })),
      };
      const readAll = () =>
        Effect.runPromise(source.fetchRealtime(manyRoutes, { stopIds: new Set([depot]) }));
      // Routes left for later leave the board's own listing as current as it was.
      expect((await readAll()).partial ?? false).toBe(false);
      expect(asked).toEqual(routes.slice(0, 3));
      clock += 30_000;
      await readAll();
      // The first three are cached, so the next three are asked for.
      expect(asked.slice(3)).toEqual(routes.slice(3, 6));
      // Another card's read this soon would add to the same burst.
      await readAll();
      expect(asked).toHaveLength(6);
    });

    it("asks only for routes a bus is on", async () => {
      const { read, routesAsked } = await card(
        hub({ "pattern-10": { ETAs: { [depot]: listed } } }, ["pattern-10"]),
      );
      await read();
      expect(routesAsked()).toEqual(["pattern-10"]);
    });

    it("marks the read a route board refused, and no later one while it waits", async () => {
      const { provider, fetch, boardRequests } = setup(
        hub({ "pattern-20": new Response("<html>Forbidden</html>", { status: 403 }) }),
        {},
        twoRoutes,
      );
      const source = provider.createRealtimeSource!({ fetch, now: () => now });
      const twoServed = {
        ...topology,
        routes: ["10", "20"].map((routeId) => ({ ...topology.routes[0]!, routeId })),
      };
      const readBoth = () =>
        Effect.runPromise(source.fetchRealtime(twoServed, { stopIds: new Set([depot]) }));
      const first = await readBoth();
      expect([first.partial ?? false, first.arrivals.length]).toEqual([true, 3]);
      const second = await readBoth();
      expect([second.partial ?? false, second.arrivals.length]).toEqual([false, 3]);
      expect(boardRequests().filter((url) => url.searchParams.has("routeId"))).toHaveLength(1);
    });

    it("adds nothing from a stale route row and leaves the read unmarked", async () => {
      const { provider, fetch } = setup(
        hub({
          "pattern-20": {
            ETAs: {
              [depot]: [
                boardRow("d", depot, 5, {
                  busId: 4,
                  routeGroupId: "20",
                  created: "2026-11-12 09:00:00",
                }),
              ],
            },
          },
          "pattern-10": { ETAs: { [depot]: listed } },
        }),
        {},
        twoRoutes,
      );
      const source = provider.createRealtimeSource!({ fetch, now: () => now });
      const read = await Effect.runPromise(
        source.fetchRealtime(
          {
            ...topology,
            routes: ["10", "20"].map((routeId) => ({ ...topology.routes[0]!, routeId })),
          },
          { stopIds: new Set([depot]) },
        ),
      );
      expect([read.partial ?? false, read.arrivals.length]).toEqual([false, 3]);
    });

    it("carries on from what another isolate asked, through the edge cache", async () => {
      const stored = new Map<string, Response>();
      vi.stubGlobal("caches", {
        default: {
          match: async (key: string) => stored.get(key)?.clone(),
          put: async (key: string, response: Response) => void stored.set(key, response.clone()),
          delete: async (key: string) => stored.delete(key),
        },
      });
      const routes = Array.from({ length: 6 }, (_, i) => String(20 + i));
      const asked: string[] = [];
      const fetch = async (input: string | URL | Request) => {
        const request = new Request(input);
        const query = new URL(request.url).searchParams;
        if (query.has("getRoutes"))
          return Response.json(routes.map((id) => ({ myid: `p${id}`, groupId: id })));
        if (query.has("getBuses"))
          return Response.json({ buses: { a: routes.map((id) => ({ routeId: `p${id}` })) } });
        const route = query.get("routeId");
        if (route) asked.push(route);
        return Response.json({ ETAs: { [depot]: route ? [] : listed } });
      };
      /** A module of its own, so nothing is remembered but what the edge holds. */
      const isolate = async (at: number) => {
        vi.resetModules();
        const source = await import("../../src/infrastructure/realtime/passio/passioSource");
        await source.fetchPassioBoardArrivals(
          {
            kind: "passio_boards",
            url: "https://boards-isolates.example.test/board",
            format: "json",
            userId: "77",
            timeZone: "America/Toronto",
          },
          {
            fetch,
            now: () => at,
            stopIds: new Set([depot]),
            routeIds: new Set(["10", ...routes]),
          },
        );
      };
      try {
        await isolate(now);
        await isolate(now + 32_000);
        expect(asked).toEqual(routes.map((id) => `p${id}`));
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    });

    it("asks nothing more for a board with room to spare", async () => {
      const { read, routesAsked } = await card({ ETAs: { [depot]: listed.slice(0, 2) } });
      expect(times(await read())).toHaveLength(2);
      expect(routesAsked()).toEqual([]);
    });
  });

  describe("a feed that reads each stop one route at a time", () => {
    const twoRoutes = {
      ...schematic,
      stationIndex: schematic.stationIndex.map((entry) => ({
        ...entry,
        departureRouteIds: ["10", "20"],
      })),
    };
    const answer = (routeBoard: (pattern: string) => unknown) => (query: URLSearchParams) => {
      if (query.has("getRoutes"))
        return [
          { myid: "pattern-10", groupId: "10" },
          { myid: "pattern-20", groupId: "20" },
        ];
      const route = query.get("routeId");
      // The plain board leaves the stop out altogether.
      return route ? routeBoard(route) : { ETAs: {} };
    };
    const card = async (board: unknown, drawing = twoRoutes) => {
      const { provider, fetch, boardRequests } = setup(board, { readPatternBoards: true }, drawing);
      const source = provider.createStationsSource!({ fetch, now: () => now });
      const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["loop-depot"] }));
      const asked = boardRequests()
        .filter((url) => url.searchParams.has("eta"))
        .map((url) => [url.searchParams.get("stopIds"), url.searchParams.get("routeId")]);
      return { station: station!, asked };
    };

    it("asks one board for each stop and route, and lists what only they hold", async () => {
      const { station, asked } = await card(
        answer((pattern) => ({
          ETAs: {
            [depot]:
              pattern === "pattern-10"
                ? [boardRow("a", depot, 2), { ...boardRow("s", depot, 3), solidEta: {} }]
                : [boardRow("b", depot, 7, { busId: 9, routeGroupId: "20" })],
          },
        })),
      );
      expect(asked).toEqual([
        [depot, "pattern-10"],
        [depot, "pattern-20"],
      ]);
      expect(times(station)).toEqual([now + 2 * 60_000, now + 7 * 60_000]);
      expect(station.arrivalsStale ?? false).toBe(false);
    });

    it("marks the card when a route's board is refused", async () => {
      const { station } = await card(
        answer((pattern) =>
          pattern === "pattern-10"
            ? { ETAs: { [depot]: [boardRow("a", depot, 2)] } }
            : new Response("busy", { status: 403 }),
        ),
      );
      expect([station.arrivalsStale, times(station)]).toEqual([true, [now + 2 * 60_000]]);
    });

    it("reads the plain board, marked, when a card has too many stops and routes", async () => {
      const busy = {
        ...schematic,
        stationIndex: schematic.stationIndex.map((entry) => ({
          ...entry,
          departureRouteIds: ["10", "20", "30", "40", "50", "60", "70"],
        })),
      };
      const { station, asked } = await card(
        () => ({ ETAs: { [depot]: [boardRow("a", depot, 2)] } }),
        busy,
      );
      expect(asked).toEqual([[`${depot},${market}`, null]]);
      expect(station.arrivalsStale).toBe(true);
    });
  });

  describe("a board split into small requests", () => {
    const stopsAsked = (urls: readonly URL[]) =>
      urls.map((url) => url.searchParams.get("stopIds")!.split(","));
    /** Answers every asked stop, after the reads already sent have been counted. */
    const slowBoard = () => {
      const seen = { inFlight: 0, most: 0 };
      const board = async (query: URLSearchParams) => {
        seen.most = Math.max(seen.most, ++seen.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        seen.inFlight--;
        const stops = query.get("stopIds")!.split(",");
        return { ETAs: Object.fromEntries(stops.map((id) => [id, [boardRow("a", id, 6)]])) };
      };
      return { seen, board };
    };
    const network = Array.from({ length: 400 }, (_, i) => `stop-${String(i).padStart(3, "0")}`);
    const networkSource = (
      provider: ReturnType<typeof makeTestProvider>,
      fetch: typeof globalThis.fetch,
    ) =>
      provider.createRealtimeSource!({
        fetch,
        now: () => now,
        getNetworkStopIds: () => Effect.succeed(network),
      });
    const readStops = (
      source: ReturnType<typeof networkSource>,
      stopIds: readonly string[],
      maxSubrequests?: number,
    ) =>
      Effect.runPromise(
        source.fetchRealtime(topology, { stopIds: new Set(stopIds), maxSubrequests }),
      );

    it("reads one card with one request that keeps all its stops together", async () => {
      const { board } = slowBoard();
      const drawing = {
        ...schematic,
        stationIndex: schematic.stationIndex.map((entry, index) => ({
          ...entry,
          // Sorted by id, the two cards' stops would interleave.
          departureStopIds: index === 0 ? ["bay-1", "bay-3"] : ["bay-2", "bay-4"],
        })),
      };
      const { provider, fetch, boardRequests } = setup(board, { stopsPerRequest: 3 }, drawing);
      const source = provider.createStationsSource!({ fetch, now: () => now });
      const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["market"] }));
      expect(times(card!)).not.toHaveLength(0);
      expect(stopsAsked(boardRequests())).toEqual([[market, "bay-2", "bay-4"]]);
    });

    it("sends nothing more once a request is refused", async () => {
      const { provider, fetch, boardRequests } = setup("<html></html>", { stopsPerRequest: 4 });
      const wanted = [0, 40, 80, 120, 160, 200].map((index) => network[index]!);
      const source = networkSource(provider, fetch);
      await expect(readStops(source, wanted)).rejects.toThrow(/Passio departure boards/);
      await expect(readStops(source, wanted)).rejects.toThrow();
      expect(boardRequests()).toHaveLength(3);
    });

    it("marks a read cut short by its request budget partial", async () => {
      const { board } = slowBoard();
      const { provider, fetch, boardRequests } = setup(board, { stopsPerRequest: 4 });
      const read = await readStops(networkSource(provider, fetch), [network[0]!, network[40]!], 1);
      expect([read.partial, read.arrivals.length, boardRequests().length]).toEqual([true, 1, 1]);
    });
  });

  it.each([{ name: "hides the stop behind a stacked call", positions: [2, 3], kept: 0 }])(
    "$name",
    async ({ positions, kept }) => {
      const read = await readMarket(stackBoard(positions));
      expect([read.arrivals.length, read.partial]).toEqual([kept, undefined]);
    },
  );
});
