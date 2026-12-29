import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { readsStaticSchedules } from "~/infrastructure/gtfs/schedules/artifacts";
import {
  decodeBusWhereRoute,
  fetchBusWhere,
} from "~/infrastructure/realtime/buswhere/buswhereSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const now = Date.parse("2026-12-23T22:00:00Z");
const stops = {
  "1": { stopId: "s1", lat: 37, lon: -77 },
  "2": { stopId: "s2", lat: 37.01, lon: -77 },
};
const route = { routeId: "14", slug: "interline", stops };
const device = (device_id: number, age: number, lat = 37) => ({
  device_id,
  position: { lat, lon: -77 },
  updated_at: now / 1000 - age,
  gps_valid: true,
  gps_stale: false,
});

/** A timetable calling at the first stop, the given minutes from now, on each given route. */
function timetable(calls: readonly (readonly [string, number])[]): ScheduledStopLookup {
  const listed = calls.map(([routeId, minute]) => ({
    ...{ tripId: `${routeId}-${minute}`, routeId, stopId: "s1", stopSequence: 1 },
    ...{ time: now + minute * 60_000, first: false, boardable: true },
  }));
  return Object.assign(() => Effect.succeed(new Map()), { callsAt: () => Effect.succeed(listed) });
}

let sequence = 0;
/** Reads a board at the first stop, given the document's seconds to it and the bus's latitude. */
async function read(
  seconds: number,
  lat: number,
  calls: readonly (readonly [string, number])[],
  routeIds: readonly string[] = ["14"],
) {
  const url = `https://sample.test/${++sequence}`;
  const { arrivals } = await fetchBusWhere(
    {
      ...{ kind: "buswhere", format: "json", url },
      routes: routeIds.map((routeId) => ({ ...route, routeId })),
    },
    {
      now: () => now,
      stopIds: new Set(["s1"]),
      getScheduledStopTimes: timetable(calls),
      fetch: (async () =>
        new Response(
          JSON.stringify({ devices: [device(7, 10, lat)], stop_eta: { "1": seconds } }),
          { headers: { Date: new Date(now).toUTCString() } },
        )) as typeof fetch,
    },
  );
  return arrivals.map(
    (row) =>
      `${row.routeId} ${row.isRealtime ? "live" : "timetable"} ${(row.predictedTime - now) / 60_000}`,
  );
}

describe("BusWhere", () => {
  it("lists each of the route's own buses, live only up to ten minutes", () => {
    const result = decodeBusWhereRoute(
      route,
      {
        devices: [device(7, 10), device(8, 900)],
        stop_eta: { "1": 60, "2": "arrived", "3": 90 },
        other_routes_stop_eta: {
          "1": [
            { eta: 60, device_id: 7 },
            { eta: 700, device_id: 8 },
            { eta: 30, device_id: 99 },
          ],
        },
      },
      now,
      // The answer is 30 seconds old.
      now - 30_000,
    );
    expect(
      result.arrivals.map((a) => [a.stopId, (a.predictedTime - now) / 1000 + 30, a.isRealtime]),
    ).toEqual([
      ["s1", 60, true],
      ["s1", 700, false],
      ["s2", 0, true],
    ]);
    expect(result.vehicles.map((v) => v.vehicleId)).toEqual(["7"]);
    // Stop 3 is not in the map, which leaves the read complete.
    expect(result.partial).toBe(false);
    const renumbered = { devices: [], stop_eta: { "3": 90 } };
    expect(decodeBusWhereRoute(route, renumbered, now).partial).toBe(true);
  });

  it("judges each listed bus by its own soonest time", () => {
    const { arrivals } = decodeBusWhereRoute(
      route,
      {
        // Bus 8 works another route: it has been "due" at the second stop all morning.
        devices: [device(7, 10), device(8, 10, 37.1)],
        stop_eta: { "1": 60 },
        other_routes_stop_eta: {
          "1": [
            { eta: 60, device_id: 7 },
            { eta: 200, device_id: 8 },
          ],
          "2": [{ eta: 0, device_id: 8 }],
        },
      },
      now,
    );
    expect(arrivals.map((a) => [a.vehicleId, a.isRealtime])).toEqual([
      ["7", true],
      ["8", false],
    ]);
  });

  it.each([
    { name: "a bus near enough", seconds: 60, lat: 37.01, age: 10, live: true },
    { name: "a bus too far to make it", seconds: 60, lat: 37.02, age: 10, live: false },
    { name: "a bus that has stopped reporting", seconds: 60, lat: 37, age: 200, live: false },
  ])("trusts a time only with $name", ({ seconds, lat, age, live }) => {
    const [arrival] = decodeBusWhereRoute(
      route,
      { devices: [device(7, age, lat)], stop_eta: { "1": seconds } },
      now,
    ).arrivals;
    expect(arrival?.isRealtime).toBe(live);
  });

  it.each([
    { name: "a live time stands", seconds: 300, lat: 37, calls: [8], listed: ["live 5"] },
    { name: "an old one gives way", seconds: 60, lat: 37.1, calls: [8], listed: ["timetable 8"] },
    { name: "a far one gives way", seconds: 900, lat: 37, calls: [20], listed: ["timetable 20"] },
    { name: "with no call it stays", seconds: 900, lat: 37, calls: [], listed: ["timetable 15"] },
  ])("beside the timetable, $name", async ({ seconds, lat, calls, listed }) => {
    const rows = await read(
      seconds,
      lat,
      calls.map((minute) => ["14", minute] as const),
    );
    expect(rows).toEqual(listed.map((row) => `14 ${row}`));
  });

  it("lists the timetable on a station board when the route isn't running", async () => {
    const [station] = makeStationSchematic(["Hub"]).stationIndex!;
    const source = createGenericStationsSource({
      agencyId: "sample",
      stations: [{ ...station!, lines: ["14"], platformIds: ["s1"] }],
      splitByLine: true,
      now: () => now,
      getScheduledStopTimes: timetable([["14", 8]]),
      feeds: [
        {
          ...{ kind: "buswhere", format: "json", url: "https://sample.test/idle" },
          ...{ untrackedTrips: "timetable", routes: [route] },
        },
      ],
      fetch: (async () => new Response("<html></html>")) as typeof fetch,
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: [station!.id] }));
    expect(cards.flatMap((card) => card.arrivals.flatMap((a) => a.timetabledTimes))).toEqual([
      now + 8 * 60_000,
    ]);
    expect(cards.some((card) => card.arrivalsStale)).toBe(false);
  });

  it("lists a slug's time once, under the route whose call is nearest", async () => {
    const calls = [
      ["14", 40],
      ["4", 6],
    ] as const;
    expect(await read(300, 37, calls, ["14", "4"])).toEqual(["4 live 5"]);
  });

  it("publishes schedules for its fallback", () => {
    expect(readsStaticSchedules({ kind: "buswhere", format: "json", url: "", routes: [] })).toBe(
      true,
    );
  });
});
