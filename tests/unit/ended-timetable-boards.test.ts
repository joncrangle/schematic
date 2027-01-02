import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RealtimeSource } from "~/domain/surface/realtimeSource";
import type { SurfaceRoute } from "~/domain/surface/types";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createMemorySurfaceDataStore } from "~/infrastructure/storage/memorySurfaceDataStore";
import { createServerAgencyRuntime } from "~/services/AgencyRuntimeServer";
import {
  handleFetchNearbyTransit,
  handleFetchSavedTransit,
} from "~/services/surface/SurfaceServer";
import { makeLiveSurfaceTransitLayer } from "~/services/surface/SurfaceTransit";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
vi.mock("~/services/AlertIdentityServer", () => ({
  getAlertIdentityLookups: () => ({ hasTripIdentities: false }),
}));
vi.mock("~/generated/station-data.json", () => ({
  default: {
    agencies: {
      sample: { lastServiceDate: "20301231" },
      current: { lastServiceDate: "20310630" },
      undated: {},
    },
  },
}));

// Both agencies keep Toronto time, five hours behind UTC.
const AFTER_LAST_DAY = Date.parse("2031-01-01T15:00:00Z");
const LAST_NIGHT_0230 = Date.parse("2031-01-01T07:30:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AFTER_LAST_DAY);
});
afterEach(() => vi.useRealTimers());

const tripFeed: RealtimeFeedConfig = {
  kind: "trip_updates",
  url: "https://example.test/trips",
  format: "protobuf",
};
const stopFeed: RealtimeFeedConfig = {
  kind: "station_departures",
  url: "https://example.test/{stopId}",
  format: "json",
};
/** A network document agency takes its own path to the cards. */
const networkFeed: RealtimeFeedConfig = {
  kind: "ferry_sailing_boards",
  url: "https://example.test/{terminal}/{board}",
  format: "json",
  timeZone: "America/Toronto",
  terminals: { HUB: "platform-hub", MKT: "platform-market" },
  terminalNames: { HUB: "Hub", MKT: "Market" },
  legs: { "HUB>MKT": { routeId: "10", directionId: 1, headsign: "Market" } },
  boards: [
    { terminal: "HUB", board: "1", routeId: "10" },
    { terminal: "MKT", board: "1", routeId: "10" },
  ],
};

const tripsAt = (...stopIds: string[]) =>
  encodeFeed(
    Date.now() / 1000,
    stopIds.map((stopId) =>
      encodeSubwayTripUpdateEntity({
        entityId: `trip-${stopId}`,
        routeId: "10",
        stopId,
        arrivalTimeSec: Date.now() / 1000 + 300,
      }),
    ),
  ).slice();

async function stationBoards(
  feed: RealtimeFeedConfig,
  body: (url: string) => BodyInit,
  id = "sample",
) {
  const routeType = feed === networkFeed ? "ferry" : "bus";
  const schematic = makeStationSchematic(["Hub", "Market"], "10");
  const source = createServerAgencyRuntime(
    makeTestProvider(
      { id, modes: [routeType], stationService: { routeType }, realtime: { feeds: [feed] } },
      schematic,
    ),
    {
      fetch: async (input) => new Response(body(String(input))),
    },
  ).getStationsSource();
  const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub", "market"] }));
  return cards.map((card) => [card.arrivals.length > 0, card.arrivalsStale === true]);
}
const KNOWN_EMPTY = [false, false];
const UNKNOWN = [false, true];
const LISTED = [true, false];

describe("station boards after the stored timetable ends", () => {
  it.each([
    ["ended", "sample", AFTER_LAST_DAY, UNKNOWN],
    ["ended, with last night's trips still out", "sample", LAST_NIGHT_0230, KNOWN_EMPTY],
    ["still in effect", "current", AFTER_LAST_DAY, KNOWN_EMPTY],
    ["without service dates", "undated", AFTER_LAST_DAY, KNOWN_EMPTY],
    ["never recorded", "unrecorded", AFTER_LAST_DAY, KNOWN_EMPTY],
  ])("reads an empty stop answer with a timetable %s", async (_case, id, now, expected) => {
    vi.setSystemTime(now);
    expect(await stationBoards(stopFeed, () => "[]", id)).toEqual([expected, expected]);
  });

  it("trusts a trip feed that lists a bus somewhere, and no empty one", async () => {
    expect(await stationBoards(tripFeed, () => tripsAt("platform-hub"))).toEqual([
      LISTED,
      KNOWN_EMPTY,
    ]);
    expect(await stationBoards(tripFeed, () => tripsAt())).toEqual([UNKNOWN, UNKNOWN]);
  });

  it("marks only the empty board of a network document", async () => {
    const sailing = {
      dept: "HUB",
      dest: "MKT",
      scheduledDeparture: "2031-01-01 11:00:00",
      actualDepartureTs: null,
      status: "S",
      departureStatus: "On time",
    };
    const body = (url: string) =>
      JSON.stringify({
        arrivalDepartures: /hub/i.test(url) ? { "1": [sailing] } : {},
        cams: { "1": {} },
      });
    expect(await stationBoards(networkFeed, body)).toEqual([LISTED, UNKNOWN]);
  });
});

describe("route cards after the stored timetable ends", () => {
  const route: SurfaceRoute = {
    id: "10",
    shortName: "10",
    longName: "Main",
    routeType: "bus",
    color: "#123456",
    textColor: "#FFFFFF",
  };
  const stop = {
    id: "s-10",
    code: "s-10",
    name: "Main & First",
    lat: 43.5,
    lon: -79.5,
    wheelchair: 1,
    routes: ["10"],
  } as const;

  async function routeCards(agencyId: string, body: Uint8Array<ArrayBuffer>) {
    const realtime: RealtimeSource = createGenericGtfsRealtimeSource({
      agencyId,
      feeds: [tripFeed],
      fetch: async () => new Response(body),
      now: Date.now,
    });
    const context = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          makeLiveSurfaceTransitLayer(agencyId, {
            storeLayer: createMemorySurfaceDataStore({
              stops: [stop],
              shapes: [],
              routes: [route],
              routeStops: [],
            }),
            realtimeByAgencyId: new Map([[agencyId, realtime]]),
            snapshot: Effect.succeed({ agencyId, generatedAt: 0, freshness: "live", alerts: [] }),
          }),
        ),
      ),
    );
    const getContext = () => Promise.resolve(context);
    const cards = [
      ...(await handleFetchNearbyTransit(
        { agencyId, lat: stop.lat, lon: stop.lon, radius: 500 },
        getContext,
      )),
      ...(await handleFetchSavedTransit(
        { agencyId, favouriteRoutes: ["10"], favouriteStations: [] } as never,
        getContext,
      )),
    ];
    return cards.map((card) => [card.arrivals.length > 0, card.arrivalsStale === true]);
  }

  it.each([
    ["an empty feed", "sample", [], UNKNOWN],
    ["an empty feed and no recorded timetable end", "metro", [], KNOWN_EMPTY],
    ["a bus elsewhere", "sample", ["far-away"], KNOWN_EMPTY],
    ["a bus here", "sample", ["s-10"], LISTED],
  ])("reads nearby and saved routes with %s", async (_case, agencyId, stopIds, expected) => {
    expect(await routeCards(agencyId, tripsAt(...stopIds))).toEqual([expected, expected]);
  });
});
