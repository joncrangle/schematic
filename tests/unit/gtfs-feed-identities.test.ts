import { describe, expect, it } from "vitest";
import { gtfsZip } from "../helpers/gtfsArchive";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { compileGtfsSchedules } from "~/infrastructure/gtfs/schedules/compile";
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

describe("trips that differ only by a calendar suffix", () => {
  const archive = gtfsZip({
    "agency.txt": "agency_id,agency_name,agency_timezone\na,Sample,America/Toronto\n",
    "routes.txt": "route_id,route_short_name,route_type\n7,7,3\n",
    "calendar.txt":
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n" +
      "wk,1,1,1,1,1,0,0,20260601,20260630\nsat,0,0,0,0,0,1,0,20260601,20260630\n",
    "trips.txt":
      "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n" +
      "7,wk,101,Pier,0,s1\n7,sat,101_M11,Pier,0,s1\n" +
      "7,wk,202,Pier,0,s1\n7,sat,202_M11,Depot,0,s1\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\na,A,45,-73\nb,B,45.01,-73\nc,C,45.02,-73\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n" +
      "101,a,1,08:00:00,08:00:00\n101,b,2,08:10:00,08:10:00\n" +
      "101_M11,a,1,09:00:00,09:00:00\n101_M11,b,2,09:10:00,09:10:00\n" +
      "202,a,1,10:00:00,10:00:00\n202,b,2,10:10:00,10:10:00\n" +
      "202_M11,a,1,11:00:00,11:00:00\n202_M11,c,2,11:10:00,11:10:00\n",
    "shapes.txt":
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,45,-73,1\ns1,45.02,-73,2\n",
  });
  const config = deriveGtfsProjectionConfig(
    { id: "sample", modes: ["bus"] },
    { feeds: [{ url: "https://sample.test/s.zip", stripTripIdSuffixPattern: "_M\\d+$" }] },
  );

  it("shares the facts variants agree on and leaves out the ones they don't", async () => {
    const topology = await projectGtfsTopology([archive], config);
    const ids = (table: string) =>
      (topology[table] ?? []).flatMap((row) => JSON.parse(String(row.trip_ids)) as string[]);
    expect(ids("route_direction_trips")).toEqual(["101", "202"]);
    expect(ids("route_trip_terminals")).toEqual(["101"]);
    expect(ids("route_trip_headsigns")).toEqual(["101"]);
  });

  it("keeps each variant's own service day and times in the timetable", async () => {
    const compiled = await compileGtfsSchedules([archive], config.feedIdentities, config);
    const route = compiled.get("7");
    const service = (id: string) => {
      const [variant] = route?.trips[id] ?? [];
      return [route?.services[variant?.service ?? ""]?.days, variant?.calls[0]?.[3]];
    };
    expect(Object.keys(route?.trips ?? {}).sort()).toEqual(["101", "101_M11", "202", "202_M11"]);
    expect(service("101")).toEqual(["1111100", 8 * 3600]);
    expect(service("101_M11")).toEqual(["0000010", 9 * 3600]);
  });
});

it("keeps routes the same across service changes that renumber them", async () => {
  const project = (version: string) =>
    projectGtfsTopology(
      [
        gtfsZip({
          "routes.txt": `route_id,route_short_name,route_type\n18-${version},18,3\n`,
          "trips.txt": `route_id,service_id,trip_id,direction_id,shape_id\n18-${version},wk,t1,0,s1\n`,
          "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\na,First,34,-118\nb,Last,34.01,-118\n",
          "stop_times.txt": "trip_id,stop_id,stop_sequence\nt1,a,1\nt1,b,2\n",
          "shapes.txt":
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,34,-118,1\ns1,34.01,-118,2\n",
        }),
      ],
      deriveGtfsProjectionConfig(
        { id: "sample", modes: ["bus"] },
        { feeds: [{ url: "https://sample.test/s.zip", stripRouteIdSuffixPattern: "-\\d{5}$" }] },
      ),
    );
  const topology = await project("13201");
  expect(topology.routes).toEqual([expect.objectContaining({ id: "18", short_name: "18" })]);
  expect(topology.route_stops).toHaveLength(2);
  expect(await project("13207")).toEqual(topology);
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

it("stores each stop under its public code, and refuses a code two stops share", async () => {
  const archive = (lastCode: string) =>
    gtfsZip({
      "routes.txt": "route_id,route_short_name,route_type\n7,7,3\n",
      "trips.txt": "route_id,service_id,trip_id,direction_id,shape_id\n7,all,t1,0,s1\n",
      "stops.txt":
        "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type\n" +
        `900,11,First,45,-73,0\n901,,Middle,45.005,-73.005,0\n902,${lastCode},Last,45.01,-73.01,0\n`,
      "stop_times.txt": "trip_id,stop_id,stop_sequence\nt1,900,1\nt1,901,2\nt1,902,3\n",
      "shapes.txt":
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,45,-73,1\ns1,45.01,-73.01,2\n",
    });
  const config = deriveGtfsProjectionConfig(
    { id: "sample", modes: ["bus"] },
    { feeds: [{ url: "https://sample.test/e.zip", stopIdField: "stop_code" }] },
  );
  const { stops, route_stops } = await projectGtfsTopology([archive("12")], config);
  expect(stops.map(({ id }) => id).sort()).toEqual(["11", "12", "901"]);
  expect(route_stops.map(({ stop_id }) => stop_id)).toEqual(["11", "901", "12"]);
  await expect(projectGtfsTopology([archive("11")], config)).rejects.toThrow(
    /stop code names several stops: 11/,
  );
});
