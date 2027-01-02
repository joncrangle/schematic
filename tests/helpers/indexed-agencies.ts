/** Fictional agencies for the nightly refresh of seed-written manifest indexes. */
import type { AgencyManifestConfig } from "~/agencies/types";
import { makeStationSchematic, makeTestManifest } from "./agency-fixtures";

export const STOPS = ["A", "B", "C", "D", "E", "F"];

export const indexed = { id: "indexed", topology: "https://vendor.test/indexed" };
export const plain = { id: "plain" };
export const boards = { id: "boards" };

const feeds = (id: string, extra = {}) => ({
  source: "seed" as const,
  feeds: [
    { name: id, url: `https://example.test/${id}.zip`, cacheFileName: `${id}.zip`, ...extra },
  ],
});
export const manifests: Record<string, AgencyManifestConfig> = {
  // Its stop and line lookups come from the vendor, beside the static feed.
  [indexed.id]: makeTestManifest({
    id: indexed.id,
    modes: ["bus"],
    stationService: { routeType: "bus" },
    alerts: undefined,
    staticTopology: feeds(indexed.id),
    realtime: {
      feeds: [
        {
          kind: "cadavl_swiv",
          url: indexed.topology,
          format: "json",
          timeZone: "America/Toronto",
          stopMap: Object.fromEntries(STOPS.map((stop) => [stop, `old-${stop}`])),
          lineMap: { "1": "R" },
        },
      ],
    },
  }),
  [plain.id]: makeTestManifest({
    id: plain.id,
    modes: ["bus", "ferry"],
    stationService: { routeType: "bus" },
    alerts: undefined,
    staticTopology: feeds(plain.id),
  }),
  [boards.id]: makeTestManifest({
    id: boards.id,
    modes: ["bus"],
    stationService: { routeType: "bus" },
    alerts: undefined,
    staticTopology: feeds(boards.id, {
      url: "https://example.test/{station}/{board}?from={from}&to={to}",
      stationTimetables: {
        stations: ["A"],
        cityRegions: ["ON"],
        timeZone: "America/Toronto",
      },
    }),
    realtime: {
      feeds: [
        {
          kind: "station_timetables",
          url: "https://example.test/{station}/{board}?from={from}&to={to}",
          format: "json",
          cityRegions: ["ON"],
          lookbackHours: 23,
          lookaheadHours: 12,
          directions: {},
          routeStations: {},
        },
      ],
    },
  }),
};
export const schematic = () => {
  const base = makeStationSchematic(
    STOPS.map((stop) => `Stop ${stop}`),
    "R",
  );
  return {
    ...base,
    stationIndex: base.stationIndex!.map((station, index) => ({
      ...station,
      id: STOPS[index]!,
      platformIds: [STOPS[index]!],
    })),
  };
};
