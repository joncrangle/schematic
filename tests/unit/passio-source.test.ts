import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { encodeFeed, encodeSurfaceVehiclePositionEntity } from "../helpers/gtfs-rt-binary";
import {
  decodePassioEtas,
  createPassioRealtimeSource,
  fetchPassioArrivals,
} from "../../src/infrastructure/realtime/passio/passioSource";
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
  it.each([
    { error: ["No valid GPS"] },
    { outdated: 1 },
    { created: "2026-11-12 08:00:00" },
    { OOS: 1 },
  ])("excludes unusable GPS estimates %j", (patch) => {
    expect(
      decodePassioEtas(
        { ETAs: { s: [{ ...row, ...patch }] } },
        { pattern: "1" },
        "America/Chicago",
        now,
      ),
    ).toEqual([]);
  });
  it("fails an incomplete board", () => {
    expect(() => decodePassioEtas({ solidETAfailed: true }, {}, "America/Chicago", now)).toThrow();
  });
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
  it("requests the current stop board across trip patterns and deduplicates responses", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const query = new URL(String(url));
      return new Response(
        JSON.stringify(
          query.searchParams.has("routeId")
            ? { ETAs: { s: [{ solidEta: {} }] } }
            : { ETAs: { s: [row, row] } },
        ),
      );
    });
    const result = await fetchPassioArrivals(feed, {
      fetch,
      now: () => now,
      stopIds: new Set(["s"]),
    });
    expect(result).toMatchObject({ partial: false, arrivals: [{ routeId: "1", stopId: "s" }] });
    expect(result.arrivals).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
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

  it("fills every station card from one request, keeping each time the board prints", async () => {
    const { provider, fetch, boardRequests } = setup({
      ETAs: {
        [depot]: [
          boardRow("d", depot, 0, { etaUtc: now / 1000 - 5, etaR: 0 }),
          boardRow("a", depot, 4, { error: ["dwell 4 min"] }),
          boardRow("b", depot, 1, { etaR: "", eta: "--", error: ["route configuration issue"] }),
          boardRow("c", depot, 2, { routeGroupId: "99" }),
        ],
        [market]: [boardRow("a", market, 6)],
      },
    });
    const cards = await stationCards(provider, { fetch, now: () => now });
    expect(cards.map((card) => [card.stationName, times(card), card.arrivalsStale])).toEqual([
      ["Loop Depot", [now + 30000, now + 240000], undefined],
      ["Market", [now + 360000], undefined],
    ]);
    expect(boardRequests().map((url) => url.searchParams.get("stopIds"))).toEqual([
      `${depot},${market}`,
    ]);
  });

  it("keeps a loop departure from its first call and drops the arrival ending a trip", async () => {
    const { provider, fetch } = setup({
      ETAs: {
        [depot]: [
          boardRow("a", depot, 3, { theStop: { stopId: depot, position: 1 } }),
          boardRow("b", depot, 2, { theStop: { stopId: depot, position: 5 } }),
        ],
      },
    });
    const end = { stopId: depot, stopSequence: 5 };
    const [card] = await stationCards(provider, {
      fetch,
      now: () => now,
      getTripTerminals: () =>
        Effect.succeed(
          new Map([
            ["a", end],
            ["b", end],
          ]),
        ),
    });
    expect(times(card!)).toEqual([now + 180000]);
  });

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

  it("adds the departures a first-call read lists, replacing the plain row for one call", async () => {
    const { provider, fetch, boardRequests } = setup(
      hubBoard({
        ETAs: {
          [depot]: [
            boardRow("b", depot, 3, at(depot, 1)),
            boardRow("other-id", depot, 9, { busId: 9, ...at(depot, 1) }),
          ],
        },
      }),
      { readFirstCalls: true },
    );
    const [card] = await stationCards(provider, {
      fetch,
      now: () => now,
      getTripTerminals: () => Effect.succeed(new Map([["a", { stopId: depot, stopSequence: 5 }]])),
    });
    expect([times(card!), card!.arrivalsStale]).toEqual([[now + 180000, now + 540000], undefined]);
    expect(boardRequests().map((url) => url.searchParams.get("position"))).toEqual([null, "1"]);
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

  it.each([
    { name: "hides the stop behind a stacked call", positions: [2, 3], kept: 0 },
    { name: "hides every stop in a longer stack but the first", positions: [1, 2, 3], kept: 0 },
    { name: "keeps the first call of a stack", positions: [3, 4, 5], kept: 1 },
    { name: "keeps a time shared across a gap", positions: [1, 3], kept: 1 },
  ])("$name", async ({ positions, kept }) => {
    const read = await readMarket(stackBoard(positions));
    expect([read.arrivals.length, read.partial]).toEqual([kept, undefined]);
  });

  it("keeps a call whose neighbour is more than two seconds apart", async () => {
    const read = await readMarket(
      stackBoard([2, 3], (position) => (position === 2 ? { etaUtc: now / 1000 + 6 * 60 - 5 } : {})),
    );
    expect(read.arrivals).toHaveLength(1);
  });

  it("keeps a call that another bus's time matches", async () => {
    const board = stackBoard([2, 3], (position) => (position === 2 ? { busId: 9 } : {}));
    expect((await readMarket(board)).arrivals).toHaveLength(1);
  });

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

  it("still fills station cards when the seeded stop lookup fails, showing the stack", async () => {
    const { provider, fetch } = setup(stackBoard([2, 3]), { collapseStackedCalls: true });
    const cards = await stationCards(provider, {
      fetch,
      now: () => now,
      getNetworkStopIds: () => Effect.fail(new Error("store unavailable")),
    });
    expect(cards.map((card) => [card.stationName, times(card).length])).toEqual([
      ["Loop Depot", 0],
      ["Market", 1],
    ]);
  });

  it("serves network arrivals from the board and vehicles from the GTFS-RT feed", async () => {
    const { provider, fetch, boardRequests } = setup({
      ETAs: {
        [market]: [boardRow("a", market, 6), boardRow("c", market, 2, { routeGroupId: "99" })],
      },
    });
    const source = provider.createRealtimeSource!({ fetch, now: () => now });
    const tracking = await Effect.runPromise(
      source.fetchRealtime(topology, { vehiclesOnly: true, routeIds: new Set(["10"]) }),
    );
    expect(boardRequests()).toHaveLength(0);
    const network = await Effect.runPromise(source.fetchRealtime(topology));
    expect(tracking.vehicles.map((vehicle) => vehicle.vehicleId)).toEqual(["8"]);
    expect(network.partial).toBeUndefined();
    expect(network.arrivals).toMatchObject([
      { routeId: "10", stopId: market, tripId: "a", predictedTime: now + 360000 },
    ]);
  });

  it.each([
    {
      name: "a board with no vehicles as an empty result",
      board: { ETAs: { "0000": [{ eta: "no vehicles", routeId: "", busName: "" }] } },
      partial: undefined,
    },
    {
      name: "an old observation as a partial read",
      board: { ETAs: { [market]: [boardRow("a", market, 6, { created: "2026-11-12 09:00:00" })] } },
      partial: true,
    },
  ])("reports $name", async ({ board, partial }) => {
    const { provider, fetch } = setup(board);
    const snapshot = await Effect.runPromise(
      provider.createRealtimeSource!({ fetch, now: () => now }).fetchRealtime(topology),
    );
    expect([snapshot.partial, snapshot.arrivals]).toEqual([partial, []]);
  });

  const readStop = (
    source: ReturnType<NonNullable<ReturnType<typeof makeTestProvider>["createRealtimeSource"]>>,
    stopId: string,
  ) => Effect.runPromise(source.fetchRealtime(topology, { stopIds: new Set([stopId]) }));

  it.each([
    { name: "a challenge page", board: "<html></html>" },
    { name: "an error status", board: new Response("busy", { status: 503 }) },
    { name: "a response with no legible row", board: { ETAs: { [market]: [{ eta: "soon" }] } } },
  ])("fails a stop read on $name, so callers keep their last departures", async ({ board }) => {
    const { provider, fetch } = setup(board);
    const source = provider.createRealtimeSource!({ fetch, now: () => now });
    await expect(readStop(source, market)).rejects.toThrow(/Passio departure boards/);
  });

  it("leaves a board that answered with a challenge page alone for one poll", async () => {
    const { provider, fetch, boardRequests } = setup("<html></html>");
    let clock = now;
    const source = provider.createRealtimeSource!({ fetch, now: () => clock });
    await expect(readStop(source, market)).rejects.toThrow();
    await expect(readStop(source, depot)).rejects.toThrow();
    expect(boardRequests()).toHaveLength(1);
    clock += 31000;
    await expect(readStop(source, market)).rejects.toThrow();
    expect(boardRequests()).toHaveLength(2);
  });

  it("shares one board request between reads of different stops", async () => {
    const { provider, fetch, boardRequests } = setup({
      ETAs: { [depot]: [boardRow("a", depot, 4)], [market]: [boardRow("a", market, 6)] },
    });
    const source = provider.createRealtimeSource!({
      fetch,
      now: () => now,
      getNetworkStopIds: () => Effect.succeed([market, depot]),
    });
    const first = await readStop(source, depot);
    const second = await readStop(source, market);
    expect([first, second].map((read) => read.arrivals.map((call) => call.stopId))).toEqual([
      [depot],
      [market],
    ]);
    expect(boardRequests().map((url) => url.searchParams.get("stopIds"))).toEqual([
      `${depot},${market}`,
    ]);
  });

  it("keeps the legible rows of a board holding a malformed one", async () => {
    const { provider, fetch } = setup({
      ETAs: { [market]: [{ eta: "14 min", etaR: "14" }, boardRow("a", market, 6)] },
    });
    const read = await readStop(provider.createRealtimeSource!({ fetch, now: () => now }), market);
    expect([read.partial, read.arrivals.map((call) => call.tripId)]).toEqual([true, ["a"]]);
  });

  it("joins a negatively signed board trip to its static trip", async () => {
    const { provider, fetch } = setup({ ETAs: { [market]: [boardRow("-41", market, 6)] } });
    const read = await readStop(provider.createRealtimeSource!({ fetch, now: () => now }), market);
    expect(read.arrivals.map((call) => call.tripId)).toEqual(["41"]);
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

    it("reads only the chunks holding the asked stops, a few at a time", async () => {
      const { seen, board } = slowBoard();
      const { provider, fetch, boardRequests } = setup(board, { stopsPerRequest: 4 });
      const wanted = [0, 40, 80, 120, 160].map((index) => network[index]!);
      const read = await readStops(networkSource(provider, fetch), wanted);
      expect(read.arrivals.map((call) => call.stopId)).toEqual(wanted);
      expect(read.partial).toBeUndefined();
      expect(boardRequests()).toHaveLength(5);
      expect(seen.most).toBe(3);
    });

    it("takes larger chunks for a read of the whole network, so it never bursts", async () => {
      const { board } = slowBoard();
      const { provider, fetch, boardRequests } = setup(board, { stopsPerRequest: 4 });
      const read = await readStops(networkSource(provider, fetch), network);
      expect(read.arrivals).toHaveLength(network.length);
      expect(boardRequests().length).toBeLessThanOrEqual(8);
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

  it("rejects trip predictions declared beside the board", () => {
    expect(() =>
      makeTestProvider({
        realtime: {
          feeds: [
            { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
            {
              kind: "passio_boards",
              url: "https://example.test/board",
              format: "json",
              userId: "77",
              timeZone: "America/Toronto",
            },
          ],
        },
      }),
    ).toThrow(/passio_boards/);
  });
});
