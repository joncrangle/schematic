import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { parseNextBusPredictions, parseNextBusVehicles } from "~/domain/nextbus/parseRealtime";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import {
  fetchNextBusRealtime,
  type NextBusRealtimeOptions,
} from "~/infrastructure/realtime/nextBusRealtimeSource";

const now = 1_900_000_000_000;
const topology: StaticSnapshot = {
  agencyId: "fictional",
  generatedAt: now,
  routes: [
    {
      routeId: "R1",
      shortName: "1",
      longName: "Route 1",
      color: "#000000",
      textColor: "#FFFFFF",
      routeType: "bus",
      polyline: "",
      directionId: 0,
      headsign: "North",
      stops: [
        { id: "S1", code: "S1", name: "One", lat: 1, lon: 1 },
        { id: "S2", code: "S2", name: "Two", lat: 2, lon: 2 },
      ],
    },
  ],
};
const feeds = [
  { kind: "nextbus", url: "https://fictional.example.test/feed", format: "json" },
] as const;
const options = (
  fetch: typeof globalThis.fetch,
  overrides: Partial<NextBusRealtimeOptions> = {},
): NextBusRealtimeOptions => ({
  agencyId: "fictional",
  feeds,
  fetch,
  now: () => now,
  topology,
  includeArrivals: true,
  includeVehicles: false,
  fetchOptions: { routeIds: new Set(["R1"]), stopIds: new Set(["S1", "S2"]) },
  ...overrides,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("NextBus public realtime", () => {
  it.each([
    { includeArrivals: false, includeVehicles: true },
    { includeArrivals: true, includeVehicles: false },
  ])("surfaces a total outage for %j", async (include) => {
    const fetch = vi.fn(async () => json({}, 503));
    await expect(Effect.runPromise(fetchNextBusRealtime(options(fetch, include)))).rejects.toThrow(
      /HTTP 503/,
    );
  });

  it("keeps successful per-stop arrivals when another stop fails", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("stopId=S1")
        ? json({ predictions: { prediction: { seconds: "30" } } })
        : json({}, 503),
    );
    const result = await Effect.runPromise(fetchNextBusRealtime(options(fetch)));
    expect(result.arrivals).toHaveLength(1);
    expect(result.arrivals[0]).toMatchObject({ stopId: "S1", predictedTime: now + 30_000 });
    expect(result.arrivalsAvailable).toBe(true);
  });

  it("asks in the publisher's tags and answers in static IDs", async () => {
    const asked: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      asked.push(new URL(String(input)).search);
      return json({ predictions: { prediction: { seconds: "30" } } });
    });
    const feed = { ...feeds[0], routeMap: { red: "R1" }, stopMap: { north: "S1" } };
    const result = await Effect.runPromise(fetchNextBusRealtime(options(fetch, { feeds: [feed] })));
    expect(asked).toEqual(["?command=predictions&s=north&r=red"]);
    expect(result.arrivals).toMatchObject([{ routeId: "R1", stopId: "S1" }]);
  });

  it("requires route or stop filters", async () => {
    await expect(
      Effect.runPromise(
        fetchNextBusRealtime(
          options(
            vi.fn(async () => json({})),
            {
              fetchOptions: undefined,
            },
          ),
        ),
      ),
    ).rejects.toThrow(/requires route or stop filters/);
  });
});

describe("NextBus station cards", () => {
  const read = async (
    fetch: typeof globalThis.fetch,
    stopMap: Record<string, string> | null = { north: "101", south: "102" },
  ) => {
    const source = createGenericStationsSource({
      agencyId: "fictional",
      routeType: "bus",
      now: () => now,
      stations: [
        {
          id: "hub",
          name: "Hub",
          lat: 1,
          lon: 1,
          lines: ["R1", "R2"],
          departureRouteIds: ["R1", "R2"],
          platformIds: ["101", "102"],
        },
      ],
      feeds: [{ ...feeds[0], ...(stopMap && { stopMap }) }],
      fetch,
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    return card!;
  };
  // A route refuses a stop it does not call at; that is an answer, not a lost read.
  const answer = (url: URL) =>
    url.searchParams.get("r") === "R2" && url.searchParams.get("s") === "south"
      ? json({ Error: { shouldRetry: "false", content: "stop is on none of the directions" } })
      : json({
          predictions: {
            direction: { title: "North", prediction: { seconds: "60", dirTag: "n" } },
          },
        });

  it("asks by the mapped tag and stays current when a route refuses one of the stops", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => answer(new URL(String(input))));
    const card = await read(fetch);
    expect(card.arrivals.map((row) => row.lineId).sort()).toEqual(["R1", "R2"]);
    expect(card.arrivalsStale).toBeUndefined();
  });

  it("asks every tag that shares a stop", async () => {
    const asked = new Set<string | null>();
    const fetch = vi.fn(async (input: string | URL | Request) => {
      asked.add(new URL(String(input)).searchParams.get("s"));
      return answer(new URL(String(input)));
    });
    await read(fetch, { north: "101", northbay: "101", south: "102" });
    expect([...asked].sort()).toEqual(["north", "northbay", "south"]);
  });

  it("reads every route at a stop from one request", async () => {
    const at = (seconds: string) => ({ prediction: { seconds, dirTag: "n" } });
    const fetch = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).searchParams.get("stopId") === "101"
        ? json({
            predictions: [
              { routeTag: "R1", direction: at("60") },
              { routeTag: "R2", direction: at("120") },
              { routeTag: "R3", direction: at("180") },
            ],
          })
        : json({ predictions: { routeTag: "R2", direction: at("600") } }),
    );
    const card = await read(fetch, null);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(card.arrivals.map((row) => [row.lineId, row.times])).toEqual([
      ["R1", [now + 60_000]],
      ["R2", [now + 120_000, now + 600_000]],
    ]);
  });

  it("marks the card stale when every pair is refused", async () => {
    const fetch = vi.fn(async () => json({ Error: { shouldRetry: "false", content: "unknown" } }));
    const card = await read(fetch);
    expect(card.arrivals).toEqual([]);
    expect(card.arrivalsStale).toBe(true);
  });

  it("marks the card stale when one request is lost", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      return url.searchParams.get("r") === "R1" ? json({}, 503) : answer(url);
    });
    const card = await read(fetch);
    expect(card.arrivals.map((row) => row.lineId)).toEqual(["R2"]);
    expect(card.arrivalsStale).toBe(true);
  });
});

describe("NextBus parser", () => {
  it("parses prediction times: negative seconds", () => {
    const result = parseNextBusPredictions(
      { predictions: { prediction: { seconds: "-1" } } },
      { routeId: "R1", stopId: "S1", now },
    );
    expect(result.map((item) => item.predictedTime)).toEqual([]);
  });

  it("parses predictions without a direction wrapper", () => {
    expect(
      parseNextBusPredictions(
        { predictions: { prediction: { seconds: "5", dirTag: "R1_1" } } },
        { routeId: "R1", stopId: "S1", now },
      ),
    ).toMatchObject([{ directionId: 1, predictedTime: now + 5_000 }]);
  });

  it("maps compass prediction titles to an inverted north-south feed order", () => {
    const result = parseNextBusPredictions(
      {
        predictions: {
          direction: [
            { tag: "fixture-route_N", title: "Northbound", prediction: { seconds: "5" } },
            { tag: "fixture-route_S", title: "Southbound", prediction: { seconds: "10" } },
          ],
        },
      },
      {
        routeId: "fixture-route",
        stopId: "fixture-stop",
        now,
        routeInterpretation: {
          directionInference: {
            routeOverrides: { "fixture-route": "north-south" },
            invertNorthSouth: true,
          },
        },
      },
    );

    expect(result.map(({ directionId }) => directionId)).toEqual([1, 0]);
  });

  it.each([{ lat: "43", lon: "NaN" }])(
    "drops non-finite vehicle coordinates: %j",
    (coordinates) => {
      expect(
        parseNextBusVehicles({ vehicle: { id: "bad", ...coordinates } }, { routeId: "R1", now }),
      ).toEqual([]);
    },
  );

  it("throws on an in-band API error", () => {
    expect(() =>
      parseNextBusPredictions(
        { Error: { content: "maintenance" } },
        { routeId: "R1", stopId: "S1", now },
      ),
    ).toThrow(/maintenance/);
  });
});
