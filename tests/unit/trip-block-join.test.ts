import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { blockTripKey, type BlockTripRequest } from "~/domain/surface/boarding";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { makeD1Reads } from "~/infrastructure/storage/surfaceStore/reads";
import { joinLoneCalls } from "~/infrastructure/realtime/loneCallJoin";
import { nextBlockDepartures } from "~/infrastructure/realtime/nextBlockDepartures";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeFloat,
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

it("lists the block's next timetabled departures, apart from trips the feed names", async () => {
  const run = (tripId: string, time: string, firstStopId: string) => {
    const [hours, minutes] = time.split(":").map(Number);
    const startSeconds = hours! * 3600 + minutes! * 60;
    return { tripId, routeId: "R7", directionId: 0, startSeconds, firstStopId };
  };
  const block = [
    run("now", "24:10", "a"),
    run("second", "24:40", "b"),
    run("third", "25:00", "a"),
    run("fourth", "25:05", "b"),
  ];
  const lookup = (trips: ReadonlyMap<string, string>) =>
    Effect.succeed(
      new Map(
        block.flatMap((own, index) =>
          trips.has(own.tripId)
            ? [[own.tripId, { own, lastStopId: "z", next: block[index + 1] }] as const]
            : [],
        ),
      ),
    );
  const at = (time: string) => Date.parse(`2026-11-25T${time}:00-05:00`);
  const list = async (time: string, listed: readonly string[] = []) =>
    (
      await Effect.runPromise(
        nextBlockDepartures({
          running: new Map([["now", "R7"]]),
          listed: new Set(listed),
          lookup,
          timeZone: "America/New_York",
          stopIds: new Set(["a", "b"]),
          now: at(time),
        }),
      )
    ).map(({ tripId, stopId, predictedTime, isTimetabled }) => [
      tripId,
      stopId,
      predictedTime,
      isTimetabled,
    ]);

  // Two trips ahead, on the service day that began the evening before.
  expect(await list("00:20")).toEqual([
    ["second", "b", at("00:40"), true],
    ["third", "a", at("01:00"), true],
  ]);
  expect(await list("00:20", ["second"])).toEqual([["third", "a", at("01:00"), true]]);
  expect(await list("00:45")).toEqual([["third", "a", at("01:00"), true]]);
});

it("adds next departures to a board once, beside the timetable of trips the feed leaves out", async () => {
  const now = Date.parse("2026-11-24T08:20:00-05:00");
  const seconds = now / 1000;
  const descriptor = (tripId: string, cancelled = false) =>
    encodeMessage(
      1,
      concatBuffers(
        encodeString(1, tripId),
        encodeString(5, tripId.replace("-next", "")),
        ...(cancelled ? [encodeVarintField(4, 3)] : []),
      ),
    );
  const update = (tripId: string, ...rest: Uint8Array[]) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, tripId),
        encodeMessage(3, concatBuffers(descriptor(tripId, rest.length === 0), ...rest)),
      ),
    );
  const call = (minutes: number) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeMessage(3, encodeVarintField(2, seconds + minutes * 60)),
        encodeString(4, "platform-hub"),
      ),
    );
  const vehicle = (tripId: string) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, `v-${tripId}`),
        encodeMessage(
          4,
          concatBuffers(
            descriptor(tripId),
            encodeMessage(2, concatBuffers(encodeFloat(1, 28), encodeFloat(2, -82))),
            encodeVarintField(5, seconds - 20),
            encodeMessage(8, encodeString(1, `bus-${tripId}`)),
          ),
        ),
      ),
    );
  const feeds: Record<string, Uint8Array> = {
    "/vehicles": encodeFeed(seconds, ["plain", "relisted", "withdrawn"].map(vehicle)),
    "/trips": encodeFeed(seconds, [
      update("relisted-next", call(12)),
      update("withdrawn-next"),
      update("named", call(3), encodeMessage(3, encodeString(1, "trolley"))),
      update("unnamed", call(4)),
    ]),
  };
  // Minutes from now that each trip's next one leaves the hub.
  const nextIn = { plain: 10, relisted: 11, withdrawn: 13, named: 14, unnamed: 15 };
  const start = 8 * 3600 + 20 * 60;
  const run = (tripId: string, startSeconds: number) => ({
    tripId,
    // Each block has its own route, so the board shows it as its own line.
    routeId: tripId.replace("-next", ""),
    directionId: 0,
    startSeconds,
    firstStopId: "platform-hub",
  });
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  const reads: string[] = [];
  const source = createGenericStationsSource({
    agencyId: "sample",
    stations: [{ ...station!, lines: Object.keys(nextIn) }],
    splitByLine: true,
    feeds: [
      { kind: "vehicle_positions", url: "https://sample.test/vehicles", format: "protobuf" },
      {
        kind: "trip_updates",
        url: "https://sample.test/trips",
        format: "protobuf",
        loneCallJoin: { by: "block", timeZone: "America/New_York", listsNextDepartures: true },
        untrackedTrips: "timetable",
        readsInTurn: true,
      },
    ],
    fetch: (async (url: string) => {
      const { pathname } = new URL(url);
      reads.push(pathname);
      await Promise.resolve();
      reads.push(`${pathname} done`);
      return new Response(Uint8Array.from(feeds[pathname]!));
    }) as typeof globalThis.fetch,
    now: () => now,
    getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
      callsAt: () =>
        Effect.succeed(
          Object.entries({
            "plain-next": 10,
            "relisted-next": 11,
            "withdrawn-next": 13,
            named: 2,
            parked: 20,
          }).map(([tripId, minutes]) => ({
            tripId,
            routeId: tripId === "parked" ? "plain" : tripId.replace("-next", ""),
            stopId: "platform-hub",
            stopSequence: 1,
            time: now + minutes * 60_000,
            first: true,
            boardable: true,
          })),
        ),
    }) satisfies ScheduledStopLookup,
    getBlockRuns: (trips) =>
      Effect.succeed(
        new Map(
          Object.entries(nextIn).flatMap(([tripId, minutes]) =>
            trips.has(tripId)
              ? [
                  [
                    tripId,
                    {
                      own: run(tripId, start - 1800),
                      lastStopId: "platform-hub",
                      next: run(`${tripId}-next`, start + minutes * 60),
                    },
                  ] as const,
                ]
              : [],
          ),
        ),
      ),
  });
  const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  // This host refuses requests sent together.
  expect(reads.map((read) => read.endsWith("done"))).toEqual([false, true, false, true]);
  const times = cards.flatMap(({ lineIds, arrivals }) =>
    arrivals.flatMap((group) =>
      group.times.map((time) => [
        lineIds[0],
        (time - now) / 60_000,
        group.timetabledTimes?.includes(time) ?? false,
      ]),
    ),
  );
  expect(times.sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
    ["named", 3, false],
    ["unnamed", 4, false],
    ["plain", 10, true],
    ["relisted", 12, false],
    ["named", 14, true],
    ["plain", 20, true],
  ]);
});

it("files and reads the blocks of the declared routes, on whatever day they run", async () => {
  const daily = gtfsZip({
    "routes.txt": "route_id,route_type,route_short_name\nR7,3,7\nR8,3,8\n",
    "trips.txt":
      "route_id,service_id,trip_id,direction_id,block_id\nR7,today,now,0,B1\nR7,today,next,1,B1\nR7,past,old,0,B1\nR8,today,other,0,B2\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nfirst,First,28,-82\nlast,Last,28.1,-82\n",
    "stop_times.txt": ["now,8", "next,9", "old,8", "other,8"].reduce((rows, trip) => {
      const [id, hour] = trip.split(",");
      return `${rows}${id},first,1,${hour}:00:00\n${id},last,2,${hour}:30:00\n`;
    }, "trip_id,stop_id,stop_sequence,departure_time\n"),
    "calendar_dates.txt": `service_id,date,exception_type\ntoday,${new Date().toISOString().slice(0, 10).replaceAll("-", "")},1\npast,20200101,1\n`,
  });
  const reads = await seededReads(daily, [
    {
      kind: "trip_updates",
      format: "protobuf",
      url: "https://sample.test/trips",
      nextBlockDepartures: { timeZone: "America/New_York", routeIds: ["R7"] },
    },
  ]);
  const found = await Effect.runPromise(
    reads.readBlockRuns(
      new Map([
        ["now", "R7"],
        ["old", "R7"],
        ["other", "R8"],
      ]),
    ),
  );
  expect([...found].map(([tripId, { next }]) => [tripId, next?.tripId])).toEqual([
    ["now", "next"],
    ["old", undefined],
  ]);
});

it("never shows a late arrival, or a cancelled trip, as the block's next departure", async () => {
  const now = Date.parse("2026-11-24T08:20:00-05:00");
  const seconds = now / 1000;
  const start = 8 * 3600 + 20 * 60;
  const trip = (tripId: string, cancelled: boolean) =>
    encodeMessage(
      1,
      concatBuffers(
        encodeString(1, tripId),
        encodeString(5, "R7"),
        ...(cancelled ? [encodeVarintField(4, 3)] : []),
      ),
    );
  // Each train ends its trip here, and the feed calls even that last arrival a departure.
  const arriving = (tripId: string, minutes: number) => [
    encodeMessage(
      2,
      concatBuffers(
        encodeMessage(3, encodeVarintField(2, seconds + minutes * 60)),
        encodeString(4, "platform-hub"),
      ),
    ),
    encodeMessage(3, encodeString(1, `train-${tripId}`)),
  ];
  const entity = (tripId: string, rest: Uint8Array[] = []) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, tripId),
        encodeMessage(3, concatBuffers(trip(tripId, rest.length === 0), ...rest)),
      ),
    );
  const trips = encodeFeed(seconds, [
    entity("late", arriving("late", 5)),
    entity("on-time", arriving("on-time", 1)),
    entity("other", arriving("other", 2)),
    entity("other-next"),
  ]);
  const nextIn: Record<string, number> = { late: -2, "on-time": 9, other: 13 };
  const run = (tripId: string, minutes: number) => ({
    tripId,
    routeId: "R7",
    directionId: 0,
    startSeconds: start + minutes * 60,
    firstStopId: "platform-hub",
  });
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  const source = createGenericStationsSource({
    agencyId: "sample",
    stations: [{ ...station!, lines: ["R7"] }],
    splitByLine: true,
    feeds: [
      {
        kind: "trip_updates",
        url: "https://sample.test/trips",
        format: "protobuf",
        nextBlockDepartures: { timeZone: "America/New_York", routeIds: ["R7"] },
      },
    ],
    fetch: (async () => new Response(Uint8Array.from(trips))) as unknown as typeof fetch,
    now: () => now,
    getTripTerminals: (_routeId, tripIds) =>
      Effect.succeed(
        new Map(
          tripIds
            .filter((tripId) => !tripId.endsWith("-next"))
            .map((tripId) => [tripId, { stopId: "platform-hub", stopSequence: 5 }] as const),
        ),
      ),
    getBlockRuns: (asked) =>
      Effect.succeed(
        new Map(
          Object.entries(nextIn)
            .filter(([tripId]) => asked.has(tripId))
            .map(([tripId, minutes]) => [
              tripId,
              {
                own: run(tripId, -30),
                lastStopId: "platform-hub",
                next: run(`${tripId}-next`, minutes),
              },
            ]),
        ),
      ),
  });
  const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  const minutes = (times: readonly number[] = []) => times.map((time) => (time - now) / 60_000);
  const groups = cards.flatMap(({ arrivals }) => arrivals);
  expect(groups.flatMap(({ times }) => minutes(times))).toEqual([9]);
  expect(groups.flatMap(({ timetabledTimes }) => minutes(timetabledTimes))).toEqual([9]);
});
