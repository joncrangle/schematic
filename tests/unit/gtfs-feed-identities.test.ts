import { expect, it } from "vitest";
import { gtfsZip } from "../helpers/gtfsArchive";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";

import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  encodeFeed,
  encodeAlertEntity,
  encodeSubwayTripUpdateEntity,
} from "../helpers/gtfs-rt-binary";
it("namespaces live predictions and alert selectors consistently across both departure decoders", () => {
  const bytes = encodeFeed(1800000000, [
    encodeSubwayTripUpdateEntity({
      entityId: "event",
      tripId: "trip",
      routeId: "1",
      stopId: "stop",
      arrivalTimeSec: 1800000060,
    }),
    encodeAlertEntity({
      id: "notice",
      selectors: [{ routeId: "1", stopId: "stop", tripId: "trip" }],
      effect: 1,
    }),
  ]);
  const feed = decodeGtfsRealtimeSync(bytes, {
    idNamespace: "north",
    routeIds: new Set(["north:1"]),
    stopIds: new Set(["north:stop"]),
  });
  expect(feed.tripUpdates[0]).toMatchObject({
    tripId: "north:trip",
    routeId: "north:1",
    stopId: "north:stop",
  });
  expect(feed.alerts[0]).toMatchObject({
    id: "north:notice",
    tripIds: ["north:trip"],
    targets: [{ routeId: "north:1", stopId: "north:stop" }],
  });
  expect(
    decodeStationTripUpdates(bytes, new Set(["north:stop"]), undefined, {
      idNamespace: "north",
    })[0],
  ).toMatchObject({ tripId: "north:trip", routeId: "north:1", stopId: "north:stop" });
});

import { createStaticFeedIdentity } from "~/infrastructure/gtfs/feedIdentity";
it("strips the MAI board prefix for every two-digit year without changing calendar identities", () => {
  const transform = createStaticFeedIdentity({ stripIdPrefixPattern: "^\\p{L}+[0-9]{2}" });
  for (let year = 0; year < 100; year++) {
    const prefix = "MAI" + String(year).padStart(2, "0");
    expect(transform("route_id", prefix + "12E")).toBe("12E");
    expect(transform("service_id", prefix + "DIM")).toBe(prefix + "DIM");
    expect(transform("stop_code", prefix + "123")).toBe(prefix + "123");
  }
});

it("fails the seed when two platforms rewrite to one stop id", async () => {
  const colliding = gtfsZip({
    "routes.txt": "route_id,route_short_name,route_type\n7,7,3\n",
    "trips.txt": "route_id,service_id,trip_id,direction_id,shape_id\n7,wk,t1,0,s1\n",
    "stops.txt":
      "stop_id,stop_name,stop_lat,stop_lon,location_type\n" +
      "0:100,First,45,-73,0\n1:100,First again,45,-73,0\n",
    "stop_times.txt": "trip_id,stop_id,stop_sequence\nt1,0:100,1\nt1,1:100,2\n",
    "shapes.txt":
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,45,-73,1\ns1,45.01,-73.01,2\n",
  });
  const config = deriveGtfsProjectionConfig(
    { id: "sample", modes: ["bus"] },
    {
      feeds: [
        {
          url: "https://sample.test/c.zip",
          stopIdRewrite: { pattern: "^[01]:", replacement: "1-" },
        },
      ],
    },
  );
  await expect(projectGtfsTopology([colliding], config)).rejects.toThrow(/collide after rewrite/);
});

it("keeps one stop when the operator publishes it twice under one code and name", async () => {
  const twice = gtfsZip({
    "routes.txt": "route_id,route_short_name,route_type\n7,7,3\n8,8,3\n",
    "trips.txt":
      "route_id,service_id,trip_id,direction_id,shape_id\n7,old,t1,0,s1\n8,new,t2,0,s1\n",
    "stops.txt":
      "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type\n" +
      "100,100,First,45,-73,0\n200,200,Last,45.01,-73.01,0\n100_Copy,100,First,45.001,-73,0\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence\nt1,100,1\nt1,200,2\nt2,100_Copy,1\nt2,200,2\n",
    "shapes.txt":
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,45,-73,1\ns1,45.01,-73.01,2\n",
  });
  const config = deriveGtfsProjectionConfig(
    { id: "sample", modes: ["bus"] },
    {
      feeds: [
        {
          url: "https://sample.test/d.zip",
          stopIdRewrite: { pattern: "^(.+)_Copy$", replacement: "$1" },
        },
      ],
    },
  );
  const { stops } = await projectGtfsTopology([twice], config);
  expect(stops.map(({ id, lat, routes_json }) => [id, lat, routes_json])).toEqual([
    ["200", 45.01, '["7","8"]'],
    ["100", 45.001, '["7","8"]'],
  ]);
});
