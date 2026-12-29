import type { Schematic } from "~/agencies/types";

/** West, Hub and North on one line, with a branch from Hub to South. Drawn far from to scale. */
const stations = [
  { id: "west", x: 100, y: 300, lat: 43.7, lon: -79.5 },
  { id: "hub", x: 600, y: 300, lat: 43.7, lon: -79.48 },
  { id: "north", x: 700, y: 100, lat: 43.703, lon: -79.4 },
  { id: "south", x: 700, y: 500, lat: 43.697, lon: -79.4 },
];

export const branchedLineSchematic: Schematic = {
  viewBoxWidth: 800,
  viewBoxHeight: 600,
  lines: [
    {
      id: "fork",
      name: "Fork",
      color: "#111111",
      points: [
        { x: 100, y: 300 },
        { x: 600, y: 300 },
        { x: 700, y: 100 },
        { x: 600, y: 300 },
        { x: 700, y: 500 },
      ],
    },
  ],
  stations: stations.map(({ id, x, y }) => ({ id, name: id, x, y, lines: ["fork"] })),
  stationIndex: stations.map(({ id, lat, lon }) => ({
    id,
    schematicId: id,
    name: id,
    lat,
    lon,
    lines: ["fork"],
    platformIds: [`${id}-platform`],
  })),
  sequences: { fork: ["west", "hub", "north"] },
  branchSequences: { fork: [["hub", "south"]] },
  viewport: { bounds: { minX: 0, maxX: 800, minY: 0, maxY: 600 }, minZoom: 0.5, maxZoom: 8 },
  geoProjection: {
    refLonWest: -79.6,
    refLonEast: -79.1,
    refXWest: 0,
    refXEast: 800,
    refLatNorth: 43.9,
    refLatSouth: 43.5,
    refYNorth: 0,
    refYSouth: 600,
  },
};
