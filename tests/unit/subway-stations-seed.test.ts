import { describe, expect, it } from "vitest";
import type { Schematic } from "~/agencies/types";
import {
  assertStopIdOverrides,
  buildSubwayStationIndex,
  mergeStationIndex,
  parseGtfsRouteIds,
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
const SYNTHETIC_STOPS_TXT = [
  "stop_id,stop_code,stop_name,stop_desc,stop_lat,stop_lon,zone_id,stop_url,location_type,parent_station,wheelchair_boarding",
  "99999,,Bloor-Yonge Station,,,,,,1,,",
  "13755,13755,Bloor-Yonge Northbound Platform,,43.6712,-79.3858,,,,99999,1",
  "13863,13863,Bloor-Yonge Eastbound Platform,,43.6708,-79.3860,,,,99999,1",
  "30001,,Dundas Station,,,,,,1,,",
  "13731,13731,Dundas Southbound Platform,,43.6533,-79.3801,,,,30001,1",
  "16001,,Mount Dennis Station,,,,,,1,,",
  "16067,16067,Mount Dennis Eastbound Platform,,43.6524,-79.5357,,,,16001,1",
  "90001,,Finch Bus Terminal,,,,,,1,,",
  "33322,33322,Finch Bus Terminal Platform 12,,43.7808,-79.4156,,,,90001,1",
].join("\n");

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

  it("preserves sequence stations with empty platformIds when feed has no stops", () => {
    const merged = mergeStationIndex(
      [
        {
          id: "future",
          schematicId: "future",
          name: "Future Station",
          lat: 43.7,
          lon: -79.3,
          lines: ["5"],
          platformIds: ["old-plat"],
        },
      ],
      [],
      { "5": ["future"] },
    );

    expect(merged).toEqual([
      {
        id: "future",
        schematicId: "future",
        name: "Future Station",
        lat: 43.7,
        lon: -79.3,
        lines: ["5"],
        platformIds: [],
      },
    ]);
  });

  it("carries ID-based sequences and aliases through the top-level seed adapter deterministically", () => {
    const rows = parseGtfsStopRows(SYNTHETIC_STOPS_TXT);
    const first = compileStationIndexArtifact(genericSubwaySchematic, rows);
    const second = compileStationIndexArtifact(genericSubwaySchematic, rows);

    expect(first).toEqual(second);
    expect(first.stations.find((station) => station.name === "TMU")).toMatchObject({
      id: "30001",
      schematicId: "tmu",
      name: "TMU",
    });
  });

  it("proposes alias candidates for gated top-level direct matches", () => {
    const rows = parseGtfsStopRows(
      [
        "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station",
        "P1,Glencairn,43.7,-79.4,1,",
        "E1,Glencairn Station,43.71,-79.44,0,",
      ].join("\n"),
    );
    const artifact = buildSubwayStationIndex(
      rows,
      { "1": ["glencairn"] },
      undefined,
      {},
      new Map([["glencairn", "Glencairn"]]),
    );

    expect(artifact.stations.map((station) => station.id)).toEqual(["P1"]);
    expect(artifact.aliasCandidates).toEqual([
      { stopName: "Glencairn Station", schematicId: "glencairn" },
    ]);
  });

  it("parses feed route ids from routes.txt preferring short names", () => {
    expect(
      parseGtfsRouteIds(
        ["route_id,route_short_name,route_long_name", "R1,501,Express", "R2,,Local"].join("\n"),
      ),
    ).toEqual(["501", "R2"]);
  });
});

it("keeps identically named facilities separate using explicit feed-stop aliases", () => {
  const rows = parseGtfsStopRows(`stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station
west,Central,40,-74,1,
east,Central,40,-73.99,1,
west-platform,Central,40,-74,0,west
east-platform,Central,40,-73.99,0,east
`);
  const result = buildSubwayStationIndex(
    rows,
    { R: ["central-west", "central-east"] },
    ["R"],
    { "id:west": "central-west", "id:east": "central-east" },
    new Map([
      ["central-west", "Central West"],
      ["central-east", "Central East"],
    ]),
  );
  expect(
    result.stations
      .map(({ schematicId, platformIds }) => ({ schematicId, platformIds }))
      .sort((a, b) => a.schematicId!.localeCompare(b.schematicId!)),
  ).toEqual([
    { schematicId: "central-east", platformIds: ["east-platform"] },
    { schematicId: "central-west", platformIds: ["west-platform"] },
  ]);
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
