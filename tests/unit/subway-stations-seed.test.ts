import { describe, expect, it } from "vitest";
import type { Schematic } from "~/agencies/types";
import {
  assertStopIdOverrides,
  buildSubwayStationIndex,
  mergeStationIndex,
  parseGtfsStopRows,
} from "../../scripts/lib/subway-stations";
import { compileStationIndexArtifact } from "../../scripts/seed";

const genericSubwaySchematic: Schematic = {
  viewBoxWidth: 100,
  viewBoxHeight: 100,
  lines: [
    { id: "1", name: "Fixture Line 1", color: "#111111", points: [{ x: 10, y: 10 }] },
    { id: "2", name: "Fixture Line 2", color: "#222222", points: [{ x: 20, y: 20 }] },
    { id: "4", name: "Fixture Line 4", color: "#444444", points: [{ x: 40, y: 40 }] },
    { id: "5", name: "Fixture Line 5", color: "#555555", points: [{ x: 50, y: 50 }] },
  ],
  stations: [
    { id: "bloor-yonge", name: "Bloor-Yonge", x: 10, y: 10, lines: ["1", "2"] },
    { id: "tmu", name: "TMU", x: 20, y: 20, lines: ["1"] },
    { id: "mount-dennis", name: "Mount Dennis", x: 30, y: 30, lines: ["5"] },
  ],
  sequences: {
    "1": ["bloor-yonge", "tmu"],
    "2": ["bloor-yonge"],
    "4": [],
    "5": ["mount-dennis"],
  },
  stationAliases: {
    DUNDAS: "tmu",
  },
  viewport: {
    bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 },
    minZoom: 0.5,
    maxZoom: 4,
  },
  geoProjection: {
    refLonWest: -80,
    refLonEast: -79,
    refXWest: 0,
    refXEast: 100,
    refLatNorth: 44,
    refLatSouth: 43,
    refYNorth: 0,
    refYSouth: 100,
  },
};

const terminalFixtureSchematic: Schematic = {
  viewBoxWidth: 100,
  viewBoxHeight: 100,
  lines: [
    {
      id: "fixture-line",
      name: "Fixture Line",
      color: "#000000",
      points: [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
      ],
    },
  ],
  stations: [
    {
      id: "fixture-terminal",
      name: "Fixture Terminal",
      x: 10,
      y: 10,
      lines: ["fixture-line"],
      terminal: true,
    },
  ],
  sequences: { "fixture-line": ["fixture-terminal"] },
  stationAliases: {
    "FIXTURE TERMINAL": "fixture-terminal",
    "FIXTURE TERMINAL PLATFORM 1": "fixture-terminal",
    "FIXTURE TERMINAL PLATFORM 2": "fixture-terminal",
  },
  viewport: {
    bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 },
    minZoom: 0.5,
    maxZoom: 4,
  },
  geoProjection: {
    refLonWest: -80,
    refLonEast: -79,
    refXWest: 0,
    refXEast: 100,
    refLatNorth: 44,
    refLatSouth: 43,
    refYNorth: 0,
    refYSouth: 100,
  },
};

/**
 * Synthetic stops.txt exercising: parent stations (location_type=1), child
 * platforms via parent_station, canonical-name mapping for an interchange,
 * alias normalization ("Dundas" → "TMU"), and non-subway stations whose
 * platforms must be flagged unmatched rather than silently dropped.
 */

describe("seed transform: GTFS stops.txt → subway station geo index", () => {
  it("retains live platforms and curated identity via parent stop_code with coordinates ','", () => {
    const lon = -79.41229;

    const schematic: Schematic = {
      ...terminalFixtureSchematic,
      lines: genericSubwaySchematic.lines.filter((line) => line.id === "2"),
      stations: [{ id: "bathurst", name: "Bathurst", x: 10, y: 10, lines: ["2"] }],
      sequences: { "2": ["bathurst"] },
      stationAliases: {},
      stationIndex: [
        {
          id: "43286",
          schematicId: "bathurst",
          name: "Bathurst Station",
          lat: 43,
          lon: -79,
          lines: ["2"],
          platformIds: ["13759"],
          directionTermini: { west: "Kipling" },
        },
      ],
    };
    const rows = parseGtfsStopRows(
      [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station",
        `43286,76,Bathurst,${","},1,`,
        "13759,13759,Bathurst Station - Westbound Platform,43.665649,-79.41229,0,76",
      ].join("\n"),
    );

    const artifact = compileStationIndexArtifact(schematic, rows);
    const merged = mergeStationIndex(
      schematic.stationIndex!,
      artifact.stations,
      schematic.sequences,
    );

    expect(artifact.unmatchedPlatforms).toEqual([]);
    expect(merged).toEqual([
      {
        id: "43286",
        schematicId: "bathurst",
        name: "Bathurst Station",
        lat: 43.665649,
        lon,
        lines: ["2"],
        platformIds: ["13759"],
        directionTermini: { west: "Kipling" },
      },
    ]);
  });

  it("rejects ambiguous parent stop_code even when the other parent is 'Outside Schematic'", () => {
    const rows = parseGtfsStopRows(
      [
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station",
        "TERM,CODE,Fixture Terminal,43.1,-80.1,1,",
        `OTHER,CODE,${"Outside Schematic"},43.2,-80.2,1,`,
        "CHILD,,Fixture Terminal Platform 1,43.1,-80.1,0,CODE",
      ].join("\n"),
    );

    expect(() => compileStationIndexArtifact(terminalFixtureSchematic, rows)).toThrow(
      /Ambiguous.*parent_station.*CODE.*TERM.*OTHER/,
    );
  });

  it("fails loudly when a normalized feed name matches more than one schematic identity", () => {
    const rows = parseGtfsStopRows(
      [
        "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station",
        "DUP,Central,43.1,-79.1,0,",
      ].join("\n"),
    );

    expect(() =>
      buildSubwayStationIndex(
        rows,
        { A: ["central-a"], B: ["central-b"] },
        undefined,
        {},
        new Map([
          ["central-a", "Central"],
          ["central-b", "Central"],
        ]),
      ),
    ).toThrow(/Ambiguous feed station name/);
  });

  it("follows parent IDs the feed renumbers, including onto another station", () => {
    const station = (id: string, schematicId: string, platform: string, name = schematicId) => ({
      id,
      schematicId,
      name,
      lat: 43,
      lon: -79,
      lines: ["1"],
      platformIds: [platform],
    });

    const merged = mergeStationIndex(
      [
        station("100", "alpha", "a1", "Alpha"),
        station("200", "bravo", "b1", "Bravo"),
        station("900", "charlie", "c1", "Charlie"),
      ],
      [
        station("100", "bravo", "b1"),
        station("300", "alpha", "a1"),
        station("400", "charlie", "c1"),
      ],
    );

    expect(merged).toEqual([
      station("300", "alpha", "a1", "Alpha"),
      station("100", "bravo", "b1", "Bravo"),
      station("400", "charlie", "c1", "Charlie"),
    ]);
  });
});

describe("departure stop aliases", () => {
  const rows =
    parseGtfsStopRows(`stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station
bay,10,Central Hub,40,-74,0,
street,20,Main St/Elm St,40.001,-74,0,
other,30,Elsewhere,41,-74,0,
`);
  const build = (aliases: Record<string, string>) =>
    buildSubwayStationIndex(
      rows,
      { R: ["hub"] },
      ["R"],
      { "code:10": "hub" },
      new Map([["hub", "Central Hub"]]),
      aliases,
    );

  it("lists a nearby stop beside the platforms without making it one (id:street)", () => {
    expect(build({ ["id:street"]: "hub" }).stations).toMatchObject([
      { schematicId: "hub", platformIds: ["bay"], departureStopIds: ["street"] },
    ]);
  });

  it("never repeats a platform as a departure-only stop", () => {
    expect(build({ "code:10": "hub" }).stations[0]).not.toHaveProperty("departureStopIds");
  });

  it("fails the seed when code:99 matches no feed stop", () => {
    expect(() => build({ ["code:99"]: "hub" })).toThrow(/must match exactly one feed stop/);
  });
});

it("reuses a static stop ID only for a feed with its own numbering and no route at both stops", () => {
  const stop = { stopName: "Stop", stopLat: 0, stopLon: 0, locationType: 0, parentStation: null };
  const rows = [
    { ...stop, stopId: "6" },
    { ...stop, stopId: "9006" },
  ];
  const calls = (rail: string) => [
    { stop_id: "6", route_id: "bus" },
    { stop_id: "9006", route_id: rail },
  ];
  const feed = { stopIdOverrides: { "6": "9006" } };
  const check = (ownStopNumbering: boolean, rail: string) => () =>
    assertStopIdOverrides(
      [{ ...feed, ...(ownStopNumbering && { ownStopNumbering }) }],
      rows,
      calls(rail),
    );

  expect(check(false, "rail")).toThrow(/also a static stop_id/);
  expect(check(true, "bus")).toThrow(/also a static stop_id/);
  expect(check(true, "rail")).not.toThrow();
  const etaSpot = [{ ...feed, kind: "etaspot" }];
  expect(() => assertStopIdOverrides(etaSpot, rows, calls("bus"))).not.toThrow();
});
