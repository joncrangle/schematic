import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

const now = 1_700_000_000_000;
const feeds = [
  { kind: "trip_updates" as const, url: "https://example.test/trips", format: "protobuf" as const },
];

const tripFeed = (routeIds: readonly string[]) =>
  encodeFeed(
    now / 1000,
    routeIds.map((routeId, index) =>
      encodeSubwayTripUpdateEntity({
        entityId: `trip-${index}`,
        tripId: `trip-${index}`,
        routeId,
        stopId: "platform",
        arrivalTimeSec: now / 1000 + (index + 1) * 30,
      }),
    ),
  );

async function board(options: {
  readonly line: string;
  readonly running: readonly string[];
  readonly routeLineMap: Readonly<Record<string, string>>;
  readonly seeded?: Readonly<Record<string, string>>;
  readonly routeShortNames?: Readonly<Record<string, string>>;
  readonly namesFail?: boolean;
}) {
  const source = createGenericStationsSource({
    agencyId: "harbour",
    routeType: "bus",
    now: () => now,
    stations: [
      {
        id: "quay",
        name: "Quay",
        lat: 43.7,
        lon: -79.4,
        lines: [options.line],
        platformIds: ["platform"],
      },
    ],
    feeds,
    routeLineMap: options.routeLineMap,
    routeShortNames: options.routeShortNames,
    getRouteNames: () =>
      options.namesFail
        ? Effect.fail("offline")
        : Effect.succeed(new Map(Object.entries(options.seeded ?? {}))),
    fetch: vi.fn(async () => new Response(new Uint8Array(tripFeed(options.running)))),
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["quay"] }));
  return card!.arrivals.map(({ lineId, routeNumber, times }) => ({ lineId, routeNumber, times }));
}

describe("public numbers on a shared line", () => {
  it("gives each number its own row and keeps every departure and the corridor line", async () => {
    // Thirty seconds apart: one merged row would have dropped the second bus as a duplicate.
    expect(
      await board({
        line: "901",
        running: ["901", "902"],
        routeLineMap: { "902": "901" },
        seeded: { "901": "901", "902": "902" },
      }),
    ).toEqual([
      { lineId: "901", routeNumber: "901", times: [now + 30_000] },
      { lineId: "901", routeNumber: "902", times: [now + 60_000] },
    ]);
  });

  it.each<{
    readonly case: string;
    readonly line: string;
    readonly routeLineMap: Readonly<Record<string, string>>;
    readonly routeShortNames?: Readonly<Record<string, string>>;
    readonly seeded: Readonly<Record<string, string>>;
    readonly running: string;
    readonly expected: string;
  }>([
    {
      case: "a pair label",
      line: "40-45",
      routeLineMap: { "40": "40-45", "45": "40-45" },
      seeded: { "40": "40", "45": "45" },
      running: "45",
      expected: "45",
    },
    {
      case: "lettered branches",
      line: "8",
      routeLineMap: { "8A": "8", "8B": "8" },
      seeded: { "8A": "8A", "8B": "8B" },
      running: "8B",
      expected: "8B",
    },
    {
      case: "internal ids with published numbers",
      line: "11-16",
      routeLineMap: { "4782": "11-16", "4787": "11-16" },
      seeded: { "4782": "11", "4787": "16" },
      running: "4787",
      expected: "16",
    },
    {
      case: "a feed id that names a number the topology keys by",
      line: "750",
      routeLineMap: { "feed:a": "750", "feed:b": "750", "751": "750" },
      routeShortNames: { "feed:b": "751" },
      seeded: { "750": "750", "751": "751" },
      running: "feed:b",
      expected: "751",
    },
  ])("names $case", async ({ line, running, expected, ...options }) => {
    expect(await board({ ...options, line, running: [running] })).toEqual([
      expect.objectContaining({ lineId: line, routeNumber: expected }),
    ]);
  });

  it.each<{
    readonly case: string;
    readonly line: string;
    readonly routeLineMap: Readonly<Record<string, string>>;
    readonly seeded: Readonly<Record<string, string>>;
    readonly running: string;
  }>([
    {
      case: "one internal id behind one public number",
      line: "10",
      routeLineMap: { "5829": "10" },
      seeded: { "5829": "5829" },
      running: "5829",
    },
    {
      case: "internal ids the feed publishes no short name for",
      line: "NE",
      routeLineMap: { "40751": "NE", "88": "NE" },
      seeded: { "40751": "40751", "88": "88" },
      running: "40751",
    },
  ])("keeps the line's own label for $case", async ({ line, running, ...options }) => {
    const [row, ...rest] = await board({ ...options, line, running: [running] });
    expect(rest).toEqual([]);
    expect(row).toEqual({ lineId: undefined, routeNumber: undefined, times: [now + 30_000] });
  });

  it("still lists the departures when route names cannot be read", async () => {
    const rows = await board({
      line: "901",
      running: ["902"],
      routeLineMap: { "902": "901" },
      namesFail: true,
    });
    expect(rows.map((row) => row.times)).toEqual([[now + 30_000]]);
  });
});

describe("route cards on a shared line", () => {
  const route = (routeId: string) => ({
    routeId,
    shortName: routeId,
    longName: "",
    color: "#000000",
    textColor: "#FFFFFF",
    routeType: "bus" as const,
    polyline: "",
    directionId: 0 as const,
    headsign: "",
    stops: [],
  });

  it.each([
    { case: "the whole catalog", routes: ["901", "902"], catalogRouteIds: undefined },
    { case: "one requested route", routes: ["901"], catalogRouteIds: new Set(["901", "902"]) },
  ])("keeps a seeded route's buses on its own card with $case", async (topology) => {
    const source = createGenericGtfsRealtimeSource({
      agencyId: "harbour",
      feeds: [
        ...feeds,
        { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
      ],
      fetch: vi.fn(async () => new Response(new Uint8Array(tripFeed(["902", "feed:902"])))),
      routeLineMap: { "902": "901", "feed:902": "901" },
      routeShortNames: { "feed:902": "902" },
    });
    const snapshot = await Effect.runPromise(
      source.fetchRealtime({
        agencyId: "harbour",
        generatedAt: now,
        routes: topology.routes.map(route),
        catalogRouteIds: topology.catalogRouteIds,
      }),
    );
    expect(snapshot.arrivals.map((arrival) => arrival.routeId)).toEqual(["902", "902"]);
  });
});
