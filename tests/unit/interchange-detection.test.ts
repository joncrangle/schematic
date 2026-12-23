vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Schematic } from "~/agencies/types";
import { compileInterchangeArtifact, interchangeAgencyIds } from "../../scripts/seed";
import {
  compileInterchanges,
  decodeInterchangeOverrides,
  discoverInterchanges,
  mergeInterchanges,
  normalizeInterchangeName,
  rejectDuplicateOverrideHubs,
  stationsFromSeededTables,
} from "../../scripts/lib/interchange-detection";

const placementSchematic = {
  viewBoxWidth: 200,
  viewBoxHeight: 200,
  lines: [
    {
      id: "line",
      name: "Test Line",
      color: "#000000",
      points: [
        { x: 20, y: 100 },
        { x: 180, y: 100 },
      ],
    },
  ],
  stations: [
    {
      id: "union",
      name: "Union",
      x: 100,
      y: 100,
      lines: ["line"],
      label: { x: 100, y: 72, anchor: "middle" },
    },
  ],
  viewport: {
    bounds: { minX: 0, maxX: 200, minY: 0, maxY: 200 },
    minZoom: 0.5,
    maxZoom: 2,
  },
  geoProjection: {
    refLonWest: -80,
    refLonEast: -79,
    refXWest: 0,
    refXEast: 200,
    refLatNorth: 44,
    refLatSouth: 43,
    refYNorth: 0,
    refYSouth: 200,
  },
} satisfies Schematic;

describe("static interchange detection", () => {
  it("derives agencies from ID-only overrides for offline compilation", () => {
    expect(
      interchangeAgencyIds(
        [
          {
            id: "sample-regional-union",
            endpoints: [
              { agencyId: "sample", stationName: "Union" },
              { agencyId: "regional", stationName: "Union" },
            ],
          },
        ],
        { hubs: [{ id: "regional-metro-rutherford" }], exclusions: [] },
      ),
    ).toEqual(["metro", "regional", "sample"]);
  });

  it("normalizes upstream station name Central Voie 4", () => {
    expect(normalizeInterchangeName("Central Voie 4")).toBe("central");
  });

  it("rejects a one-sided ID override when multiple discovered components match", () => {
    const stations = [
      {
        agencyId: "ttc",
        id: "ttc-peer-a",
        name: "Alias A",
        lat: 43.69,
        lon: -79.3,
      },
      {
        agencyId: "ttc",
        id: "ttc-peer-b",
        name: "Alias B",
        lat: 43.7,
        lon: -79.3,
      },
      {
        agencyId: "go",
        id: "main-street-go-a",
        schematicId: "main-street",
        name: "Main Street",
        lat: 43.69,
        lon: -79.3,
      },
      {
        agencyId: "go",
        id: "main-street-go-b",
        schematicId: "main-street",
        name: "Main Street",
        lat: 43.7,
        lon: -79.3,
      },
    ];

    expect(() =>
      compileInterchanges(stations, { hubs: [{ id: "go-ttc-mainstreet" }], exclusions: [] }),
    ).toThrow(
      '[seed:interchanges] Hub override "go-ttc-mainstreet" cannot create a new hub without at least 2 endpoints',
    );
  });

  it("rejects a one-sided ID override without a unique discovered component", () => {
    expect(() =>
      compileInterchanges(
        [
          { agencyId: "go", id: "go-danforth", name: "Danforth", lat: 44, lon: -79.3 },
          {
            agencyId: "ttc",
            id: "ttc-main-street",
            name: "Main Street",
            lat: 43.69,
            lon: -79.3,
          },
        ],
        { hubs: [{ id: "go-ttc-mainstreet" }], exclusions: [] },
      ),
    ).toThrow(
      '[seed:interchanges] Hub override "go-ttc-mainstreet" cannot create a new hub without at least 2 endpoints',
    );
  });

  it("applies an ID-only visual override to a geographically discovered alias", () => {
    const stations = [
      { agencyId: "go", id: "bloor-go", name: "Bloor", lat: 43.657, lon: -79.45 },
      { agencyId: "ttc", id: "dundas-west-ttc", name: "Dundas West", lat: 43.657, lon: -79.45 },
    ];

    expect(
      mergeInterchanges(
        discoverInterchanges(stations),
        {
          hubs: [
            {
              id: "ttc-go-dundas-west-bloor",
              badgeOffsets: { ttc: { dx: 8, dy: 24 } },
            },
          ],
          exclusions: [],
        },
        stations,
      ),
    ).toEqual([
      {
        id: "ttc-go-dundas-west-bloor",
        endpoints: [
          { agencyId: "go", stationName: "Bloor" },
          { agencyId: "ttc", stationName: "Dundas West" },
        ],
        badgeOffsets: { ttc: { dx: 8, dy: 24 } },
      },
    ]);
  });

  it("rejects a name-only endpoint whose declared feed stops match no station", () => {
    expect(() =>
      compileInterchanges(
        [{ agencyId: "bus", id: "park-a", name: "Park", lat: 44, lon: -79, feedStopIds: ["a1"] }],
        {
          hubs: [],
          exclusions: [
            {
              left: { agencyId: "bus", stationName: "Park", feedStopIds: ["gone"] },
              right: { agencyId: "rail", stationName: "Park Rail" },
            },
          ],
        },
      ),
    ).toThrow(/declares feedStopIds that match no station: gone/);
  });

  it("names a station alike in whatever order its platforms are stored", () => {
    const platforms = ["b", "a"].map((id) => ({
      id: `platform-${id}`,
      name: `Central ${id.toUpperCase()}`,
      lat: 45,
      lon: -75,
      parent_station: "central",
      routes_json: '["1"]',
    }));
    const namesOf = (rows: typeof platforms) =>
      stationsFromSeededTables(
        "sample",
        [
          { table: "routes", rows: [{ id: "1", route_type: 3 }] },
          { table: "stops", rows },
        ],
        [{ id: "elsewhere", name: "Elsewhere" }],
      ).map(({ name }) => name);
    expect(namesOf(platforms)).toEqual(["Central A"]);
    expect(namesOf([...platforms].reverse())).toEqual(["Central A"]);
  });

  it("emits repository station ids from feed-owned groups and preserves them through overrides", () => {
    const stations = [
      {
        agencyId: "go",
        id: "go-union-feed",
        schematicId: "union",
        name: "Union",
        lat: 43.645,
        lon: -79.38,
      },
      {
        agencyId: "ttc",
        id: "ttc-union-feed",
        schematicId: "union",
        name: "Union",
        lat: 43.645,
        lon: -79.38,
      },
    ];

    const compiled = compileInterchangeArtifact(
      stations,
      {
        hubs: [
          {
            id: "reviewed-union",
            endpoints: [
              { agencyId: "ttc", stationId: "union", stationName: "Union" },
              { agencyId: "go", stationId: "union", stationName: "Union" },
            ],
            badgeOffsets: { go: { dx: 14, dy: 20 } },
          },
        ],
        exclusions: [],
      },
      new Map([
        ["go", placementSchematic],
        ["ttc", placementSchematic],
      ]),
    );

    expect(compiled).toMatchObject([
      {
        id: "reviewed-union",
        endpoints: [
          { agencyId: "ttc", stationId: "union" },
          { agencyId: "go", stationId: "union" },
        ],
        badgeOffsets: {
          go: { dx: 14, dy: 20 },
          ttc: { dx: 0, dy: 28 },
        },
      },
    ]);
  });

  it("matches bus stations against regional peer-agency vocabulary when missing from own schematic", () => {
    expect(
      stationsFromSeededTables(
        "go",
        [
          { table: "routes", rows: [{ id: "bus", route_type: 3 }] },
          {
            table: "stops",
            rows: [
              {
                id: "finch-go-bus",
                name: "Finch Bus Terminal",
                lat: 43.782,
                lon: -79.415,
                routes_json: '["bus"]',
              },
            ],
          },
        ],
        [
          { id: "union", name: "Union" },
          { id: "exhibition", name: "Exhibition" },
        ], // GO schematic only has heavy rail stations
        [{ id: "finch", name: "Finch" }], // Regional schematic has Finch from TTC
      ),
    ).toEqual([
      {
        agencyId: "go",
        id: "finch-go-bus",
        feedStopIds: ["finch-go-bus"],
        name: "Finch",
        lat: 43.782,
        lon: -79.415,
      },
    ]);
  });

  it("lets explicit hubs replace discovered pairs and exclusions remove false positives", () => {
    const discovered = discoverInterchanges([
      { agencyId: "go", id: "bloor-go", name: "Bloor", lat: 43.657, lon: -79.45 },
      { agencyId: "ttc", id: "bloor-ttc", name: "Bloor", lat: 43.657, lon: -79.45 },
      { agencyId: "go", id: "union-go", name: "Union", lat: 43.645, lon: -79.38 },
      { agencyId: "ttc", id: "union-ttc", name: "Union", lat: 43.645, lon: -79.38 },
    ]);

    expect(
      mergeInterchanges(discovered, {
        hubs: [
          {
            id: "go-ttc-bloor",
            endpoints: [
              { agencyId: "go", stationName: "Bloor" },
              { agencyId: "ttc", stationName: "Dundas West" },
            ],
            badgeOffsets: { ttc: { dx: 4, dy: -10 } },
          },
        ],
        exclusions: [
          {
            left: { agencyId: "go", stationName: "Union" },
            right: { agencyId: "ttc", stationName: "Union" },
          },
        ],
      }),
    ).toEqual([
      {
        id: "go-ttc-bloor",
        endpoints: [
          { agencyId: "go", stationName: "Bloor" },
          { agencyId: "ttc", stationName: "Dundas West" },
        ],
        badgeOffsets: { ttc: { dx: 4, dy: -10 } },
      },
    ]);
  });
});

describe("interchange dataset schema", () => {
  it("adds the reviewed Burlington King at James hub without duplicating generic King at Bay", () => {
    const compiled = compileInterchanges(
      [
        {
          agencyId: "hamilton",
          id: "1964",
          name: "King at James",
          lat: 43.256,
          lon: -79.869,
        },
        {
          agencyId: "burlington",
          id: "827",
          name: "King",
          lat: 43.25601,
          lon: -79.869,
        },
        {
          agencyId: "burlington",
          id: "679",
          schematicId: "hamilton-king-james",
          name: "Hamilton, King at James",
          lat: 43.2562,
          lon: -79.8692,
        },
      ],
      {
        hubs: [
          {
            id: "burlington-hamilton-king-at-james",
            endpoints: [
              {
                agencyId: "burlington",
                stationId: "hamilton-king-james",
                stationName: "Hamilton, King at James",
              },
              { agencyId: "hamilton", stationName: "King at James" },
            ],
          },
        ],
        exclusions: [],
      },
    );

    expect(compiled).toContainEqual({
      id: "burlington-hamilton-king-at-james",
      endpoints: [
        {
          agencyId: "burlington",
          stationId: "hamilton-king-james",
          stationName: "Hamilton, King at James",
        },
        { agencyId: "hamilton", stationName: "King at James" },
      ],
    });
    expect(compiled).toContainEqual({
      id: "burlington-hamilton-kingatjames",
      endpoints: [
        { agencyId: "burlington", stationName: "King" },
        { agencyId: "hamilton", stationName: "King at James" },
      ],
    });
    expect(
      compiled
        .flatMap((hub) => hub.endpoints)
        .filter((endpoint) => endpoint.stationName === "King"),
    ).toHaveLength(1);
  });
});

it("joins two kerb pairs at the same drawn stations into one hub", () => {
  const kerb = (agencyId: string, id: string, schematicId: string, lat: number) => ({
    agencyId,
    id,
    schematicId,
    name: schematicId,
    feedStopIds: [id],
    lat,
    lon: -76,
  });
  const hubs = discoverInterchanges([
    kerb("town", "town-north", "college", 44),
    kerb("coach", "coach-north", "terminal", 44.0001),
    kerb("town", "town-south", "college", 44.006),
    kerb("coach", "coach-south", "terminal", 44.0061),
  ]);

  expect(hubs).toHaveLength(1);
  expect(hubs[0]?.endpoints).toEqual([
    expect.objectContaining({
      agencyId: "coach",
      stationId: "terminal",
      feedStopIds: ["coach-north", "coach-south"],
    }),
    expect.objectContaining({
      agencyId: "town",
      stationId: "college",
      feedStopIds: ["town-north", "town-south"],
    }),
  ]);
});

it("keeps a distant same-name stop separate from the drawn station", () => {
  const stations = stationsFromSeededTables(
    "fixture-bus",
    [
      { table: "routes", rows: [{ id: "bus", route_type: 3 }] },
      {
        table: "stops",
        rows: [
          { id: "near", name: "Central Station", lat: 44, lon: -76, routes_json: '["bus"]' },
          { id: "far", name: "Central GO Station", lat: 44.04, lon: -76, routes_json: '["bus"]' },
        ],
      },
    ],
    [{ id: "central", name: "Central Station", lat: 44, lon: -76 }],
  );
  expect(stations.find(({ id }) => id === "near")?.schematicId).toBe("central");
  expect(stations.find(({ id }) => id === "far")).toMatchObject({
    feedStopIds: ["far"],
    name: "Central GO Station",
  });
  expect(stations.find(({ id }) => id === "far")?.schematicId).toBeUndefined();
});

it("discovers a connection between feed-only light rail stations", () => {
  const tables = [
    { table: "routes", rows: [{ id: "lrt", route_type: 0 }] },
    {
      table: "stops",
      rows: [{ id: "platform", name: "Central Quai 2", lat: 45, lon: -73, routes_json: '["lrt"]' }],
    },
  ];
  expect(
    compileInterchanges(
      [
        ...stationsFromSeededTables("alpha", tables, [], [{ id: "elsewhere", name: "Elsewhere" }]),
        ...stationsFromSeededTables("beta", tables, [], [{ id: "elsewhere", name: "Elsewhere" }]),
      ],
      { hubs: [], exclusions: [] },
    ),
  ).toMatchObject([{ endpoints: [{ agencyId: "alpha" }, { agencyId: "beta" }] }]);
});

it("strict facility matching: keeps canonical boarding platforms without relabelling a nearby roadside stop", () => {
  const stations = stationsFromSeededTables(
    "fixture-bus",
    [
      { table: "routes", rows: [{ id: "bus", route_type: 3 }] },
      {
        table: "stops",
        rows: [
          { id: "north", name: "Central Station", lat: 44, lon: -76, routes_json: '["bus"]' },
          { id: "south", name: "Central Station", lat: 44.004, lon: -76, routes_json: '["bus"]' },
          { id: "forecourt", name: "Forecourt", lat: 44.0001, lon: -76, routes_json: '["bus"]' },
        ],
      },
    ],
    [{ id: "central", name: "Central", lat: 44, lon: -76, platformIds: ["north", "south"] }],
  );
  const hubs = discoverInterchanges(
    [
      ...stations,
      {
        agencyId: "fixture-rail",
        id: "central",
        schematicId: "central",
        name: "Central",
        lat: 44,
        lon: -76,
      },
    ],
    350,
    [],
    [],
    ["fixture-bus"],
  );
  expect(hubs[0]?.endpoints.find((e) => e.agencyId === "fixture-bus")?.feedStopIds).toEqual([
    "north",
    "south",
  ]);
});

describe("duplicate hub overrides across region files", () => {
  const hub = (id: string, stopIds?: readonly string[]) => ({
    id,
    endpoints: [
      { agencyId: "alpha", stationId: "central", stationName: "Central" },
      {
        agencyId: "beta",
        stationName: "Central Stop",
        ...(stopIds ? { feedStopIds: stopIds } : {}),
      },
    ],
  });
  const region = (path: string, ...hubs: ReturnType<typeof hub>[]) => ({
    path,
    overrides: decodeInterchangeOverrides({ hubs, exclusions: [] }),
  });

  it("rejects a hub ID repeated across two region files", () => {
    const visual = {
      path: "ca/nat",
      overrides: decodeInterchangeOverrides({ hubs: [{ id: "same" }], exclusions: [] }),
    };
    expect(() => rejectDuplicateOverrideHubs([region("ca/on", hub("same")), visual])).toThrow(
      /"same" in ca\/on and "same" in ca\/nat/,
    );
  });

  it("rejects a repeat inside a single region file", () => {
    expect(() =>
      rejectDuplicateOverrideHubs([region("ca/on", hub("first"), hub("second"))]),
    ).toThrow(/"first" in ca\/on and "second" in ca\/on/);
  });
});

it("finds no station declared twice across the registered region override files", () => {
  const root = resolve(__dirname, "../../src/agencies");
  const regions = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("interchanges.overrides.json"))
    .map((file) => ({
      path: file,
      overrides: decodeInterchangeOverrides(JSON.parse(readFileSync(resolve(root, file), "utf8"))),
    }));

  expect(regions.length).toBeGreaterThan(1);
  expect(() => rejectDuplicateOverrideHubs(regions)).not.toThrow();
});
