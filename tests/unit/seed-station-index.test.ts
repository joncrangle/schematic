import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allProviders } from "~/agencies/registry";
import { getAgencySeedConfig } from "../../scripts/lib/gtfs-seeder-core";
import { compileStaticStationIndex } from "../../scripts/seed";
import * as staticTopology from "~/infrastructure/gtfs/staticTopology";
import { gtfsZip } from "../helpers/gtfsArchive";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});

vi.mock("~/infrastructure/gtfs/staticTopology", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/infrastructure/gtfs/staticTopology")>();
  return {
    ...actual,
    projectGtfsTopology: vi.fn(actual.projectGtfsTopology),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stationIndexArchive(): Uint8Array {
  return gtfsZip(
    {
      "routes.txt": "route_id,route_short_name,route_long_name,route_type\nroute,1,Local,1\n",
      "trips.txt":
        "route_id,service_id,trip_id,direction_id,shape_id,trip_headsign\nroute,weekday,trip,0,shape,Hub\n",
      "stop_times.txt":
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\ntrip,08:00:00,08:00:00,hub-platform,1\n",
      "stops.txt":
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\nhub-parent,hub-code,Hub,43.65,-79.38,1,\nhub-platform,,Hub Platform,43.651,-79.381,0,hub-parent\n",
      "shapes.txt":
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nshape,43.65,-79.38,1\nshape,43.66,-79.37,2\n",
    },
    true,
  );
}

describe("station-index seed steps", () => {
  it("compiles fictional station identities from the bounded archive reader and reuses its topology", async () => {
    const config = getAgencySeedConfig("sample");
    const provider = allProviders().find((candidate) => candidate.manifest.id === "sample");
    expect(config).toBeDefined();
    expect(provider?.schematic).toBeDefined();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const archive = stationIndexArchive();
    const topology = await staticTopology.projectGtfsTopology([archive], config!);
    vi.mocked(staticTopology.projectGtfsTopology).mockClear();
    vi.mocked(staticTopology.projectGtfsTopology).mockResolvedValue(topology);
    vi.stubGlobal("Bun", { spawnSync: vi.fn(() => ({ exitCode: 0 })) });

    const tempRoot = mkdtempSync(join(tmpdir(), "station-index-fixture-"));
    try {
      const schematicPath = join(tempRoot, "src/agencies", config!.scopePath, "schematic.json");
      mkdirSync(join(tempRoot, "src/agencies", config!.scopePath), { recursive: true });
      writeFileSync(schematicPath, `${JSON.stringify(provider!.schematic, null, 2)}\n`);

      const originalPopular = provider!.manifest.popularSurfaceRoutes;
      Object.assign(provider!.manifest, { popularSurfaceRoutes: ["route"] });
      try {
        await compileStaticStationIndex(
          { ...config!, routeIdField: "id" },
          [Buffer.from(archive)],
          { topology, schematicPath },
        );
      } finally {
        Object.assign(provider!.manifest, { popularSurfaceRoutes: originalPopular });
      }
      expect(warn.mock.calls.flat().join(" ")).not.toContain("popular routes missing");

      const schematic = JSON.parse(readFileSync(schematicPath, "utf8"));
      const hub = schematic.stationIndex.find(
        (station: { schematicId?: string }) => station.schematicId === "hub",
      );
      expect(hub).toMatchObject({
        id: "feed-hub",
        name: "Hub",
        lines: ["1", "2"],
        platformIds: ["hub-platform"],
        departureRouteIds: ["route"],
        lat: 43.65,
        lon: -79.38,
      });
      expect(staticTopology.projectGtfsTopology).not.toHaveBeenCalled();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

it.each([
  ["before", ["1:7,7,Hub,43.65,-79.38,1,", "0:7,7,Hub,43.65,-79.38,0,1:7"]],
  ["after", ["0:7,7,Hub,43.65,-79.38,0,1:7", "1:7,7,Hub,43.65,-79.38,1,"]],
])(
  "keeps a platform that a stop id rewrite joins with the station listed %s it",
  async (_, stops) => {
    const config = {
      ...getAgencySeedConfig("sample")!,
      routeIdField: "id" as const,
      feedIdentities: [{ stopIdRewrite: { pattern: "^[01]:", replacement: "1-" } }],
    };
    const provider = allProviders().find((candidate) => candidate.manifest.id === "sample")!;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("Bun", { spawnSync: vi.fn(() => ({ exitCode: 0 })) });
    const archive = gtfsZip({
      "routes.txt": "route_id,route_short_name,route_long_name,route_type\nroute,1,Local,1\n",
      "trips.txt":
        "route_id,service_id,trip_id,direction_id,trip_headsign\nroute,weekday,trip,0,Hub\n",
      "stop_times.txt":
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\ntrip,08:00:00,08:00:00,0:7,1\n",
      "stops.txt": `stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station\n${stops.join("\n")}\n`,
    });
    const topology = await staticTopology.projectGtfsTopology([archive], config);
    const dir = mkdtempSync(join(tmpdir(), "station-index-fixture-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const schematicPath = join(dir, "schematic.json");
    writeFileSync(schematicPath, JSON.stringify(provider.schematic));

    await compileStaticStationIndex(config, [Buffer.from(archive)], { topology, schematicPath });

    expect(JSON.parse(readFileSync(schematicPath, "utf8")).stationIndex).toContainEqual(
      expect.objectContaining({ schematicId: "hub", platformIds: ["1-7"] }),
    );
  },
);

it("keeps undrawn streetcar stations, but not bus-only stops, in the geographic index", async () => {
  const mode = "streetcar";
  const gtfsType = 0;

  const provider = allProviders().find((p) => p.manifest.id === "regional")!;
  const originalService = {
    modes: provider.manifest.modes,
    stationService: provider.manifest.stationService,
  };
  Object.assign(provider.manifest, { modes: [mode, "bus"], stationService: { routeType: mode } });
  onTestFinished(() => {
    Object.assign(provider.manifest, originalService);
  });
  const config = getAgencySeedConfig("regional")!;
  const archive = gtfsZip(
    {
      "routes.txt": `route_id,route_short_name,route_long_name,route_type\n1,1,Main,${gtfsType}\n3,3,Harbour,${gtfsType}\nB,B,Bus,3\n`,
      "trips.txt":
        "route_id,service_id,trip_id,direction_id\n1,weekday,main-trip,0\n3,weekday,harbour-trip,0\nB,weekday,bus-trip,0\n",
      "stop_times.txt":
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nmain-trip,08:00:00,08:00:00,hub-platform,1\nmain-trip,08:10:00,08:10:00,depot,2\nharbour-trip,08:00:00,08:00:00,harbour-north,1\nharbour-trip,08:10:00,08:10:00,harbour-south,2\nbus-trip,08:00:00,08:00:00,depot,1\nbus-trip,08:10:00,08:10:00,carpool,2\n",
      "stops.txt":
        "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station\nhub-parent,Hub,43.65,-79.38,1,\nhub-platform,Hub Platform,43.651,-79.381,0,hub-parent\nharbour-parent,Harbour,43.66,-79.39,1,\nharbour-north,Harbour North,43.661,-79.391,0,harbour-parent\nharbour-south,Harbour South,43.662,-79.392,0,harbour-parent\ndepot,Depot,43.67,-79.40,0,\ncarpool,Carpool Lot,43.68,-79.41,0,\n",
    },
    true,
  );
  const actualTopology = await vi.importActual<typeof staticTopology>(
    "~/infrastructure/gtfs/staticTopology",
  );
  const topology = await actualTopology.projectGtfsTopology([archive], config);
  const tempRoot = mkdtempSync(join(tmpdir(), "rail-index-fixture-"));
  vi.stubGlobal("Bun", { spawnSync: vi.fn(() => ({ exitCode: 0 })) });
  try {
    const schematicPath = join(tempRoot, "schematic.json");
    writeFileSync(schematicPath, JSON.stringify(provider.schematic));
    await compileStaticStationIndex({ ...config, routeIdField: "id" }, [Buffer.from(archive)], {
      topology,
      schematicPath,
    });
    const result = JSON.parse(readFileSync(schematicPath, "utf8"));
    expect(result.stationIndex).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          schematicId: "hub",
          name: "Hub",
          platformIds: ["hub-platform"],
        }),
        {
          id: "harbour-parent",
          name: "Harbour",
          lat: 43.66,
          lon: -79.39,
          lines: [],
          platformIds: ["harbour-north", "harbour-south"],
          departureRouteIds: ["3"],
        },
        {
          id: "depot",
          name: "Depot",
          lat: 43.67,
          lon: -79.4,
          lines: ["1"],
          platformIds: ["depot"],
          departureRouteIds: ["1", "B"],
        },
      ]),
    );
    expect(result.stationIndex.map((station: { id: string }) => station.id)).not.toContain(
      "carpool",
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
