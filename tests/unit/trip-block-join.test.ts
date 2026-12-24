import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { blockTripKey, type BlockTripRequest } from "~/domain/surface/boarding";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { makeD1Reads } from "~/infrastructure/storage/surfaceStore/reads";
import { joinLoneCalls } from "~/infrastructure/realtime/loneCallJoin";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";
import { gtfsZip } from "../helpers/gtfsArchive";
import { createMemoryD1 } from "../helpers/memoryD1";

const archive = gtfsZip({
  "routes.txt": "route_id,route_type,route_short_name\nR7,3,7\n",
  "trips.txt":
    "route_id,service_id,trip_id,direction_id,block_id\nR7,weekday,early,1,B1\nR7,sunday,holiday,0,B1\nR7,weekday,twin-a,0,B2\nR7,weekday,twin-b,0,B2\n",
  "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nfirst,First,28,-82\nlast,Last,28.1,-82\n",
  "stop_times.txt":
    "trip_id,stop_id,stop_sequence,departure_time\nearly,last,2,25:10:00\nearly,first,1,25:00:00\nholiday,first,1,25:00:00\ntwin-a,first,1,08:00:00\ntwin-b,first,1,08:00:00\n",
  "calendar.txt":
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nweekday,1,1,1,1,1,0,0,20260101,20261231\nsunday,0,0,0,0,0,0,1,20260101,20261231\n",
  "calendar_dates.txt": "service_id,date,exception_type\nsunday,20261126,1\nweekday,20261126,2\n",
});
type Feeds = Parameters<typeof deriveGtfsProjectionConfig>[2];
const blockStartFeeds: Feeds = [
  {
    kind: "bustime" as const,
    format: "json" as const,
    url: "https://sample.test/bustime",
    timeZone: "America/New_York",
    tripJoin: "block-start" as const,
  },
];

async function seededReads(gtfs = archive, feeds: Feeds = blockStartFeeds) {
  const topology = await projectGtfsTopology(
    [gtfs],
    deriveGtfsProjectionConfig({ id: "sample", modes: ["bus"] }, {}, feeds),
  );
  const db = await createMemoryD1();
  for (const table of ["routes", "route_trip_blocks"])
    for (const row of topology[table]) {
      const columns = Object.keys(row);
      await db
        .prepare(
          `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        )
        .bind(...Object.values(row))
        .run();
    }
  return makeD1Reads(db, { agencyId: "sample" });
}

const request = (blockId: string, startSeconds: number, serviceDate: string): BlockTripRequest => ({
  routeId: "R7",
  blockId,
  startSeconds,
  serviceDate,
});

describe("block and first-departure trip join", () => {
  it.each([
    ["a weekday run past midnight", request("B1", 90_000, "20261124"), ["early", 1]],
    ["no service that day", request("B1", 90_000, "20261128"), undefined],
  ])("resolves %s", async (_name, wanted, expected) => {
    const reads = await seededReads();
    const found = await Effect.runPromise(reads.readTripsByBlockStart([wanted]));
    expect(found.get(blockTripKey(wanted))).toEqual(
      expected && { tripId: expected[0], directionId: expected[1] },
    );
  });
});

describe("lone call join", () => {
  const timeZone = "America/New_York";
  const shuttle = gtfsZip({
    "routes.txt": "route_id,route_type,route_short_name\nR7,3,7\nR8,3,8\n",
    "trips.txt":
      "route_id,service_id,trip_id,direction_id,block_id\nR7,daily,out,0,B1\nR8,daily,back,1,B1\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nfirst,First,28,-82\nlast,Last,28.1,-82\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,departure_time\nout,first,1,08:00:00\nout,last,2,08:30:00\nback,last,1,09:00:00\nback,first,2,09:30:00\n",
    "calendar.txt":
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\ndaily,1,1,1,1,1,1,1,20260101,20261231\n",
  });

  it.each([
    ["the next departure", "09:00", ["back", "R8", 1]],
    ["the finished trip's own arrival", "08:31", undefined],
  ])("reads %s", async (_name, time, expected) => {
    const reads = await seededReads(shuttle, [
      {
        kind: "trip_updates",
        format: "protobuf",
        url: "https://sample.test/trips",
        loneCallJoin: { by: "block", timeZone },
      },
    ]);
    const seconds = Date.parse(`2026-11-24T${time}:00-05:00`) / 1000;
    const call = concatBuffers(
      encodeMessage(3, encodeVarintField(2, seconds)),
      encodeString(4, "last"),
    );
    const trip = concatBuffers(encodeString(1, "out"), encodeString(5, "R7"));
    const update = concatBuffers(encodeMessage(1, trip), encodeMessage(2, call));
    const feed = encodeFeed(seconds, [
      encodeMessage(2, concatBuffers(encodeString(1, "e"), encodeMessage(3, update))),
    ]);
    const { staticTripIds, tripRoutes } = await Effect.runPromise(
      joinLoneCalls(Uint8Array.from(feed), timeZone, undefined, reads.readBlockRuns),
    );
    const route = tripRoutes?.get("out");
    expect(
      staticTripIds.has("out")
        ? [staticTripIds.get("out"), route?.routeId, route?.directionId]
        : undefined,
    ).toEqual(expected);
  });
});
