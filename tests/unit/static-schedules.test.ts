import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { gtfsZip } from "../helpers/gtfsArchive";
import { compileGtfsSchedules } from "~/infrastructure/gtfs/schedules/compile";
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
  type ScheduleArtifact,
} from "~/infrastructure/gtfs/schedules/artifacts";
async function lookupFor(route: ScheduleArtifact, now: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ ...route, agencyId: "sample" }));
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  return createStaticScheduleResolver({
    catalog: {
      version: 1,
      agencies: {
        sample: {
          sourceHash: "x",
          serviceDates: publishedServiceDates(Object.values(route.services))!,
          routes: { R: [{ hash, bytes: bytes.length }] },
        },
      },
    },
    cache: createVersionedAssetCache({ readAsset: async () => new Response(bytes) }),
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
it.each([0, -90, 120])(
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
it("never predicts from an empty stop-time event or from a trip start time", async () => {
  const descriptor = concatBuffers(
    encodeString(1, "T"),
    encodeString(5, "R"),
    encodeString(2, "12:00:00"),
  );
  const stop = concatBuffers(
    encodeVarintField(1, 1),
    encodeMessage(3, new Uint8Array()),
    encodeString(4, "P"),
  );
  const bytes = encodeFeed(1800000000, [
    encodeMessage(
      2,
      encodeMessage(3, concatBuffers(encodeMessage(1, descriptor), encodeMessage(2, stop))),
    ),
  ]);
  const options = await Effect.runPromise(
    prepareScheduledPredictions(bytes, {
      predictionTimeSource: "static-with-delay",
      getScheduledStopTimes: () => {
        throw new Error("must not request a schedule without live delay");
      },
    }),
  );
  expect(decodeGtfsRealtimeSync(bytes, options).tripUpdates).toEqual([]);
  expect(decodeStationTripUpdates(bytes, undefined, undefined, options)).toEqual([]);
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
it("never follows a link out of the schedule directory or removes a file that is not a shard", () => {
  const root = mkdtempSync(join(tmpdir(), "schedule-prune-links-"));
  try {
    const catalogFile = join(root, "catalog.json"),
      publicDir = join(root, "public"),
      schedules = join(publicDir, "generated/gtfs-schedules"),
      outside = join(root, "outside");
    mkdirSync(join(schedules, "kept"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(catalogFile, JSON.stringify({ version: 1, agencies: {} }));
    writeFileSync(join(outside, `${"a".repeat(64)}.json`), "{}");
    symlinkSync(outside, join(schedules, "linked"));
    writeFileSync(join(schedules, "kept", "notes.txt"), "keep");
    writeFileSync(join(schedules, "kept", `${"b".repeat(64)}.json`), "{}");

    pruneObsoleteSchedules({ catalogFile, publicDir, eligible: () => false });

    expect(readdirSync(outside)).toHaveLength(1);
    expect(readdirSync(join(schedules, "kept"))).toEqual(["notes.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it.each([
  ["excluded from the agency", "excluded,3,mine", { excludedRouteIds: ["excluded"] }],
  ["owned by another source agency", "excluded,3,partner", { sourceAgencyIds: ["mine"] }],
  ["of a mode the agency does not run", "excluded,2,mine", {}],
  ["outside the agency include list", "excluded,3,mine", { includedRouteIds: ["R"] }],
])("publishes no shard or index entry for a route %s", async (_reason, outside, scope) => {
  const root = mkdtempSync(join(tmpdir(), "schedule-publication-"));
  try {
    const catalogFile = join(root, "catalog.json"),
      publicDir = join(root, "public");
    await publishSchedules({
      agencyId: "north",
      sourceHash: "board",
      archives: [
        gtfsZip({
          ...files,
          "routes.txt": `route_id,route_type,agency_id\nR,3,mine\n${outside}\n`,
          "trips.txt": files["trips.txt"] + "excluded,S,X\n",
          "stop_times.txt": files["stop_times.txt"] + "X,P,1,08:00:00,08:00:00\n",
        }),
      ],
      scope: { routeTypes: new Set([3]), routeIdField: "id", ...scope },
      catalogFile,
      publicDir,
      eligible: () => true,
    });
    const catalog = JSON.parse(readFileSync(catalogFile, "utf8"));
    expect(Object.keys(catalog.agencies.north.routes)).toEqual(["R"]);
    const shards = readdirSync(join(publicDir, "generated/gtfs-schedules/north"));
    expect(shards).toEqual([`${catalog.agencies.north.routes.R[0].hash}.json`]);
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
it.each(["constructor", "__proto__"])(
  "keeps the literal trip identity %s in the published schedule model",
  async (tripId) => {
    const archive = gtfsZip({
      ...files,
      "trips.txt": files["trips.txt"].replace(",T\n", "," + tripId + "\n"),
      "stop_times.txt": files["stop_times.txt"].replace("T,P,", tripId + ",P,"),
    });
    const data = (await compileGtfsSchedules([archive])).get("R")!;
    expect(Object.keys(data.trips)).toEqual([tripId]);
    expect(data.trips[tripId][0].calls[0]).toEqual([1, "P", 90000, 90060, true]);
  },
);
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

it("lets an explicit stop override win over a public stop code that matches its key", async () => {
  const options = await Effect.runPromise(
    prepareScheduledPredictions(new Uint8Array(), {
      stopIdAliases: "static-code",
      stopIdOverrides: { CODE: "OVERRIDE" },
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(),
          stopIds: new Set(["P", "OVERRIDE"]),
          stopsByCode: new Map([["CODE", ["P"]]]),
        }),
    }),
  );
  expect(options.stopAliases).toEqual(new Map([["CODE", "OVERRIDE"]]));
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

it("joins an omitted realtime route before resolving a delayed call through both departure paths", async () => {
  const bytes = encodeFeed(1800000000, [
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "E"),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, encodeString(1, "T")),
            encodeMessage(
              2,
              concatBuffers(
                encodeVarintField(1, 2),
                encodeString(4, "P"),
                encodeMessage(3, encodeSignedVarintField(1, 30)),
              ),
            ),
          ),
        ),
      ),
    ),
  ]);
  const tripRoutes = new Map([["T", { routeId: "R", directionId: 0 }]]);
  const options = await Effect.runPromise(
    prepareScheduledPredictions(bytes, {
      predictionTimeSource: "static-with-delay",
      tripRoutes,
      getScheduledStopTimes: (requests) =>
        Effect.succeed(
          new Map(
            requests.map((request) => [
              scheduledStopKey(request),
              { stopId: "P", departureTime: 1800000000000 },
            ]),
          ),
        ),
    }),
  );
  expect(decodeGtfsRealtimeSync(bytes, { ...options, tripRoutes }).tripUpdates).toEqual([
    expect.objectContaining({ routeId: "R", stopId: "P", predictedTime: 1800000030000 }),
  ]);
  expect(decodeStationTripUpdates(bytes, new Set(["P"]), tripRoutes, options)).toEqual([
    expect.objectContaining({ routeId: "R", stopId: "P", predictedTime: 1800000030000 }),
  ]);
});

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
const EVERY = ["T", "delayed", "new-route", "off-timetable", "renumbered", "tracked"];

it.each([
  ["after the last published date", "2027-01-05T15:00:00Z", "20270105", PROVEN],
  ["after it, without a start date", "2027-01-01T15:00:00Z", undefined, PROVEN],
  ["on the last published date", "2026-12-31T15:00:00Z", "20261231", EVERY],
])("keeps only proven live calls %s when none can be matched", async (_, now, startDate, kept) => {
  const route = (await compileGtfsSchedules([gtfsZip(files)])).get("R")!;
  const bytes = untrackedFeed(Date.parse(now), startDate);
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

it("places a trip's start from a drop-off-only call without offering its times", async () => {
  const board = {
    ...files,
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,arrival_time,departure_time,pickup_type\n" +
      "T,P,1,10:00:00,10:00:00,0\nT,Q,2,11:00:00,11:00:00,1\n",
  };
  const route = (await compileGtfsSchedules([gtfsZip(board)])).get("R")!;
  const lookup = await lookupFor(route, "2026-10-27T14:10:00Z");
  const request = { tripId: "T", routeId: "R", stopId: "Q", stopSequence: 2 };
  const result = await Effect.runPromise(lookup([{ ...request, startDate: "20261027" }]));
  expect([...result.values()]).toEqual([
    { stopId: "Q", tripStartTime: Date.parse("2026-10-27T14:00:00Z") },
  ]);
});

it("bounds each agency by its own published dates on a shared resolver", async () => {
  const resolver = createStaticScheduleResolver({
    catalog: {
      version: 1,
      agencies: Object.fromEntries(
        (
          [
            ["lapsed", "20260101", "20260131"],
            ["current", "20260101", "20261231"],
          ] as const
        ).map(([id, from, to]) => [
          id,
          { sourceHash: "x", serviceDates: { from, to }, routes: {} },
        ]),
      ),
    },
    cache: createVersionedAssetCache({ readAsset: async () => new Response() }),
  });
  const time = Date.parse("2026-06-01T16:00:00Z");
  const covers = (agencyId: string) =>
    resolver(agencyId, "America/Toronto", () => time).coversServiceDate!(time);

  expect([covers("lapsed"), covers("current")]).toEqual([false, true]);
});

it("dates published service by the days that run, not by an empty weekly range", () => {
  expect(
    publishedServiceDates([
      {
        start: "20260101",
        end: "20261231",
        days: "0000000",
        exceptions: { "20260302": 1, "20260309": 1, "20260601": 2 },
      },
    ]),
  ).toEqual({ from: "20260302", to: "20260309" });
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
  ["a timetable repeat past that midnight", year, "2027-01-01T06:01:00Z", {}, false],
  ["an unmatched call past that midnight", year, "2027-01-01T06:03:00Z", unmatched, false],
  ["a late evening on the last date", year, "2027-01-01T04:30:00Z", unmatched, true],
  [
    "a start date inside the board",
    year,
    "2027-01-01T20:00:00Z",
    { ...unmatched, startDate: "20261231" },
    true,
  ],
  [
    "a start date past the board",
    year,
    "2027-01-01T04:30:00Z",
    { ...unmatched, startDate: "20270101" },
    false,
  ],
  [
    "a start date before the board",
    { from: "20260601", to: "20261231" },
    "2026-06-01T16:00:00Z",
    { ...unmatched, startDate: "20260531" },
    false,
  ],
  [
    "the day before the first date",
    { from: "20260601", to: "20261231" },
    "2026-05-31T16:00:00Z",
    unmatched,
    false,
  ],
  ["the first date", { from: "20260601", to: "20261231" }, "2026-06-01T16:00:00Z", unmatched, true],
  [
    "the hour after midnight when clocks fall back next day",
    { from: "20260101", to: "20261031" },
    "2026-11-01T04:30:00Z",
    unmatched,
    false,
  ],
  [
    "the last hour when clocks spring forward next day",
    { from: "20260101", to: "20260307" },
    "2026-03-08T04:30:00Z",
    unmatched,
    true,
  ],
])("judges %s by its service day", async (_, board, predicted, call, expected) => {
  expect(await shown({ ...board, predicted, ...call })).toBe(expected);
});

// Topology folds route 901 into its short name, and a second board versions it as 902.
const shortNamed = (rawId: string, trip: string) => ({
  ...files,
  "routes.txt": `route_id,route_short_name,route_type\n${rawId},A1,3\n`,
  "trips.txt": `route_id,service_id,trip_id\n${rawId},S,${trip}-echo\n${rawId},S,${trip}-moved\n`,
  "stop_times.txt":
    "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n" +
    `${trip}-echo,P,1,12:00:00,12:00:00\n${trip}-moved,P,1,12:00:00,12:00:00\n`,
  "calendar_dates.txt": "service_id,date,exception_type\n",
});
const NOON = Date.parse("2026-10-26T16:00:00Z");

/** Untracked on-time calls: repeats of the timetable, calls off it, and one stating a delay. */
function shortNameFeed(routeId: string | undefined) {
  const calls = ["old", "new"].flatMap((board) => [
    { trip: `${board}-echo`, time: NOON, delay: 0 },
    { trip: `${board}-moved`, time: NOON + 300_000, delay: 0 },
  ]);
  return encodeFeed(
    NOON / 1000,
    [...calls, { trip: "stated", time: NOON, delay: 90 }].map(({ trip, time, delay }) => {
      const descriptor = concatBuffers(
        encodeString(1, trip),
        encodeString(3, "20261026"),
        ...(routeId ? [encodeString(5, routeId)] : []),
      );
      const stop = concatBuffers(
        encodeVarintField(1, 1),
        encodeMessage(
          3,
          concatBuffers(encodeSignedVarintField(1, delay), encodeVarintField(2, time / 1000)),
        ),
        encodeString(4, "P"),
      );
      const update = concatBuffers(encodeMessage(1, descriptor), encodeMessage(2, stop));
      return encodeMessage(2, concatBuffers(encodeString(1, trip), encodeMessage(3, update)));
    }),
  );
}

async function publishedLookup(archives: readonly Uint8Array[]) {
  const root = mkdtempSync(join(tmpdir(), "schedule-publication-"));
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
      readAsset: async (path) => new Response(readFileSync(join(root, path))),
    }),
  })("sample", "America/Toronto", () => NOON);
  return { lookup, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const REPEATS_DROPPED = ["new-moved", "old-moved", "stated"];

it.each([
  { mode: "drop", names: "its short name", routeId: "A1", kept: REPEATS_DROPPED },
  {
    mode: "drop",
    names: "a raw GTFS route id",
    routeId: "901",
    kept: ["new-echo", ...REPEATS_DROPPED],
  },
  {
    mode: "drop",
    names: "no route, joined from topology",
    routeId: undefined,
    kept: REPEATS_DROPPED,
  },
  { mode: "drop-untracked", names: "its short name", routeId: "A1", kept: ["stated"] },
  { mode: "drop-undelayed-trips", names: "its short name", routeId: "A1", kept: ["stated"] },
] as const)(
  "applies $mode on a short-name feed that publishes $names",
  async ({ mode, routeId, kept }) => {
    const { lookup, dispose } = await publishedLookup([
      gtfsZip(shortNamed("901", "old")),
      gtfsZip(shortNamed("902", "new")),
    ]);
    try {
      const bytes = shortNameFeed(routeId);
      const tripRoutes = routeId
        ? undefined
        : new Map(
            ["old-echo", "old-moved", "new-echo", "new-moved", "stated"].map((trip) => [
              trip,
              { routeId: "A1", directionId: 0 },
            ]),
          );
      const options = await Effect.runPromise(
        prepareScheduledPredictions(bytes, {
          scheduleOnlyPredictions: mode,
          trackedTripIds: mode === "drop-undelayed-trips" ? undefined : new Set(),
          tripRoutes,
          getScheduledStopTimes: lookup,
        }),
      );
      for (const trips of [
        decodeGtfsRealtimeSync(bytes, { ...options, tripRoutes }).tripUpdates,
        decodeStationTripUpdates(bytes, new Set(["P"]), tripRoutes, options),
      ])
        expect(trips.map((trip) => trip.tripId).sort()).toEqual(kept);
    } finally {
      dispose();
    }
  },
);

it("bounds new shard reads per lookup and finishes the board once the earlier reads are held", async () => {
  const routeCount = 40;
  const ids = Array.from({ length: routeCount }, (_, index) => index);
  const compiled = await compileGtfsSchedules([
    gtfsZip({
      ...files,
      "routes.txt": `route_id,route_type\n${ids.map((i) => `R${i},3`).join("\n")}\n`,
      "trips.txt": `route_id,service_id,trip_id\n${ids.map((i) => `R${i},S,T${i}`).join("\n")}\n`,
      "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${ids
        .map((i) => `T${i},P,1,10:00:00,10:01:00`)
        .join("\n")}\n`,
    }),
  ]);
  const catalogRoutes: Record<string, { hash: string; bytes: number }[]> = {};
  const byPath = new Map<string, Uint8Array>();
  for (const i of ids) {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...compiled.get(`R${i}`)!, agencyId: "sample" }),
    );
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("");
    catalogRoutes[`R${i}`] = [{ hash, bytes: bytes.length }];
    byPath.set(`/generated/gtfs-schedules/sample/${hash}.json`, bytes);
  }
  let reads = 0;
  const lookup = createStaticScheduleResolver({
    catalog: {
      version: 1,
      agencies: {
        sample: {
          sourceHash: "x",
          serviceDates: { from: "20260101", to: "20261231" },
          routes: catalogRoutes,
        },
      },
    },
    cache: createVersionedAssetCache({
      readAsset: async (path) => {
        reads += 1;
        return new Response(new Blob([byPath.get(path) as BlobPart]));
      },
    }),
  })("sample", "America/Toronto", () => Date.parse("2026-06-01T16:00:00Z"));
  const requests = ids.map((i) => ({
    tripId: `T${i}`,
    routeId: `R${i}`,
    stopId: "P",
    stopSequence: 1,
    startDate: "20260601",
  }));

  await expect(Effect.runPromise(lookup(requests))).rejects.toThrow("still loading");
  expect(reads).toBe(8);

  const resolved = await Effect.runPromise(lookup(requests).pipe(Effect.retry({ times: 5 })));
  expect(reads).toBe(routeCount);
  expect(resolved.size).toBe(routeCount);
});
