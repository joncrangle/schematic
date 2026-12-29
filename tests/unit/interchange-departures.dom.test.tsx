vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import * as Effect from "effect/Effect";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup } from "@solidjs/testing-library";
const interchanges = [
  {
    id: "campus",
    endpoints: [
      { agencyId: "local", stationId: "campus", stationName: "Campus" },
      { agencyId: "regional", stationName: "Campus", feedStopIds: ["boarding"] },
    ],
  },
];
import { resolveStationEndpoints } from "~/hooks/useStationDepartures";
import { logger } from "~/infrastructure/logging/logger";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { queryClient } from "~/lib/queryClient";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import {
  createStationDeparturesGetter,
  handleDeparturesGet,
} from "~/services/StationDeparturesEndpoint";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

// The departures pipeline loads these on demand. Warm them once so the first
// rendered interaction below is not timed against cold module transforms,
// which exceed `findBy*`'s 1s default under CPU load (#678).
beforeAll(async () => {
  await Promise.all([
    import("~/services/StationsClient"),
    import("~/infrastructure/realtime/genericStationsSource"),
    import("~/infrastructure/realtime/trackedTrips"),
  ]);
}, 30_000);

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("rejects unregistered interchange target interchange:unknown without looking up arbitrary feed stops", async () => {
  const getFeedStations = vi.fn(async () => []);
  const getter = createStationDeparturesGetter(
    () => interchanges,
    async () => [],
    getFeedStations,
  );
  const response = await handleDeparturesGet("regional", "interchange:unknown", getter);
  expect(response.status).toBe(404);
  expect(getFeedStations).not.toHaveBeenCalled();
});

it("combines overlapping boarding stops once and replaces the same station's canonical board", async () => {
  const dataset = [
    {
      id: "rail",
      endpoints: [
        { agencyId: "local", stationId: "campus", stationName: "Campus" },
        { agencyId: "regional", stationId: "central", stationName: "Central" },
      ],
    },
    {
      id: "east",
      endpoints: [
        {
          agencyId: "local",
          stationId: "campus",
          stationName: "Campus",
          feedStopIds: ["rail", "bus"],
        },
        { agencyId: "regional", stationName: "Forecourt", feedStopIds: ["east", "shared"] },
      ],
    },
    {
      id: "west",
      endpoints: [
        {
          agencyId: "local",
          stationId: "campus",
          stationName: "Campus",
          feedStopIds: ["rail", "bus"],
        },
        { agencyId: "regional", stationName: "Forecourt", feedStopIds: ["shared", "west"] },
        // A second boarding place in the same hub, sharing no stop with the first.
        { agencyId: "regional", stationName: "Kerb", feedStopIds: ["kerb"] },
      ],
    },
  ];
  const sections = resolveStationEndpoints("local", "campus", dataset, () => true);
  expect(sections.map(({ agencyId, stationName }) => [agencyId, stationName])).toEqual([
    ["local", "Campus"],
    ["regional", "Central"],
    ["regional", "Forecourt"],
  ]);
  const getStations = vi.fn(async () => []);
  const getFeedStations = vi.fn(
    async (_input: Parameters<typeof fetchFeedStationDepartures>[0]) => [],
  );
  const getter = createStationDeparturesGetter(
    () => dataset,
    getStations,
    getFeedStations,
    () => true,
  );
  for (const section of sections) await getter(section);
  expect(getStations).toHaveBeenCalledExactlyOnceWith({
    agencyId: "regional",
    stationIds: ["central"],
  });
  expect(getFeedStations).toHaveBeenCalledTimes(2);
  expect(getFeedStations.mock.calls.map(([input]) => [input.agencyId, input.stopIds])).toEqual([
    ["local", ["rail", "bus"]],
    ["regional", ["east", "shared", "west", "kerb"]],
  ]);
});

it("answers from the stops it finds when a hub lists one the database lacks", async () => {
  const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
  const now = 1_800_000_000_000;
  const feed = encodeFeed(now / 1000, [
    encodeSubwayTripUpdateEntity({
      entityId: "1",
      tripId: "trip-1",
      routeId: "7",
      stopId: "kept",
      arrivalTimeSec: now / 1000 + 300,
    }),
  ]);
  const route = { shortName: "7", longName: "Seven", color: "123456", textColor: "FFFFFF" };
  const stop = { id: "kept", name: "Bay", lat: 43.5, lon: -79.5, wheelchair: 1 as const };
  const hubs = [
    ["partial", ["kept", "gone"]],
    ["lost", ["gone", "gone-2"]],
  ].map(([id, feedStopIds]) => ({
    id: id as string,
    endpoints: [
      { agencyId: "regional", stationName: "Bay", feedStopIds: feedStopIds as string[] },
      { agencyId: "local", stationName: "Bay" },
    ],
  }));
  const getter = createStationDeparturesGetter(
    () => hubs,
    async () => [],
    (input) =>
      Effect.runPromise(
        fetchFeedStationDepartures(input, {
          provider: makeTestProvider({
            realtime: {
              feeds: [{ kind: "trip_updates", url: "https://feed.test/", format: "protobuf" }],
            },
          }),
          store: buildDataStoreService({
            stops: [{ ...stop, routes: ["7"] }],
            routes: [{ ...route, id: "7", routeType: "bus" }],
            shapes: [],
            routeStops: [],
          }),
          identities: {
            hasTripIdentities: false,
            getRoutesForTrips: () => Effect.succeed(new Map()),
          },
          fetch: async () => new Response(feed.slice()),
          now: () => now,
        }),
      ),
  );
  const get = (hub: string) => handleDeparturesGet("regional", hub, getter);

  // The second hub is one a deploy has since removed.
  for (const hub of ["interchange:partial", 'interchanges:["partial","retired"]']) {
    const response = await get(hub);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([
      { boardIncomplete: true, arrivals: [{ times: [now + 300_000] }] },
    ]);
  }
  expect(errors.mock.calls.map(([, details]) => details)).toEqual([
    { agencyId: "regional", hub: "interchange:partial", stops: ["gone"] },
  ]);
  expect((await get("interchange:lost")).status).toBe(503);
  errors.mockRestore();
});
