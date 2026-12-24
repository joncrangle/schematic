vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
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
import { queryClient } from "~/lib/queryClient";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import {
  createStationDeparturesGetter,
  handleDeparturesGet,
} from "~/services/StationDeparturesEndpoint";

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
  const getter = createStationDeparturesGetter(() => interchanges, async () => [], getFeedStations);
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
  const getter = createStationDeparturesGetter(() => dataset, getStations, getFeedStations, () => true);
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
