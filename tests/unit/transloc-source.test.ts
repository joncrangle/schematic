import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { RouteTerminal } from "~/domain/surface/boarding";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import type { StaticSnapshot } from "~/domain/surface/topologySource";

const now = 1_800_000_000_000;
const topology: StaticSnapshot = { agencyId: "sample", routes: [], generatedAt: now };
const feed = {
  kind: "transloc" as const,
  format: "json" as const,
  url: "https://sample.test/Services/JSONPRelay.svc",
  idPrefix: "TL-",
  routeIds: ["7"],
};
const board = [
  {
    RouteId: 7,
    StopId: 12,
    Times: [
      { EstimateTime: `/Date(${now + 60_000})/`, VehicleId: 4, IsDeparted: false },
      { EstimateTime: `/Date(${now + 90_000})/`, VehicleId: 0 },
      { EstimateTime: null, VehicleId: null },
      { EstimateTime: `/Date(${now + 120_000})/`, VehicleId: 5, IsDeparted: true },
    ],
  },
];
const vehicle = {
  VehicleID: 4,
  RouteID: 7,
  Latitude: 60,
  Longitude: -135,
  Heading: 90,
  GroundSpeed: 3,
  TimeStamp: `/Date(${now + 21600_000}-0600)/`,
  Seconds: 10,
  IsOnRoute: true,
};
let sequence = 0;
function source(
  arrivals: unknown = board,
  vehicles: unknown = [vehicle],
  stopIdField: "StopId" | "RouteStopId" = "StopId",
) {
  return createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [{ ...feed, stopIdField, url: `${feed.url}/${++sequence}` }],
    now: () => now,
    fetch: (async (input) =>
      Response.json(
        String(input).includes("GetMapVehiclePoints") ? vehicles : arrivals,
      )) as typeof fetch,
  });
}
describe("TransLoc realtime", () => {
  it("keeps an empty off-hours board live", async () => {
    expect(await Effect.runPromise(source([], []).fetchRealtime(topology))).toMatchObject({
      arrivals: [],
      vehicles: [],
      partial: false,
    });
  });
  it("rejects malformed documents rather than reporting no service", async () => {
    await expect(Effect.runPromise(source({}, {}).fetchRealtime(topology))).rejects.toThrow();
  });
  it("keeps the readable departures beside a bad row, and fails when none can be read", async () => {
    const badTime = { ...board[0], Times: [{ EstimateTime: "soon", VehicleId: 6 }] };
    expect(
      await Effect.runPromise(source([{}, badTime, ...board]).fetchRealtime(topology)),
    ).toMatchObject({ partial: true, arrivals: [{ stopId: "TL-12", vehicleId: "4" }] });
    await expect(
      Effect.runPromise(source([{}, badTime], {}).fetchRealtime(topology)),
    ).rejects.toThrow();
  });
  it("marks a failed departure feed partial while keeping vehicles", async () => {
    expect(await Effect.runPromise(source({}).fetchRealtime(topology))).toMatchObject({
      partial: true,
      vehicles: [{ vehicleId: "4" }],
    });
  });
  it("retains departures when vehicle decoding fails", async () => {
    expect(
      await Effect.runPromise(source(board, [{ ...vehicle, Seconds: -1 }]).fetchRealtime(topology)),
    ).toMatchObject({ partial: true, arrivals: [{ stopId: "TL-12" }], vehicles: [] });
  });
});

it("lists the timetable's call in place of an estimate past the feed's limit", async () => {
  const { fetchTranslocArrivals } =
    await import("~/infrastructure/realtime/transloc/translocSource");
  const call = { tripId: "t1", routeId: "TL-7", stopId: "TL-12", stopSequence: 1 };
  const { arrivals } = await fetchTranslocArrivals(
    { ...feed, url: `${feed.url}/limit`, liveWithinMinutes: 5 },
    {
      agencyId: "sample",
      now: () => now,
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: () =>
          Effect.succeed([{ ...call, time: now + 900_000, first: false, boardable: true }]),
      }),
      fetch: (async () =>
        Response.json([
          { ...board[0], Times: [{ EstimateTime: `/Date(${now + 600_000})/`, VehicleId: 4 }] },
        ])) as typeof fetch,
    },
  );
  expect(arrivals).toMatchObject([{ predictedTime: now + 900_000, isRealtime: false }]);
});

it("keeps a bus running late past the limit live", async () => {
  const { fetchTranslocArrivals } =
    await import("~/infrastructure/realtime/transloc/translocSource");
  const minutes = (count: number) => now + count * 60_000;
  const call = { tripId: "t1", routeId: "TL-7", stopId: "TL-12", stopSequence: 1 };
  const { arrivals } = await fetchTranslocArrivals(
    { ...feed, url: `${feed.url}/late`, liveWithinMinutes: 30 },
    {
      agencyId: "sample",
      now: () => now,
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        // Its call has passed, so the next one can't be what it is running to.
        callsAt: () =>
          Effect.succeed(
            [-10, 110].map((at) => ({
              ...call,
              time: minutes(at),
              first: false,
              boardable: true,
            })),
          ),
      }),
      fetch: (async () =>
        Response.json([
          { ...board[0], Times: [{ EstimateTime: `/Date(${minutes(45)})/`, VehicleId: 4 }] },
        ])) as typeof fetch,
    },
  );
  expect(arrivals.map((row) => [row.predictedTime, row.isRealtime])).toEqual([[minutes(45), true]]);
});

it("serves live platform departures through the station port and marks failed refreshes stale", async () => {
  const { vi } = await import("vitest");
  vi.useFakeTimers();
  vi.setSystemTime(now);
  let fail = false;
  const source = createGenericStationsSource({
    agencyId: "sample",
    routeType: "bus",
    now: () => Date.now(),
    feeds: [{ ...feed, url: `${feed.url}/station-board` }],
    routeLineMap: { "TL-7": "loop" },
    lineMetadata: [{ id: "loop", name: "Town Loop", color: "#123456" }],
    stations: [
      {
        id: "hub",
        name: "Hub",
        lat: 60,
        lon: -135,
        lines: ["loop"],
        platformIds: ["TL-12"],
        departureRouteIds: ["TL-7"],
      },
    ],
    fetch: (async () => {
      if (fail) throw new Error("offline");
      return Response.json(board);
    }) as typeof fetch,
  });
  try {
    const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    expect(station.lineIds).toEqual(["loop"]);
    expect(station.arrivals).toMatchObject([{ times: [now + 60_000] }]);
    fail = true;
    vi.setSystemTime(now + 31_000);
    const [stale] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    expect(stale.arrivalsStale).toBe(true);
    expect(stale.arrivals).toMatchObject([{ times: [now + 60_000] }]);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects an opted-in board whose vehicle estimates have all expired before stop filtering", async () => {
  const { fetchTranslocArrivals } =
    await import("~/infrastructure/realtime/transloc/translocSource");
  const options = {
    agencyId: "sample",
    now: () => now,
    fetch: (async () =>
      Response.json([
        { ...board[0], Times: [{ EstimateTime: `/Date(${now - 1})/`, VehicleId: 4 }] },
      ])) as typeof fetch,
  };
  await expect(
    fetchTranslocArrivals(
      { ...feed, url: feed.url + "/expired-check", emptyArrivals: "error" },
      options,
    ),
  ).rejects.toThrow("live estimates unavailable");
  const filtered = await fetchTranslocArrivals(
    { ...feed, url: feed.url + "/filtered-check", emptyArrivals: "error" },
    {
      ...options,
      stopIds: new Set(["other"]),
      fetch: (async () => Response.json(board)) as typeof fetch,
    },
  );
  expect(filtered).toEqual({ arrivals: [], partial: false });
});

it("keeps a vehicle on an undeclared route on a route-scoped read, with no route", async () => {
  const extra = { RouteID: 99 };

  const result = await Effect.runPromise(
    source(board, [{ ...vehicle, ...extra }]).fetchRealtime(topology, {
      routeIds: new Set(["TL-7"]),
    }),
  );
  expect(result.vehicles).toMatchObject([{ vehicleId: "4", routeId: "" }]);
});

it.each([
  ["ends elsewhere", { stopId: "TL-90" }, "→ Far Mall"],
  ["comes back near its start", { stopId: "TL-90", isCircuit: true }, "Loop"],
  ["last calls here", {}, "→ Hub"],
  ["calls here twice, the last time to end", { callsAtEnd: 2 }, ""],
] satisfies [string, Partial<RouteTerminal>, string][])(
  "names a bus whose route %s",
  async (_name, end, label) => {
    const station = createGenericStationsSource({
      agencyId: "sample",
      routeType: "bus",
      now: () => now,
      feeds: [{ ...feed, url: `${feed.url}/${++sequence}` }],
      stations: [
        { id: "hub", name: "Hub", lat: 60, lon: -135, lines: ["TL-7"], platformIds: ["TL-12"] },
      ],
      getRouteTerminals: () =>
        Effect.succeed(
          new Map([
            ["TL-7", { stopId: "TL-12", stopSequence: 9, callsAtEnd: 1, isCircuit: false, ...end }],
          ]),
        ),
      getStopNames: () => Effect.succeed(new Map([["TL-90", "Far Mall"]])),
      fetch: (async () => Response.json(board)) as typeof fetch,
    });
    const [card] = await Effect.runPromise(station.fetchByIds({ stationIds: ["hub"] }));
    expect(card!.arrivals).toMatchObject([{ label, times: [now + 60_000] }]);
  },
);
