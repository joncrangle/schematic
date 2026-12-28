import { describe, expect, it } from "vitest";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { gtfsZip } from "../helpers/gtfsArchive";

const archive = gtfsZip({
  "routes.txt": "route_id,route_type,route_short_name\npublic,3,1\nprivate,3,50\n",
  "trips.txt": "route_id,service_id,trip_id,direction_id\npublic,s,p,0\nprivate,s,x,0\n",
  "stops.txt":
    "stop_id,stop_name,stop_lat,stop_lon\nshared,Terminal,44,-78\nprivate-only,Depot,44.1,-78.1\n",
  "stop_times.txt": "trip_id,stop_id,stop_sequence\np,shared,1\nx,shared,1\nx,private-only,2\n",
});
const config = (excludedRouteIds?: readonly string[]) =>
  deriveGtfsProjectionConfig(
    { id: "fictional", modes: ["bus"] },
    { routeIdField: "short_name", excludedRouteIds },
  );

describe("GTFS route exclusions", () => {
  it("excludes raw route IDs before folding and removes their exclusive topology", async () => {
    const topology = await projectGtfsTopology([archive], config(["private"]));
    expect(topology.routes.map((r) => r.id)).toEqual(["1"]);
    expect(topology.stops.map((s) => s.id)).toEqual(["shared"]);
    expect(
      topology.route_direction_trips.flatMap((row) => JSON.parse(String(row.trip_ids))),
    ).toEqual(["p"]);
    expect(
      topology.route_trip_terminals.flatMap((row) => JSON.parse(String(row.trip_ids))),
    ).toEqual(["p"]);
  });
});

describe("GTFS route include list", () => {
  const included = deriveGtfsProjectionConfig(
    { id: "fictional", modes: ["bus"] },
    { routeIdField: "short_name", includedRouteIds: ["public"] },
  );

  it("invalidates the archive gate when the include list changes", async () => {
    expect(await hashGtfsArchives([archive], included)).not.toEqual(
      await hashGtfsArchives([archive], config()),
    );
  });
});

describe("GTFS route label colours", () => {
  it("keeps the label of a light route legible", async () => {
    const color = "73d700";

    const colored = gtfsZip({
      "routes.txt": `route_id,route_type,route_color,route_text_color\nR,3,${color},${"73D700"}\n`,
      "trips.txt": "route_id,service_id,trip_id\nR,s,t\n",
      "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nstop,Terminal,44,-78\n",
      "stop_times.txt": "trip_id,stop_id,stop_sequence\nt,stop,1\n",
    });
    const topology = await projectGtfsTopology([colored], config());
    expect(topology.routes[0]).toMatchObject({ color: `#${color}`, text_color: "#000000" });
  });
});

describe("GTFS vehicle-only service stops", () => {
  const listing = (stopIds: [string, ...string[]]) =>
    deriveGtfsProjectionConfig(
      { id: "fictional", modes: ["bus"] },
      { vehicleOnlyRoutes: [{ id: "extra", shortName: "X", longName: "Extra", stopIds }] },
    );

  it("keeps the service on the stops it lists", async () => {
    const topology = await projectGtfsTopology([archive], listing(["shared"]));
    expect(topology.stop_routes).toContainEqual(
      expect.objectContaining({ stop_id: "shared", route_id: "extra" }),
    );
  });

  it("fails when a listed stop is gone", async () => {
    await expect(projectGtfsTopology([archive], listing(["gone"]))).rejects.toThrow("gone");
  });
});
