import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { decodeMappedStationDepartures } from "~/infrastructure/realtime/mappedStationDepartures";
import {
  concatBuffers,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
} from "../helpers/gtfs-rt-binary";

const now = Date.parse("2026-10-28T21:00:00Z");
const feed: RealtimeFeedConfig = {
  kind: "station_departures",
  format: "json",
  url: "https://sample.test/stops/{stopId}.json",
  pollIntervalSeconds: 60,
  requestsPerMinute: 2,
  responseMapping: {
    routesPath: "board.routes",
    routeIdField: "route.key",
    departuresField: "calls",
    timeField: "estimated",
    scheduledTimeField: "scheduled",
    timeZone: "America/Chicago",
    directionField: "variant",
    directionPattern: "^[^-]+-([01])-",
    headsignField: "destination",
    cancelledField: "cancelled",
    realtimePresenceField: "bus.key",
  },
};
const call = {
  variant: "A1-1-E",
  trip: 123,
  estimated: "2026-10-28T16:05:00",
  scheduled: "2026-10-28T16:03:00",
  destination: "East Hub",
  cancelled: "false",
  bus: { key: 4 },
};
const topology = {
  agencyId: "sample",
  generatedAt: now,
  routes: [
    {
      routeId: "A1",
      shortName: "A1",
      longName: "Trunk",
      color: "000000",
      textColor: "FFFFFF",
      routeType: "bus" as const,
      polyline: "",
      directionId: 0,
      headsign: "East",
      stops: [
        { id: "s1", name: "Hub", lat: 40, lon: -90 },
        { id: "s2", name: "Next", lat: 40.1, lon: -90 },
      ],
    },
  ],
};
it("keeps a call whose marker names no tracked vehicle, but not as live", () => {
  const { realtimePresenceField: _, ...mapping } = feed.responseMapping!;
  const calls = [call, { ...call, trip: 124, bus: { key: "block_2-206_schedBasedVehicle" } }];
  const arrivals = decodeMappedStationDepartures(
    { board: { routes: [{ route: { key: "A1" }, calls }] } },
    "s1",
    { ...mapping, realtimeMarkerField: "bus.key", untrackedPattern: "(_schedBasedVehicle)$" },
    undefined,
    now,
  );
  expect(arrivals.map((arrival) => arrival.isRealtime)).toEqual([true, false]);
  expect(arrivals.map((arrival) => arrival.isTimetabled)).toEqual([undefined, true]);
});

it("reads a marker stated as true or false", () => {
  const { realtimePresenceField: _, ...mapping } = feed.responseMapping!;
  const calls = [true, false].map((tracked) => ({ ...call, tracked }));
  const arrivals = decodeMappedStationDepartures(
    { board: { routes: [{ route: { key: "A1" }, calls }] } },
    "s1",
    { ...mapping, realtimeMarkerField: "tracked", untrackedPattern: "^(false)$" },
    undefined,
    now,
  );
  expect(arrivals.map(({ isRealtime, isTimetabled }) => [isRealtime, isTimetabled])).toEqual([
    [true, undefined],
    [false, true],
  ]);
});

it("skips an untracked countdown that states no reading time, but fails a live one", () => {
  const row = { route: "A1", countdown: 90, updated: "2026-10-28T16:00:00" };
  const decode = (calls: unknown[]) =>
    decodeMappedStationDepartures(
      calls,
      "s1",
      {
        routesPath: "$",
        departuresField: "$",
        routeIdField: "route",
        timeField: "countdown",
        timeFormat: "countdown-seconds",
        updatedAtField: "updated",
        timeZone: "America/Chicago",
        realtimeMarkerField: "source",
        untrackedPattern: "^(scheduled)$",
      },
      undefined,
      Date.parse("2026-10-28T21:00:30Z"),
    ).map(({ isRealtime, isTimetabled }) => [isRealtime, isTimetabled]);
  const rows = [
    { ...row, source: "realtime" },
    { ...row, source: "scheduled" },
    { ...row, source: "", updated: null },
  ];
  expect(decode(rows)).toEqual([
    [true, undefined],
    [false, true],
  ]);
  expect(() => decode([{ ...row, source: "realtime", updated: null }])).toThrow(
    "Departure timestamp",
  );
});

function makeSource(calls: unknown[] = [call]) {
  const fetcher = vi.fn(async (_url: RequestInfo | URL) =>
    Response.json({ board: { routes: [{ route: { key: "A1" }, calls }] } }),
  );
  return {
    fetcher,
    source: createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [feed],
      fetch: fetcher,
      now: () => now,
    }),
  };
}
it("reports truncated fan-out as partial and rejects malformed reads", async () => {
  const { source } = makeSource();
  const result = await Effect.runPromise(
    source.fetchRealtime(topology, { stopIds: new Set(["s1", "s2"]), maxSubrequests: 1 }),
  );
  expect(result.partial).toBe(true);
  const bad = makeSource([{ ...call, estimated: "not a timestamp" }]);
  await expect(
    Effect.runPromise(bad.source.fetchRealtime(topology, { stopIds: new Set(["s1"]) })),
  ).rejects.toThrow();
});

it("serves flat countdown boards across midnight and refuses stale live estimates", async () => {
  const clock = Date.parse("2026-11-10T03:29:30Z");
  let timestamp = "2026-11-09T23:59:30.123";
  const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Referer")).toBe("https://sample.test/board");
    return Response.json([
      {
        route: "A1",
        updated: timestamp,
        countdown: 90,
        live: true,
        delay: 30,
        trip: "run",
        sequence: 4,
      },
      { route: "A1", updated: timestamp, countdown: 180, live: false },
    ]);
  });
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    now: () => clock,
    fetch: fetcher,
    feeds: [
      {
        kind: "station_departures",
        format: "json",
        url: "https://sample.test/{stopId}",
        headers: { Referer: "https://sample.test/board" },
        responseMapping: {
          routesPath: "$",
          departuresField: "$",
          routeIdField: "route",
          timeField: "countdown",
          timeFormat: "countdown-seconds",
          updatedAtField: "updated",
          timeZone: "America/St_Johns",
          maxAgeSeconds: 120,
          realtimeField: "live",
          realtimeOnly: true,
          delaySecondsField: "delay",
          tripIdField: "trip",
          stopSequenceField: "sequence",
        },
      },
    ],
  });
  const result = await Effect.runPromise(
    source.fetchRealtime(topology, { stopIds: new Set(["s1"]) }),
  );
  expect(result.arrivals).toEqual([
    expect.objectContaining({
      predictedTime: Date.parse("2026-11-10T03:31:00Z"),
      tripId: "run",
      stopSequence: 4,
      delaySeconds: 30,
    }),
  ]);
  timestamp = "2026-11-09T23:50:00";
  const staleSource = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    now: () => clock,
    fetch: async (input, init) => fetcher(input, init),
    feeds: [
      {
        ...feed,
        headers: { Referer: "https://sample.test/board" },
        responseMapping: {
          routesPath: "$",
          departuresField: "$",
          routeIdField: "route",
          timeField: "countdown",
          timeFormat: "countdown-seconds",
          updatedAtField: "updated",
          timeZone: "America/St_Johns",
          maxAgeSeconds: 120,
          realtimeField: "live",
          realtimeOnly: true,
        },
      },
    ],
  });
  await expect(
    Effect.runPromise(staleSource.fetchRealtime(topology, { stopIds: new Set(["s1"]) })),
  ).rejects.toThrow();
});

it("reads stop-code boards in the operator's date and excludes scheduled or arrival-only calls", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL) =>
    Response.json([
      {
        route: { id: "A1", direction: "1" },
        arrivalsOnly: false,
        calls: [
          { at: "2026-10-28T21:05:00Z", live: true },
          { at: "2026-10-28T21:10:00Z", live: false },
        ],
      },
      {
        route: { id: "A1", direction: "0" },
        arrivalsOnly: true,
        calls: [{ at: "2026-10-28T21:15:00Z", live: true }],
      },
    ]),
  );
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    now: () => now,
    fetch: fetcher,
    feeds: [
      {
        kind: "station_departures",
        format: "json",
        url: "https://board.test/{stopId}?date={date}",
        requestStopIdPattern: "^s(.+)$",
        dateTimezone: "America/Chicago",
        responseMapping: {
          routesPath: "$",
          routeIdField: "route.id",
          directionField: "route.direction",
          departuresField: "calls",
          timeField: "at",
          realtimeField: "live",
          realtimeOnly: true,
          terminalField: "arrivalsOnly",
        },
      },
    ],
  });
  const result = await Effect.runPromise(
    source.fetchRealtime(topology, { stopIds: new Set(["s1"]) }),
  );
  expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://board.test/1?date=20261028");
  expect(result.arrivals).toEqual([
    expect.objectContaining({ directionId: 1, isRealtime: true, predictedTime: now + 300000 }),
  ]);
});

it("reads numeric live flags and extended local departure times across midnight", async () => {
  const midnight = Date.parse("2026-11-12T05:10:00Z");
  const fetcher = vi.fn(async () =>
    Response.json([
      { route: "A1", at: "24:15:00", scheduled: "24:13:00", live: "1", arrivalOnly: "0" },
      { route: "A1", at: "00:20:00", scheduled: "00:20:00", live: "0", arrivalOnly: "0" },
      { route: "A1", at: "00:25:00", scheduled: "00:25:00", live: "1", arrivalOnly: "1" },
    ]),
  );
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    now: () => midnight,
    fetch: fetcher,
    feeds: [
      {
        kind: "station_departures",
        format: "json",
        url: "https://board.test/{stopId}",
        responseMapping: {
          routesPath: "$",
          routeIdField: "route",
          departuresField: "$",
          timeField: "at",
          scheduledTimeField: "scheduled",
          timeFormat: "local-time",
          timeZone: "America/Toronto",
          realtimeField: "live",
          realtimeOnly: true,
          terminalField: "arrivalOnly",
        },
      },
    ],
  });
  const result = await Effect.runPromise(
    source.fetchRealtime(topology, { stopIds: new Set(["s1"]) }),
  );
  expect(result.arrivals).toEqual([
    expect.objectContaining({
      isRealtime: true,
      predictedTime: midnight + 300000,
      delaySeconds: 120,
    }),
  ]);
});

it("reads a board asked for by name that lists through trains under the line they came from", async () => {
  const row = {
    path: "N",
    depart_time: "2026-10-28 16:05:00.000",
    sched: "2026-10-28 16:04:00.000",
  };
  const answer = {
    "Hub Departures: October 28, 2026, 4:00 pm": [
      {
        Northbound: [
          { ...row, id: "own", line: "Trunk Line", to: "East", status: "On Time", next: "Next" },
          { ...row, id: "through", line: "Coast Line", to: "East", status: "7 min", next: null },
          {
            ...row,
            id: "elsewhere",
            line: "Coast Line",
            to: "Uptown",
            status: "On Time",
            next: "N",
          },
          { ...row, id: "beside", line: "Side Line", to: "West", status: "On Time", next: "N" },
          { ...row, id: "unnamed", line: null, to: "Elsewhere", status: "Boarding", next: null },
          { ...row, id: "cancelled", line: "Trunk Line", to: "East", status: "999 min" },
        ],
      },
      { Southbound: [] },
    ],
  };
  const fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).endsWith("Hub%20TC") ? Response.json(answer) : new Response("", { status: 400 }),
  );
  const source = createGenericGtfsRealtimeSource({
    agencyId: "named-board",
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => now,
    feeds: [
      {
        kind: "station_departures",
        format: "json",
        url: "https://named.test/board?station={stopId}",
        requestStopNames: { s1: "Hub TC", s9: "Hub TC" },
        responseMapping: {
          keyedGroups: true,
          routesPath: "$",
          departuresField: "$",
          routeIdField: "line",
          routeFallbackFields: ["to"],
          routeAliases: { "Trunk Line": "A1", "Coast Line": "C3", "Side Line": "S9", East: "A1" },
          directionField: "path",
          tripIdField: "id",
          headsignField: "to",
          timeField: "depart_time",
          scheduledTimeField: "sched",
          timeZone: "America/Chicago",
          delayStatus: { field: "status", cancelledMinutes: 999 },
          realtimeMarkerField: "next",
        },
      },
    ],
  });
  const [trunk] = topology.routes;
  const shared = {
    ...topology,
    routes: [trunk, { ...trunk, routeId: "S9", stops: [{ ...trunk.stops[0], id: "s9" }] }],
  };
  const read = (stopId: string) =>
    Effect.runPromise(source.fetchRealtime(shared, { stopIds: new Set([stopId]) }));
  const { arrivals } = await read("s1");
  const due = Date.parse("2026-10-28T21:05:00Z");
  expect(arrivals).toMatchObject([
    { tripId: "own", routeId: "A1", predictedTime: due, delaySeconds: 60, isRealtime: true },
    { tripId: "through", routeId: "A1", predictedTime: due + 420_000, isRealtime: false },
    { tripId: "elsewhere", routeId: "A1", headsign: "Uptown", predictedTime: due },
    { tripId: "unnamed", routeId: "A1", predictedTime: due },
  ]);
  expect(arrivals).toHaveLength(4);
  // The other stop on the same board lists its own train, and any that neither stop's line names.
  const { arrivals: beside } = await read("s9");
  expect(beside.map(({ tripId }) => tripId)).toEqual(["elsewhere", "beside", "unnamed"]);
});

it("reads a batch by its status code, and marks trips that end here as arrivals", async () => {
  const row = (stop: string, sign: string, at: string, over = {}) => {
    const board = { station: "Hub", platform: `Service toward ${sign}`, scheduled: "0" };
    return { line: "A1", stop, sign, at: `2026-10-28T${at}`, direction: "5", ...board, ...over };
  };
  const rows = [
    row("s1", "East Hub", "16:05:00"),
    row("s1", "East Hub", "16:15:00", { scheduled: "1" }),
    row("s1", "Hub", "16:07:00"),
    row("s1", "Hub Park", "16:09:00", { platform: "Hub (Arrival)" }),
  ];
  const read = async (body: unknown) => {
    const source = createGenericGtfsRealtimeSource({
      agencyId: "sample",
      now: () => now,
      fetch: vi.fn(async () => Response.json(body)),
      feeds: [
        {
          kind: "station_departures",
          format: "json",
          url: "https://board.test/calls?ids={stopId}",
          stopBatch: {
            maxStops: 4,
            stopField: "stop",
            completeWhen: { path: "board.code", value: "0" },
          },
          responseMapping: {
            routesPath: "board.calls",
            departuresField: "$",
            routeIdField: "line",
            headsignField: "sign",
            timeField: "at",
            timeZone: "America/Chicago",
            directionField: "direction",
            directionAliases: { "1": 0, "5": 1 },
            realtimeMarkerField: "scheduled",
            untrackedPattern: "^(1)$",
            terminalField: "platform",
            terminalPattern: "(Arrival)\\)$",
            terminalStationField: "station",
          },
        },
      ],
    });
    return Effect.runPromise(source.fetchRealtime(topology, { stopIds: new Set(["s1", "s2"]) }));
  };
  const { arrivals, partial } = await read({ board: { code: "0", calls: rows } });
  expect(partial).toBe(false);
  expect(arrivals.map((call) => [call.headsign, call.isRealtime, call.isTerminalCall])).toEqual([
    ["East Hub", true, undefined],
    ["East Hub", false, undefined],
    ["Hub", true, true],
    ["Hub Park", true, true],
  ]);
  // A quiet board leaves its list out; a refusal does too, and only the code tells them apart.
  expect(await read({ board: { code: "0" } })).toMatchObject({ arrivals: [], partial: false });
  await expect(read({ board: { code: "102" } })).rejects.toThrow();
});

it("reads vehicles beside stop boards only when a rider tracks a route", async () => {
  const position = encodeMessage(2, concatBuffers(encodeFloat(1, 40), encodeFloat(2, -90)));
  const vehicle = concatBuffers(
    encodeMessage(1, encodeString(5, "A1")),
    position,
    encodeMessage(8, encodeString(1, "v1")),
  );
  const feedMessage = concatBuffers(
    encodeFeedHeader(now / 1000),
    encodeMessage(2, concatBuffers(encodeString(1, "e1"), encodeMessage(4, vehicle))),
  );
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    String(input).endsWith("/vehicles")
      ? new Response(feedMessage.slice())
      : Response.json({ board: { routes: [{ route: { key: "A1" }, calls: [call] }] } }),
  );
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [
      feed,
      { kind: "vehicle_positions", format: "protobuf", url: "https://sample.test/vehicles" },
    ],
    fetch: fetcher,
    now: () => now,
  });
  const read = (options: object) => Effect.runPromise(source.fetchRealtime(topology, options));
  const requested = () => fetcher.mock.calls.map(([input]) => String(input));

  expect((await read({ stopIds: new Set(["s1"]) })).arrivals).toHaveLength(1);
  expect(requested()).toEqual(["https://sample.test/stops/s1.json"]);

  const tracked = await read({ vehiclesOnly: true, routeIds: new Set(["A1"]) });
  expect(tracked.vehicles).toEqual([expect.objectContaining({ vehicleId: "v1", routeId: "A1" })]);
  expect(requested()).toEqual([
    "https://sample.test/stops/s1.json",
    "https://sample.test/vehicles",
  ]);
});
