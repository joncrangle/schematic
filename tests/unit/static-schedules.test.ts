import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { gtfsZip } from "../helpers/gtfsArchive";
import { compileGtfsSchedules, pruneEndedService } from "~/infrastructure/gtfs/schedules/compile";
import { createStaticScheduleResolver } from "~/infrastructure/gtfs/schedules/resolve";
import { createVersionedAssetCache } from "~/infrastructure/staticAssets/versionedAssetCache";
import { scheduledStopKey } from "~/domain/surface/scheduledStopTimes";
const files = {
  "routes.txt": "route_id,route_type\nR,3\n",
  "trips.txt": "route_id,service_id,trip_id\nR,S,T\n",
  "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nP,Platform,45,-73\n",
  "stop_times.txt":
    "trip_id,stop_id,stop_sequence,arrival_time,departure_time\nT,P,1,25:00:00,25:01:00\n",
  "calendar.txt":
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS,1,1,1,1,1,1,1,20260101,20261231\n",
  "calendar_dates.txt": "service_id,date,exception_type\nS,20261026,2\n",
};
import {
  publishedServiceDates,
  scheduleScope,
  type CompiledRoute,
} from "~/infrastructure/gtfs/schedules/artifacts";
import { buildSchedulePacks } from "~/infrastructure/gtfs/schedules/packBuild";
/** A catalog entry and asset reader for compiled routes, each pack named by its content hash. */
function packedAgency(
  agencyId: string,
  compiled: ReadonlyMap<string, CompiledRoute>,
  targetBytes?: number,
) {
  const { packs, routes } = buildSchedulePacks(agencyId, compiled, {
    maxBytes: Infinity,
    targetBytes,
  });
  const byPath = new Map(
    packs.map((pack) => [`/generated/gtfs-schedules/${agencyId}/${pack.hash}.json`, pack.text]),
  );
  return {
    entry: {
      sourceHash: "x",
      serviceDates: publishedServiceDates(packs.flatMap((pack) => pack.calendars))!,
      packs: packs.map(({ hash, bytes }) => ({ hash, bytes })),
      routes,
    },
    readAsset: async (path: string) => new Response(byPath.get(path)),
  };
}
async function lookupFor(route: CompiledRoute, now: string) {
  const { entry, readAsset } = packedAgency("sample", new Map([["R", route]]));
  return createStaticScheduleResolver({
    catalog: { version: 2, agencies: { sample: entry } },
    cache: createVersionedAssetCache({ readAsset }),
  })("sample", "America/Toronto", () => Date.parse(now));
}
it("selects the active static board and respects exceptions and postmidnight service days", async () => {
  const future = {
    ...files,
    "calendar.txt": files["calendar.txt"].replace("20260101,20261231", "20261102,20261231"),
    "stop_times.txt": files["stop_times.txt"].replaceAll("25:0", "26:0"),
  };
  const old = { ...files, "calendar.txt": files["calendar.txt"].replace("20261231", "20261101") };
  const route = (await compileGtfsSchedules([gtfsZip(old), gtfsZip(future)])).get("R")!;
  const lookup = await lookupFor(route, "2026-10-26T05:00:00Z");
  const request = {
    tripId: "T",
    routeId: "R",
    stopId: "P",
    stopSequence: 1,
    startDate: "20261025",
  };
  const result = await Effect.runPromise(
    lookup([request, { ...request, startDate: "20261026" }, { ...request, stopId: "unknown" }]),
  );
  expect(result.get(scheduledStopKey(request))).toEqual({
    stopId: "P",
    arrivalTime: Date.parse("2026-10-26T05:00:00Z"),
    departureTime: Date.parse("2026-10-26T05:01:00Z"),
    tripStartTime: Date.parse("2026-10-26T05:01:00Z"),
  });
  expect(result.has(scheduledStopKey({ ...request, startDate: "20261026" }))).toBe(false);
});
it("finds tomorrow's undated trip before midnight", async () => {
  const early = {
    ...files,
    "stop_times.txt": files["stop_times.txt"].replaceAll("25:0", "00:1"),
  };
  const route = (await compileGtfsSchedules([gtfsZip(early)])).get("R")!;
  const lookup = await lookupFor(route, "2026-11-12T04:50:00Z");
  const request = { tripId: "T", routeId: "R", stopId: "P", stopSequence: 1 };
  const result = await Effect.runPromise(lookup([request]));
  expect(result.get(scheduledStopKey(request))?.departureTime).toBe(
    Date.parse("2026-11-12T05:11:00Z"),
  );
});

import { prepareScheduledPredictions } from "~/infrastructure/realtime/scheduledPredictions";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
  encodeSignedVarintField,
} from "../helpers/gtfs-rt-binary";

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneObsoleteSchedules, publishSchedules } from "../../scripts/lib/schedule-publication";
it("publishes deterministic schedules and retires obsolete assets without removing another agency", async () => {
  const root = mkdtempSync(join(tmpdir(), "schedule-publication-"));
  try {
    const catalogFile = join(root, "catalog.json"),
      publicDir = join(root, "public");
    const eligible = new Set(["north", "south"]);
    const publish = (agencyId: string) =>
      publishSchedules({
        agencyId,
        sourceHash: "same-board",
        archives: [gtfsZip(files)],
        scope: { routeTypes: new Set([3]), routeIdField: "id" },
        catalogFile,
        publicDir,
        eligible: (id) => eligible.has(id),
      });
    await publish("north");
    await publish("south");
    const before = readFileSync(catalogFile, "utf8");
    await publish("north");
    expect(readFileSync(catalogFile, "utf8")).toBe(before);
    eligible.delete("north");
    await publish("south");
    const catalog = JSON.parse(readFileSync(catalogFile, "utf8"));
    expect(Object.keys(catalog.agencies)).toEqual(["south"]);
    expect(readdirSync(join(publicDir, "generated/gtfs-schedules/north"))).toEqual([]);
    expect(readdirSync(join(publicDir, "generated/gtfs-schedules/south"))).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("retires an agency's schedules once it stops reading them, and touches nothing else", async () => {
  const root = mkdtempSync(join(tmpdir(), "schedule-prune-"));
  try {
    const catalogFile = join(root, "catalog.json"),
      publicDir = join(root, "public");
    const eligible = new Set(["north", "south"]);
    for (const agencyId of ["north", "south"])
      await publishSchedules({
        agencyId,
        sourceHash: "board",
        archives: [gtfsZip(files)],
        scope: { routeTypes: new Set([3]), routeIdField: "id" },
        catalogFile,
        publicDir,
        eligible: (id) => eligible.has(id),
      });
    const unrelated = join(publicDir, "unrelated.json");
    writeFileSync(unrelated, "{}");
    const options = { catalogFile, publicDir, eligible: (id: string) => eligible.has(id) };
    eligible.delete("north");

    const planned = pruneObsoleteSchedules({ ...options, dryRun: true });
    expect(planned.agencies).toEqual(["north"]);
    expect(planned.files).toHaveLength(1);
    expect(existsSync(planned.files[0]!)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(catalogFile, "utf8")).agencies)).toEqual([
      "north",
      "south",
    ]);

    pruneObsoleteSchedules(options);
    expect(Object.keys(JSON.parse(readFileSync(catalogFile, "utf8")).agencies)).toEqual(["south"]);
    expect(existsSync(join(publicDir, "generated/gtfs-schedules/north"))).toBe(false);
    expect(readdirSync(join(publicDir, "generated/gtfs-schedules/south"))).toHaveLength(1);
    expect(readFileSync(unrelated, "utf8")).toBe("{}");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("scopes routes by their identity within a namespaced feed", async () => {
  const compiled = await compileGtfsSchedules([gtfsZip(files)], [{ idNamespace: "north" }], {
    routeTypes: new Set([3]),
    excludedRouteIds: ["north:R"],
  });
  expect([...compiled.keys()]).toEqual([]);
});
it("publishes only the routes a board lists, unless a feed reads the whole timetable", () => {
  const feed = {
    kind: "trip_updates",
    url: "https://sample.test/trips",
    format: "protobuf",
    untrackedTrips: "timetable",
    untrackedTripRouteIds: ["M", "R"],
  } as const;
  const scope = { includedRouteIds: ["R", "S"] };
  expect(scheduleScope(scope, [feed])).toEqual({ ...scope, topologyRouteIds: ["M", "R"] });
  expect(scheduleScope(scope, [{ ...feed, timetableDuringOutage: true }])).toBe(scope);
});
it("narrows to named routes by the ID topology gives them", async () => {
  const routes = "route_id,route_short_name,route_type\nR,201,3\nQ,202,3\n";
  const trips = "route_id,service_id,trip_id\nR,S,T\nQ,S,U\n";
  const archive = gtfsZip({ ...files, "routes.txt": routes, "trips.txt": trips });
  const scope = { routeTypes: new Set([3]), topologyRouteIds: ["201"] };
  const compiled = await compileGtfsSchedules([archive], undefined, {
    ...scope,
    routeIdField: "short_name",
  });
  expect([...compiled.keys()]).toEqual(["R"]);
});
it("resolves a public stop code within its feed namespace and gives direct IDs precedence", async () => {
  const options = await Effect.runPromise(
    prepareScheduledPredictions(new Uint8Array(), {
      idNamespace: "north",
      stopIdAliases: "static-code",
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(),
          stopIds: new Set(["north:P", "south:Q", "north:DIRECT"]),
          stopsByCode: new Map([
            ["CODE", ["north:P", "south:Q"]],
            ["DIRECT", ["north:P"]],
          ]),
        }),
    }),
  );
  expect(options.stopAliases).toEqual(new Map([["north:CODE", "north:P"]]));
});

it.each([0, 1])(
  "resolves frequency instances only with a published start, respecting exact_times=%s",
  async (exact) => {
    const archive = gtfsZip({
      ...files,
      "stop_times.txt": files["stop_times.txt"].replace("25:00:00,25:01:00", "08:00:00,08:00:00"),
      "frequencies.txt": `trip_id,start_time,end_time,headway_secs,exact_times\nT,08:00:00,10:00:00,600,${exact}\n`,
    });
    const route = (await compileGtfsSchedules([archive])).get("R")!;
    const lookup = await lookupFor(route, "2026-10-25T12:00:00Z");
    const request = {
      tripId: "T",
      routeId: "R",
      stopId: "P",
      stopSequence: 1,
      startDate: "20261025",
      startTime: "08:07:00",
    };
    const result = await Effect.runPromise(lookup([request, { ...request, startTime: undefined }]));
    expect(result.get(scheduledStopKey(request))).toEqual(
      exact === 0
        ? {
            stopId: "P",
            arrivalTime: Date.parse("2026-10-25T12:07:00Z"),
            departureTime: Date.parse("2026-10-25T12:07:00Z"),
            tripStartTime: Date.parse("2026-10-25T12:07:00Z"),
          }
        : undefined,
    );
    expect(result.has(scheduledStopKey({ ...request, startTime: undefined }))).toBe(false);
  },
);

it("rejects a guarded header-only trip feed before stop filters can imply a live empty board", async () => {
  const bytes = encodeFeed(1794310000, []);
  await expect(
    Effect.runPromise(
      prepareScheduledPredictions(bytes, { emptyTripUpdates: "error", stopIds: new Set(["P"]) }),
    ),
  ).rejects.toThrow("upstream feed is empty");
  expect(await Effect.runPromise(prepareScheduledPredictions(bytes, {}))).toMatchObject({});
});

/** One untracked, delay-free prediction per trip unless the case says otherwise. */
function untrackedFeed(time: number, startDate: string | undefined) {
  const trips = [
    { id: "T" },
    { id: "renumbered" },
    { id: "new-route", route: "R2" },
    { id: "tracked" },
    { id: "delayed", delay: 90 },
    { id: "off-timetable", published: time - 120_000 },
  ];
  return encodeFeed(
    time / 1000,
    trips.map(({ id, route = "R", delay, published }) => {
      const event = concatBuffers(
        encodeVarintField(2, time / 1000 + 300),
        ...(delay === undefined ? [] : [encodeSignedVarintField(1, delay)]),
        ...(published === undefined ? [] : [encodeVarintField(4, published / 1000)]),
      );
      const descriptor = concatBuffers(
        encodeString(1, id),
        encodeString(5, route),
        ...(startDate ? [encodeString(3, startDate)] : []),
      );
      const stop = concatBuffers(
        encodeVarintField(1, 1),
        encodeMessage(3, event),
        encodeString(4, "P"),
      );
      const update = concatBuffers(encodeMessage(1, descriptor), encodeMessage(2, stop));
      return encodeMessage(2, concatBuffers(encodeString(1, id), encodeMessage(3, update)));
    }),
  );
}

const PROVEN = ["delayed", "off-timetable", "tracked"];

it("keeps only proven live calls after the last published date when none can be matched", async () => {
  const now = "2027-01-05T15:00:00Z";

  const kept = PROVEN;

  const route = (await compileGtfsSchedules([gtfsZip(files)])).get("R")!;
  const bytes = untrackedFeed(Date.parse(now), "20270105");
  const options = await Effect.runPromise(
    prepareScheduledPredictions(bytes, {
      trackedTripIds: new Set(["tracked"]),
      dropOutsideScheduleDates: true,
      getScheduledStopTimes: await lookupFor(route, now),
    }),
  );
  for (const trips of [
    decodeGtfsRealtimeSync(bytes, options).tripUpdates,
    decodeStationTripUpdates(bytes, new Set(["P"]), undefined, options),
  ])
    expect(trips.map((trip) => trip.tripId).sort()).toEqual(kept);
});

/** Whether one untracked, delay-free departure survives against a board spanning `from` to `to`. */
async function shown(call: {
  from: string;
  to: string;
  predicted: string;
  trip?: string;
  startDate?: string;
}) {
  const board = {
    ...files,
    "calendar.txt": files["calendar.txt"].replace("20260101,20261231", `${call.from},${call.to}`),
  };
  const route = (await compileGtfsSchedules([gtfsZip(board)])).get("R")!;
  const time = Date.parse(call.predicted) / 1000;
  const descriptor = concatBuffers(
    encodeString(1, call.trip ?? "T"),
    encodeString(5, "R"),
    ...(call.startDate ? [encodeString(3, call.startDate)] : []),
  );
  const stop = concatBuffers(
    encodeVarintField(1, 1),
    encodeMessage(3, encodeVarintField(2, time)),
    encodeString(4, "P"),
  );
  const update = concatBuffers(encodeMessage(1, descriptor), encodeMessage(2, stop));
  const bytes = encodeFeed(time, [
    encodeMessage(2, concatBuffers(encodeString(1, "E"), encodeMessage(3, update))),
  ]);
  const options = await Effect.runPromise(
    prepareScheduledPredictions(bytes, {
      trackedTripIds: new Set(),
      dropOutsideScheduleDates: true,
      getScheduledStopTimes: await lookupFor(route, call.predicted),
    }),
  );
  return decodeGtfsRealtimeSync(bytes, options).tripUpdates.length === 1;
}

// T departs at 25:01, so its last run is 01:01 Toronto time on the day after the board ends.
const year = { from: "20260101", to: "20261231" };
const unmatched = { trip: "renumbered" };

it.each([
  ["a late run past the last date's midnight", year, "2027-01-01T06:03:00Z", {}, true],
  ["an unmatched call past that midnight", year, "2027-01-01T06:03:00Z", unmatched, false],
  ["a late evening on the last date", year, "2027-01-01T04:30:00Z", unmatched, true],
  [
    "a start date before the board",
    { from: "20260601", to: "20261231" },
    "2026-06-01T16:00:00Z",
    { ...unmatched, startDate: "20260531" },
    false,
  ],
  [
    "the last hour when clocks spring forward next day",
    { from: "20260101", to: "20260307" },
    "2026-03-08T04:30:00Z",
    unmatched,
    true,
  ],
  [
    "the day before the first date",
    { from: "20260601", to: "20261231" },
    "2026-05-31T16:00:00Z",
    unmatched,
    false,
  ],
  [
    "the hour after midnight when clocks fall back next day",
    { from: "20260101", to: "20261031" },
    "2026-11-01T04:30:00Z",
    unmatched,
    false,
  ],
])("judges %s by its service day", async (_, board, predicted, call, expected) => {
  expect(await shown({ ...board, predicted, ...call })).toBe(expected);
});
const NOON = Date.parse("2026-10-26T16:00:00Z");

async function publishedLookup(archives: readonly Uint8Array[]) {
  const root = mkdtempSync(join(tmpdir(), "schedule-publication-"));
  // Every asset read is a platform subrequest, so a cold isolate's reads are what to count.
  let reads = 0;
  const catalogFile = join(root, "catalog.json");
  await publishSchedules({
    agencyId: "sample",
    sourceHash: "board",
    archives,
    scope: { routeTypes: new Set([3]), routeIdField: "short_name" },
    catalogFile,
    publicDir: root,
    eligible: () => true,
  });
  const lookup = createStaticScheduleResolver({
    catalog: JSON.parse(readFileSync(catalogFile, "utf8")),
    cache: createVersionedAssetCache({
      readAsset: async (path) => {
        reads += 1;
        return new Response(readFileSync(join(root, path)));
      },
    }),
  })("sample", "America/Toronto", () => NOON);
  return {
    lookup,
    reads: () => reads,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

it("resolves the literal trip identity constructor from a published pack", async () => {
  const tripId = "constructor";

  const { lookup, dispose } = await publishedLookup([
    gtfsZip({
      ...files,
      "trips.txt": files["trips.txt"].replace(",T\n", "," + tripId + "\n"),
      "stop_times.txt": files["stop_times.txt"].replace("T,P,", tripId + ",P,"),
      "routes.txt": "route_id,route_short_name,route_type\nR,R,3\n",
    }),
  ]);
  try {
    const request = { tripId, routeId: "R", stopId: "P", stopSequence: 1, startDate: "20261027" };
    const result = await Effect.runPromise(lookup([request, { ...request, tripId: "other" }]));
    expect(result.size).toBe(1);
    expect(result.get(scheduledStopKey(request))).toMatchObject({ stopId: "P" });
  } finally {
    dispose();
  }
});

it("refuses a pack that belongs to another agency", async () => {
  const route = (await compileGtfsSchedules([gtfsZip(files)])).get("R")!;
  const foreign = packedAgency("elsewhere", new Map([["R", route]]));
  const lookup = createStaticScheduleResolver({
    catalog: { version: 2, agencies: { sample: foreign.entry } },
    cache: createVersionedAssetCache({
      readAsset: async () =>
        foreign.readAsset(
          `/generated/gtfs-schedules/elsewhere/${foreign.entry.packs[0]!.hash}.json`,
        ),
    }),
  })("sample", "America/Toronto", () => Date.parse("2026-10-26T16:00:00Z"));

  await expect(
    Effect.runPromise(
      lookup([{ tripId: "T", routeId: "R", stopId: "P", stopSequence: 1, startDate: "20261026" }]),
    ),
  ).rejects.toThrow("scope mismatch");
});

it("keeps calls without a time, and times earlier than the call before, exact through delta coding", async () => {
  const route: CompiledRoute = {
    services: {
      S: { start: "20260101", end: "20261231", days: "1111111", exceptions: {} },
    },
    trips: {
      T: [
        {
          service: "S",
          calls: [
            [1, "A", null, 28800, true],
            [2, "B", 28700, 28700, true],
            [3, "C", null, null, true],
            [4, "D", 28900, null, true],
          ],
          frequencies: [],
        },
      ],
    },
  };
  const lookup = await lookupFor(route, "2026-10-27T14:00:00Z");
  const call = (stopSequence: number) => ({
    tripId: "T",
    routeId: "R",
    stopSequence,
    startDate: "20261027",
  });
  const result = await Effect.runPromise(lookup([1, 2, 3, 4].map(call)));
  const midnight = Date.parse("2026-10-27T04:00:00Z");
  const start = midnight + 28800 * 1000;
  expect([1, 2, 3, 4].map((sequence) => result.get(scheduledStopKey(call(sequence))))).toEqual([
    { stopId: "A", departureTime: start, tripStartTime: start },
    {
      stopId: "B",
      arrivalTime: midnight + 28700 * 1000,
      departureTime: midnight + 28700 * 1000,
      tripStartTime: start,
    },
    { stopId: "C", tripStartTime: start },
    { stopId: "D", arrivalTime: midnight + 28900 * 1000, tripStartTime: start },
  ]);
});
it("lists a route's calls at requested stops, marking a loop's first departure and its ending arrival", async () => {
  const loop = {
    ...files,
    "trips.txt": "route_id,service_id,trip_id\nR,S,early\nR,S,late\nR,off,holiday\n",
    "stops.txt":
      "stop_id,stop_name,stop_lat,stop_lon\nH,Hub,45,-73\nM,Middle,45,-73\nX,Elsewhere,45,-73\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n" +
      "early,H,1,08:00:00,08:00:00\nearly,M,2,08:10:00,08:10:00\nearly,H,3,08:40:00,08:40:00\n" +
      "late,H,1,09:00:00,09:00:00\nlate,X,2,09:10:00,09:10:00\nlate,H,3,09:40:00,09:40:00\n" +
      "holiday,H,1,10:00:00,10:00:00\nholiday,H,2,10:40:00,10:40:00\n",
    "calendar.txt": files["calendar.txt"] + "off,1,1,1,1,1,1,1,20260101,20261231\n",
    "calendar_dates.txt": "service_id,date,exception_type\noff,20260715,2\n",
  };
  const route = (await compileGtfsSchedules([gtfsZip(loop)])).get("R")!;
  const lookup = await lookupFor(route, "2026-07-15T13:00:00Z");
  const calls = await Effect.runPromise(lookup.callsAt!(["R", "unknown"], new Set(["H", "M"])));
  const today = calls.filter((call) => call.time < Date.parse("2026-07-16T04:00:00Z"));
  const at = (clock: string) => Date.parse(`2026-07-15T${clock}:00-04:00`);
  expect(today.filter((call) => call.time > at("00:00")).sort((a, b) => a.time - b.time)).toEqual([
    {
      tripId: "early",
      routeId: "R",
      stopId: "H",
      stopSequence: 1,
      time: at("08:00"),
      first: true,
      boardable: true,
    },
    {
      tripId: "early",
      routeId: "R",
      stopId: "M",
      stopSequence: 2,
      time: at("08:10"),
      first: false,
      boardable: true,
    },
    {
      tripId: "early",
      routeId: "R",
      stopId: "H",
      stopSequence: 3,
      time: at("08:40"),
      first: false,
      boardable: false,
    },
    {
      tripId: "late",
      routeId: "R",
      stopId: "H",
      stopSequence: 1,
      time: at("09:00"),
      first: true,
      boardable: true,
    },
    {
      tripId: "late",
      routeId: "R",
      stopId: "H",
      stopSequence: 3,
      time: at("09:40"),
      first: false,
      boardable: false,
    },
  ]);
});

it("lists the trips running between two instants, whichever service day they belong to", async () => {
  const trip = (id: string, start: string, end: string) =>
    `${id},P,1,${start},${start}\n${id},Q,2,${end},${end}\n`;
  const route = (
    await compileGtfsSchedules([
      gtfsZip({
        ...files,
        "trips.txt": "route_id,service_id,trip_id\nR,S,evening\nR,S,overnight\nR,S,morning\n",
        "stops.txt": files["stops.txt"] + "Q,Quay,45,-73\n",
        "stop_times.txt":
          "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n" +
          trip("evening", "20:00:00", "20:30:00") +
          trip("overnight", "24:50:00", "25:20:00") +
          trip("morning", "06:00:00", "06:30:00"),
      }),
    ])
  ).get("R")!;
  const lookup = await lookupFor(route, "2026-07-15T05:00:00Z");
  const at = (clock: string) => Date.parse(`2026-07-15T${clock}:00-04:00`);
  const trips = await Effect.runPromise(lookup.tripsBetween!(["R"], at("01:00"), at("02:00")));
  expect(trips.map(({ tripId, routeId }) => [tripId, routeId])).toEqual([["overnight", "R"]]);
  const [{ startsAt, calls }] = trips as [(typeof trips)[number]];
  expect(calls.map((call) => [call.stopId, startsAt + call.departure! * 1000])).toEqual([
    ["P", at("00:50")],
    ["Q", at("01:20")],
  ]);
  expect(
    await Effect.runPromise(
      lookup.stopsByTrip!([
        { tripId: "overnight", routeId: "R" },
        { tripId: "unknown", routeId: "R" },
      ]),
    ),
  ).toEqual(
    new Map([
      [
        "overnight",
        new Map([
          [1, "P"],
          [2, "Q"],
        ]),
      ],
    ]),
  );
  // A feed can keep running trips its calendar removed that day.
  const holiday = await lookupFor(route, "2026-10-26T12:00:00Z");
  const removed = (ignore?: true) => {
    const day = (clock: string) => Date.parse(`2026-10-26T${clock}:00-04:00`);
    return Effect.runPromise(holiday.tripsBetween!(["R"], day("06:00"), day("06:30"), ignore));
  };
  expect(await removed()).toEqual([]);
  expect(await removed(true)).toMatchObject([{ tripId: "morning", isRemoved: true }]);
});

/** One route and trip per service id, on calendars that end where each row says. */
function datedBoard(ends: Record<string, string>, exceptions = "") {
  const ids = Object.keys(ends);
  return gtfsZip({
    ...files,
    "routes.txt": `route_id,route_type\n${ids.map((id) => `${id},3`).join("\n")}\n`,
    "trips.txt": `route_id,service_id,trip_id\n${ids.map((id) => `${id},${id},${id}`).join("\n")}\n`,
    "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${ids.map((id) => `${id},P,1,08:00:00,08:00:00`).join("\n")}\n`,
    "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${ids
      .filter((id) => ends[id])
      .map((id) => `${id},1,1,1,1,1,1,1,20260101,${ends[id]}`)
      .join("\n")}\n`,
    "calendar_dates.txt": `service_id,date,exception_type\n${exceptions}`,
  });
}
const NIGHT_RUN = Date.parse("2026-12-18T04:00:00Z");

it("drops service that has ended and keeps what can still run", async () => {
  const compiled = await compileGtfsSchedules([
    datedBoard(
      { ended: "20261215", lastNight: "20261216", later: "20270613", extra: "", spent: "" },
      "extra,20270101,1\nspent,20261201,1\n",
    ),
  ]);

  const current = pruneEndedService(compiled, NIGHT_RUN);

  expect([...current.keys()]).toEqual(["extra", "lastNight", "later"]);
});

it.each([-90])(
  "joins only explicit live delays (%s seconds) through both departure paths and resolves unique stop codes before filtering",
  async (delay) => {
    const event = encodeMessage(3, encodeSignedVarintField(1, delay));
    const stop = concatBuffers(encodeVarintField(1, 1), event, encodeString(4, "CODE"));
    const descriptor = concatBuffers(
      encodeString(1, "T"),
      encodeString(5, "R"),
      encodeString(3, "20261025"),
    );
    // Deliberately put the descriptor after the stop update.
    const bytes = encodeFeed(1800000000, [
      encodeMessage(
        2,
        concatBuffers(
          encodeString(1, "E"),
          encodeMessage(3, concatBuffers(encodeMessage(2, stop), encodeMessage(1, descriptor))),
        ),
      ),
    ]);
    const expected = Date.parse("2026-10-25T14:00:00Z");
    const options = await Effect.runPromise(
      prepareScheduledPredictions(bytes, {
        predictionTimeSource: "static-with-delay",
        stopIdAliases: "static-code",
        stopIds: new Set(["P"]),
        getSourceAgencyScope: () =>
          Effect.succeed({
            routeIds: new Set(["R"]),
            stopIds: new Set(["P"]),
            stopsByCode: new Map([
              ["CODE", ["P"]],
              ["AMB", ["A", "B"]],
            ]),
          }),
        getScheduledStopTimes: (requests) => {
          expect(requests).toEqual([
            expect.objectContaining({
              tripId: "T",
              routeId: "R",
              stopId: "P",
              startDate: "20261025",
              stopSequence: 1,
            }),
          ]);
          return Effect.succeed(
            new Map(
              requests.map((request) => [
                scheduledStopKey(request),
                { stopId: "P", departureTime: expected },
              ]),
            ),
          );
        },
      }),
    );
    const general = decodeGtfsRealtimeSync(bytes, {
      ...options,
      stopIds: new Set(["P"]),
    }).tripUpdates;
    const station = decodeStationTripUpdates(bytes, new Set(["P"]), undefined, options);
    expect(general).toHaveLength(1);
    expect(station).toHaveLength(1);
    expect(general[0]).toMatchObject({
      stopId: "P",
      predictedTime: expected + delay * 1000,
      delaySeconds: delay,
      isRealtime: true,
    });
    expect(station[0]).toMatchObject({
      stopId: "P",
      predictedTime: expected + delay * 1000,
      delaySeconds: delay,
      isRealtime: true,
    });
    expect(decodeStationTripUpdates(bytes, new Set(["P"]))).toEqual([]);
  },
);

it("reads a removed date's weekly pattern only for a request that asks for it", async () => {
  const route = (await compileGtfsSchedules([gtfsZip(files)])).get("R")!;
  const lookup = await lookupFor(route, "2026-10-26T20:00:00Z");
  const request = {
    tripId: "T",
    routeId: "R",
    stopId: "P",
    stopSequence: 1,
    startDate: "20261026",
  };
  const live = { ...request, ignoreCalendarRemovals: true as const };
  expect((await Effect.runPromise(lookup([request]))).size).toBe(0);
  expect((await Effect.runPromise(lookup([live]))).get(scheduledStopKey(live))?.departureTime).toBe(
    Date.parse("2026-10-27T05:01:00Z"),
  );
});

it("finds a call by its stop when the timetable skips the feed's sequence", async () => {
  const route = (
    await compileGtfsSchedules([
      gtfsZip({
        ...files,
        "stop_times.txt": `${files["stop_times.txt"]}T,Hub,3,25:10:00,25:15:00\nT,Loop,4,25:20:00,25:20:00\nT,Loop,6,25:30:00,25:30:00\n`,
      }),
    ])
  ).get("R")!;
  const lookup = await lookupFor(route, "2026-10-25T20:00:00Z");
  const call = (stopId: string, stopSequence: number) => ({
    tripId: "T",
    routeId: "R",
    stopId,
    stopSequence,
    startDate: "20261025",
  });
  const hub = call("Hub", 2);
  const result = await Effect.runPromise(lookup([hub, call("Loop", 5), call("Hub", 4)]));
  expect([...result.keys()]).toEqual([scheduledStopKey(hub)]);
  expect(result.get(scheduledStopKey(hub))?.departureTime).toBe(Date.parse("2026-10-26T05:15:00Z"));
});

it("tells the days each route runs, and nothing past its own calendar", async () => {
  const weekdays = {
    ...files,
    "routes.txt": "route_id,route_type\nR,3\nQ,3\n",
    "trips.txt": "route_id,service_id,trip_id\nR,S,T\nQ,W,U\n",
    "stop_times.txt": `${files["stop_times.txt"]}U,P,1,08:00:00,08:00:00\n`,
    "calendar.txt": `${files["calendar.txt"]}W,1,1,1,1,1,0,0,20260101,20261030\n`,
  };
  const { entry, readAsset } = packedAgency(
    "sample",
    await compileGtfsSchedules([gtfsZip(weekdays)]),
  );
  const lookup = createStaticScheduleResolver({
    catalog: {
      version: 2,
      agencies: { sample: { ...entry, routeAliases: { "Route Q": ["Q"] } } },
    },
    cache: createVersionedAssetCache({ readAsset }),
  })("sample", "America/Toronto", () => Date.parse("2026-10-24T12:00:00Z"));
  const days = await Effect.runPromise(lookup.routeDays!());
  const on = (route: string) =>
    ["2026-10-23", "2026-10-24", "2026-10-26", "2026-11-02"].map((date) => days.get(route)!(date));

  expect(on("R")).toEqual([true, true, false, true]);
  expect(on("Route Q")).toEqual([true, false, true, undefined]);
});
