import { describe, expect, it } from "vitest";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { gtfsZip } from "../helpers/gtfsArchive";

const archive = gtfsZip({
  "routes.txt": "route_id,route_type,route_short_name\nline,2,L\n",
  "trips.txt": "route_id,service_id,trip_id\nline,s,trip\n",
  "stops.txt":
    "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station\n" +
    "hub,Central,44,-78,1,\n" +
    "platform,2,44,-78,0,hub\n" +
    "halt,Riverside,44.1,-78,0,\n" +
    "orphan,Hillside,44.2,-78,0,missing\n",
  "stop_times.txt": "trip_id,stop_id,stop_sequence\ntrip,platform,1\ntrip,halt,2\ntrip,orphan,3\n",
});
const config = (useParentStationNames?: boolean) =>
  deriveGtfsProjectionConfig({ id: "fictional", modes: ["rail"] }, { useParentStationNames });
const names = async (useParentStationNames?: boolean) =>
  Object.fromEntries(
    (await projectGtfsTopology([archive], config(useParentStationNames))).stops.map((stop) => [
      stop.id,
      stop.name,
    ]),
  );

describe("platforms named after their station", () => {
  it("replaces platform labels with the parent station name", async () => {
    expect(await names(true)).toEqual({
      platform: "Central",
      halt: "Riverside",
      orphan: "Hillside",
    });
  });

  it("keeps the feed's stop names by default", async () => {
    expect(await names()).toMatchObject({ platform: "2" });
  });

  it("refreshes stored topology when the setting changes", async () => {
    expect(await hashGtfsArchives([archive], config(true))).not.toEqual(
      await hashGtfsArchives([archive], config()),
    );
  });
});
