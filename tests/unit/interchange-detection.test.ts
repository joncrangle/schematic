vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { describe, expect, it, vi } from "vitest";
import type { Schematic } from "~/agencies/types";
import { compileInterchangeArtifact } from "../../scripts/seed";
import {
  compileInterchanges,
  discoverInterchanges,
  mergeInterchanges,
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

it("reads a place two agencies punctuate differently as one", () => {
  const stations = (names: readonly string[]) =>
    stationsFromSeededTables(
      "fixture-bus",
      [
        { table: "routes", rows: [{ id: "bus", route_type: 3 }] },
        {
          table: "stops",
          rows: [
            { id: "a", name: "Oak / Pine Station", lat: 44, lon: -76, routes_json: '["bus"]' },
          ],
        },
      ],
      [],
      names.map((name, index) => ({ id: `station-${index}`, name })),
    );
  expect(stations(["Oak / Pine", "Oak/Pine"])[0]?.name).toBe("Oak / Pine");
  expect(stations(["Oak / Pine", "Oak/Pine Station"])[0]?.name).toBe("Oak/Pine Station");
  expect(() => stations(["Oak / Pine", "Oak Pine Bus"])).toThrow("Ambiguous station name");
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
