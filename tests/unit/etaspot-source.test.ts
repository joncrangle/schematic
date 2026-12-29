import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import {
  blockTripKey,
  terminatingPredictions,
  type BlockTripLookup,
} from "~/domain/surface/boarding";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

// 11:58 PM in Denver, so a call just after midnight belongs to the next day.
const now = Date.parse("2027-01-12T06:58:20Z");
const at = (clock: string) => Date.parse(`2027-01-${clock}:00-07:00`);
// Both directions run along one street, outbound to stop 12 and back to stop 13.
const direction = (directionId: number, ...ids: string[]) => ({
  ...{ routeId: "R5", shortName: "5", longName: "", color: "", textColor: "", polyline: "" },
  ...{ routeType: "bus" as const, directionId, headsign: "" },
  stops: ids.map((id, index) => ({
    id,
    name: id,
    lat: 40,
    lon: -105 + index / 100,
  })),
});
const topology = {
  ...{ agencyId: "sample", generatedAt: now },
  routes: [direction(0, "11", "12"), direction(1, "11", "13")],
};

const row = (stopID: number, equipmentID: string, values: object = {}) => ({
  ...{ stopID, routeID: 5, equipmentID, scheduleNumber: "23:30-A", minutes: 7 },
  ...{ time: "12:05AM", schedule: "12:01AM" },
  ...values,
});
const onTime = { time: "12:01AM", minutes: 3 };
const bus = (equipmentID: string, values: object = {}) => ({
  ...{ equipmentID, routeID: 5, scheduleNumber: "23:30-A", inService: 1 },
  ...{ receiveTime: now - 5_000, lat: 40, lng: -105, h: 90 },
  ...values,
});

const day = (baseSeconds: number) => ({ serviceDate: "20270112", baseSeconds });
/** Stop 11 is the hub; the vendor numbers it 7. Stop 12 is untimed in the published trip. */
const getScheduledStopTimes = Object.assign(() => Effect.succeed(new Map()), {
  tripsBetween: () =>
    Effect.succeed([
      {
        ...{ tripId: "published", routeId: "R5", startsAt: at("12T00:00"), ...day(0) },
        calls: [
          { sequence: 1, stopId: "11", arrival: -1800, departure: -1800 },
          { sequence: 2, stopId: "12", arrival: null, departure: null },
          { sequence: 3, stopId: "13", arrival: 1920, departure: 1920 },
        ],
      },
      {
        // Each trip's calls count from its own start.
        ...{ tripId: "next", routeId: "R5", startsAt: at("12T00:40"), ...day(2400) },
        calls: [
          { sequence: 1, stopId: "13", arrival: 0, departure: 0 },
          { sequence: 2, stopId: "11", arrival: 1800, departure: 1800 },
        ],
      },
    ]),
}) as ScheduledStopLookup;

const getTripsByBlockStart: BlockTripLookup = (requests) =>
  Effect.succeed(
    new Map(
      requests
        .filter(
          ({ blockId, startSeconds, serviceDate }) =>
            [blockId, startSeconds, serviceDate].join() === "4,2400,20270112",
        )
        .map((request) => [blockTripKey(request), { tripId: "next", directionId: 1 }]),
    ),
  );

let sequence = 0;
function read(
  board: unknown,
  vehicles: unknown,
  maxSubrequests?: number,
  declared: { readonly maxScheduleOffsetMinutes?: number } = {},
) {
  return Effect.runPromise(
    createGenericGtfsRealtimeSource({
      agencyId: "sample",
      now: () => now,
      getScheduledStopTimes,
      getTripsByBlockStart,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R5"]),
          stopIds: new Set(["11", "12", "13"]),
          stopsByCode: new Map([
            ["200", ["12"]],
            ["13", ["13"]],
            ["11", ["12"]],
          ]),
        }),
      feeds: [
        {
          ...{ kind: "etaspot", format: "json", timeZone: "America/Denver" },
          url: `https://etaspot-${++sequence}.test/service.php`,
          routeMap: { "5": "R5" },
          routeAbbreviations: { "6N": "R6" },
          stopIdAliases: "static-code",
          stopIdOverrides: { "7": "11", "9": "13" },
          ...declared,
        },
      ],
      fetch: (async (input) => {
        const service = new URL(input instanceof Request ? input.url : String(input)).searchParams;
        const body = {
          get_stop_etas: board,
          get_vehicles: vehicles,
          get_routes: { get_routes: [{ id: 6, abbr: "6N " }] },
          get_stops: {
            get_stops: [
              { id: 8, extID: "200" },
              { id: 10, extID: "13" },
              { id: 14, extID: "11" },
            ],
          },
        }[service.get("service")!];
        return Response.json(body, { headers: { Date: new Date(now).toUTCString() } });
      }) as typeof fetch,
    }).fetchRealtime(topology, maxSubrequests === undefined ? undefined : { maxSubrequests }),
  );
}
const board = (...enRoute: unknown[]) => ({ get_stop_etas: [{ id: 1, enRoute }] });
const fleet = (...buses: unknown[]) => ({ get_vehicles: buses });

it("drops an estimate hours from its timetable time only where the feed declares a limit", async () => {
  // A bus parked but logged on reads three minutes from a call ten hours off.
  const rows = board(
    row(8, "parked", { time: "12:01AM", schedule: "10:01AM", minutes: 3 }),
    row(8, "on-time", onTime),
  );
  const buses = fleet(bus("parked"), bus("on-time"));
  const ids = async (limit?: number) =>
    (await read(rows, buses, undefined, { maxScheduleOffsetMinutes: limit })).arrivals.map(
      (arrival) => arrival.vehicleId,
    );

  expect(await ids()).toEqual(["parked", "on-time"]);
  expect(await ids(60)).toEqual(["on-time"]);
});

it("lists a bus's current run and carried delays, never the timetable", async () => {
  const result = await read(
    board(
      row(8, "on-time", onTime),
      row(8, "late"),
      row(8, "late", {
        scheduleNumber: "00:30-A",
        minutes: 38,
        time: "12:36AM",
        schedule: "12:32AM",
      }),
      row(8, "on-time", { ...onTime, scheduleNumber: "00:30-A" }),
      row(8, "silent"),
      row(8, "-", onTime),
      row(7, "unlisted", { schedule: "11:31PM" }),
      row(7, "unlisted-on-time", onTime),
    ),
    fleet(bus("on-time"), bus("late"), bus("silent", { receiveTime: now - 9 * 60_000 })),
  );
  expect(result.partial).toBe(false);
  expect(result.vehicles.map(({ vehicleId }) => vehicleId)).toEqual(["on-time", "late"]);
  expect(result.arrivals).toMatchObject([
    // The untimed call sits halfway between its timepoints, at 12:01.
    { vehicleId: "on-time", predictedTime: at("12T00:01"), delaySeconds: 0 },
    { vehicleId: "late", predictedTime: at("12T00:05"), delaySeconds: 240, stopId: "12" },
    { vehicleId: "late", predictedTime: at("12T00:36"), staticTripId: null },
    { vehicleId: "unlisted", stopId: "11", staticTripId: "published", stopSequence: 1 },
  ]);
  expect(result.arrivals[0]).toMatchObject({ staticTripId: "published", stopSequence: 2 });
});

it("keeps readable rows beside a malformed one and rejects a board or refusal with none", async () => {
  const vehicles = fleet(bus("late"));
  const result = await read(board({ stopID: 8 }, row(8, "late")), vehicles);
  expect(result).toMatchObject({ partial: true, arrivals: [{ vehicleId: "late" }] });
  for (const unreadable of [board({ stopID: 8 }), { errors: ["Invalid Token!!"] }])
    expect(await read(unreadable, vehicles)).toMatchObject({
      partial: true,
      vehicles: [{ vehicleId: "late" }],
      arrivals: [],
    });
  await expect(read({ errors: [] }, { errors: [] })).rejects.toThrow();
});

it("matches a stop whose code is its own ID, but not a code that is another stop's ID", async () => {
  const { arrivals } = await read(board(row(10, "late"), row(14, "late")), fleet(bus("late")));
  expect(arrivals.map(({ stopId }) => stopId)).toEqual(["13", "etaspot:14"]);
});

it("names a running route the manifest does not number", async () => {
  const seasonal = { routeID: 6 };
  const result = await read(board(row(8, "late", seasonal)), fleet(bus("late", seasonal)));
  expect(result).toMatchObject({
    partial: false,
    vehicles: [{ routeId: "R6" }],
    arrivals: [{ routeId: "R6" }],
  });
});

it("reports no buses as empty and an unaffordable board as partial", async () => {
  const quiet = board(row(8, "-", onTime));
  expect(await read(quiet, fleet())).toMatchObject({ arrivals: [], vehicles: [], partial: false });
  expect(await read(board(row(8, "late")), fleet(bus("late")), 2)).toMatchObject({
    arrivals: [],
    partial: true,
  });
});

it("faces a bus towards the direction that serves its next stop", async () => {
  const { vehicles } = await read(
    board(row(8, "-", onTime)),
    fleet(bus("out", { nextStopID: 8 }), bus("back", { nextStopID: 9 }), bus("unknown")),
  );
  expect(vehicles.map(({ directionId }) => directionId)).toEqual([0, 1, 0]);
});

it("keeps a bus ending its run at the hub, named only when its block proves the next trip", async () => {
  const ending = { stopID: 9, minutes: 38, time: "12:36AM", schedule: "12:32AM" };
  const { arrivals } = await read(
    board(
      row(9, "proven", { ...ending, blockID: 4 }),
      row(9, "unproven", { ...ending, blockID: 0 }),
    ),
    fleet(bus("proven"), bus("unproven")),
  );
  expect(arrivals).toMatchObject([
    { vehicleId: "proven", staticTripId: "next", predictedTime: at("12T00:40"), delaySeconds: 0 },
    { vehicleId: "unproven", predictedTime: at("12T00:36"), isOnwardTripUnknown: true },
  ]);
  const end = { stopId: "13", stopSequence: 3 };
  expect(terminatingPredictions(arrivals, () => end).size).toBe(0);
});

it("adds a hub's next departures to the export's, listing each bus once", async () => {
  const exported = (tripId: string, vehicleId: string, stopId: string, time: number) =>
    encodeSubwayTripUpdateEntity({
      ...{ entityId: tripId, tripId, vehicleId, routeId: "R5", stopId, stopSequence: 3 },
      arrivalTimeSec: time / 1000,
    });
  const readRows = async (...rows: ReturnType<typeof row>[]) => {
    const source = createGenericStationsSource({
      ...{ agencyId: "sample", now: () => now, routeType: "bus" },
      ...{ getScheduledStopTimes, getTripsByBlockStart },
      getTripTerminals: () =>
        Effect.succeed(
          new Map([
            ["published", { stopId: "13", stopSequence: 3 }],
            ["next", { stopId: "11", stopSequence: 2 }],
          ]),
        ),
      stations: [
        {
          ...{ id: "hub", name: "Hub", lat: 40, lon: -105, lines: ["R5"] },
          platformIds: ["12", "13"],
        },
      ],
      feeds: [
        { kind: "trip_updates", format: "protobuf", url: "https://export.test/trips.pb" },
        {
          ...{ kind: "etaspot_boards", format: "json", timeZone: "America/Denver" },
          url: `https://etaspot-${++sequence}.test/service.php`,
          routeMap: { "5": "R5" },
          stopIdAliases: "static-id",
        },
      ],
      fetch: (async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === "export.test")
          return new Response(
            new Uint8Array(
              encodeFeed(now / 1000, [
                exported("published", "ending", "13", at("12T00:36")),
                // Added since the seed, so only the bus number ties it to its board row.
                exported("unseeded", "held", "12", at("12T00:05")),
              ]),
            ),
          );
        const wanted = url.searchParams.get("stopIDs")?.split(",");
        const body = {
          get_stop_etas: board(...rows.filter(({ stopID }) => wanted?.includes(String(stopID)))),
          get_vehicles: fleet(...["ending", "held", "stuck"].map((id) => bus(id))),
          get_stops: { get_stops: [8, 9, 10].map((id) => ({ id, extID: String(id + 4) })) },
        }[url.searchParams.get("service")!];
        return Response.json(body, { headers: { Date: new Date(now).toUTCString() } });
      }) as typeof fetch,
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    expect(card.arrivalsStale).toBeFalsy();
    return card.arrivals;
  };
  const readHub = async (...rows: Parameters<typeof readRows>) =>
    (await readRows(...rows)).flatMap(({ times }) => times).sort();
  const departures = [at("12T00:05"), at("12T00:40")];
  const ending = { minutes: 38, time: "12:36AM", schedule: "12:32AM", blockID: 4 };
  const stuck = row(8, "stuck", { minutes: 30 });
  expect(await readHub(row(9, "ending", ending), row(8, "held"), stuck)).toEqual(departures);
  // Its last trip can also end at another stop, leaving only an on-time row where the next starts.
  const start = { minutes: 42, time: "12:40AM", schedule: "12:40AM", scheduleNumber: "00:40-A" };
  expect(await readHub(row(9, "ending", { ...start, blockID: 4 }))).toEqual(departures);
  expect(await readHub(row(9, "ending", { ...start, blockID: 5 }))).toEqual([at("12T00:05")]);
  // With no next trip to name, the row says the bus goes no further than this hub.
  expect(await readRows(row(9, "ending", { ...ending, blockID: 0 }))).toContainEqual(
    expect.objectContaining({ label: "→ Hub", times: [at("12T00:36")] }),
  );
});
