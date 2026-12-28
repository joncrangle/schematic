import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { readsStaticSchedules } from "~/infrastructure/gtfs/schedules/artifacts";
import { fetchDowntownerArrivals } from "~/infrastructure/realtime/downtowner/downtownerSource";

const now = 1_800_000_000_000;
let sequence = 0;
/** Reads the hub's board, given each rider stop's minutes to bus 4 or its whole document. */
function readHub(
  boards: Record<string, number | object>,
  liveWithinMinutes?: number,
  calls?: readonly number[],
  dashedEstimateRouteIds?: readonly string[],
) {
  const url = `https://sample.test/${++sequence}`;
  return fetchDowntownerArrivals(
    {
      ...{ kind: "downtowner", format: "json", url, routeIds: {} },
      stopIds: { "13": "HUB", "8": "EAST", "14": "WEST" },
      ...(liveWithinMinutes === undefined ? {} : { liveWithinMinutes }),
      ...(dashedEstimateRouteIds ? { dashedEstimateRouteIds } : {}),
      sharedLoop: {
        routeIds: ["1"],
        stopRoutes: { "8": "red", "14": "blue", "13": { "8": "red", "14": "blue" } },
      },
    },
    {
      ...{ agencyId: "sample", now: () => now, stopIds: new Set(["HUB"]) },
      ...(calls ? { getScheduledStopTimes: timetable(calls) } : {}),
      fetch: (async (input) => {
        const stop = new URL(String(input)).searchParams.get("stop")!;
        const board = boards[stop];
        if (board === undefined) return new Response("", { status: 503 });
        if (typeof board === "object") return Response.json(board);
        const etas = [{ avg: board, bus_id: 4, route: 1 }];
        return Response.json({ etas: { [stop]: { etas } }, calculation_time: now / 1000 });
      }) as typeof fetch,
    },
  );
}

it.each([
  // Minutes to the hub, the red stop after it and the blue stop after it.
  { hub: 3, red: 5, blue: 24, routeId: "red" },
  { hub: 3, red: 24, blue: 4, routeId: "blue" },
  // The bus passes the red stop on its way to the hub, so that call says nothing.
  { hub: 12, red: 1, blue: 14, routeId: "blue" },
])("names a shared stop's line by the stop its bus reaches next: $routeId", async (row) => {
  expect(await readHub({ "13": row.hub, "8": row.red, "14": row.blue })).toMatchObject({
    partial: false,
    arrivals: [{ stopId: "HUB", routeId: row.routeId, predictedTime: now + row.hub * 60_000 }],
  });
});

/** A timetable calling at the hub on the red line, the given minutes from now. */
function timetable(minutes: readonly number[]): ScheduledStopLookup {
  const calls = minutes.map((minute) => ({
    ...{ tripId: `red-${minute}`, routeId: "red", stopId: "HUB", stopSequence: 1 },
    ...{ time: now + minute * 60_000, first: false, boardable: true },
  }));
  return Object.assign(() => Effect.succeed(new Map()), { callsAt: () => Effect.succeed(calls) });
}

it.each([
  { name: "a near estimate is live", hub: 5, calls: [9, 29], listed: ["live 5"] },
  { name: "a far one gives way to the timetable", hub: 6, calls: [9, 29], listed: ["9", "29"] },
  { name: "a far one with no call stays", hub: 6, calls: [], listed: ["6"] },
  { name: "a far one long before the next call stays", hub: 6, calls: [50], listed: ["50", "6"] },
])("past the feed's limit, $name", async ({ hub, calls, listed }) => {
  const { arrivals } = await readHub({ "13": hub, "8": hub + 2, "14": hub + 20 }, 5, calls);
  expect(
    arrivals.map((row) => {
      expect(row.isTimetabled ?? false).toBe(!row.isRealtime);
      return `${row.isRealtime ? "live " : ""}${(row.predictedTime - now) / 60_000}`;
    }),
  ).toEqual(listed);
  // Timetable rows are signed as the live ones are, not by their static trip.
  expect(arrivals.every((row) => row.runsWholeLine === true)).toBe(true);
});

it("keeps a far estimate, dashed, on a route whose timetable is out of date", async () => {
  const boards = { "13": 8, "8": 10, "14": 28 };
  const { arrivals } = await readHub(boards, 5, [9, 29], ["red"]);
  expect(arrivals).toMatchObject([
    { vehicleId: "4", predictedTime: now + 8 * 60_000, isRealtime: false, isTimetabled: true },
  ]);
  expect(arrivals).toHaveLength(1);
});

it("publishes schedules only for a feed with a live limit", () => {
  const feed = { kind: "downtowner", format: "json", url: "", routeIds: {}, stopIds: {} } as const;
  expect(readsStaticSchedules(feed)).toBe(false);
  expect(readsStaticSchedules({ ...feed, liveWithinMinutes: 5 })).toBe(true);
});

it("lists a bus with both a live estimate and a near call once", async () => {
  const board = (stop: string, ...minutes: number[]) => ({
    etas: { [stop]: { etas: minutes.map((avg) => ({ avg, bus_id: 4, route: 1 })) } },
    calculation_time: now / 1000,
  });
  const { arrivals } = await readHub(
    { "13": board("13", 2, 30), "8": board("8", 4, 32), "14": {} },
    5,
    [4, 24],
  );
  expect(arrivals.map((row) => [row.isRealtime, (row.predictedTime - now) / 60_000])).toEqual([
    [true, 2],
    [false, 24],
  ]);
});

it("still lists a bus when the stops after it can't be read", async () => {
  expect(await readHub({ "13": 3 })).toMatchObject({
    partial: true,
    arrivals: [{ stopId: "HUB", vehicleId: "4" }],
  });
});

it("marks the board partial when no later stop shows which line a bus is running", async () => {
  expect(await readHub({ "8": {}, "13": 3, "14": {} })).toMatchObject({
    partial: true,
    arrivals: [{ stopId: "HUB", vehicleId: "4" }],
  });
});

it("holds a due bus for its minute only, and lists both laps of one bus", async () => {
  const board = (stop: string, age: number, ...minutes: number[]) => ({
    etas: { [stop]: { etas: minutes.map((avg) => ({ avg, bus_id: 4, route: 1 })) } },
    calculation_time: now / 1000 - age,
  });
  const after = board("8", 0, 2, 22, 42);
  const read = (age: number) =>
    readHub({ "8": after, "13": board("13", age, 40, 0, 20), "14": {} });
  const due = await read(30);
  expect(due.partial).toBe(false);
  expect(due.arrivals.map(({ predictedTime }) => predictedTime)).toEqual([
    now + 30_000,
    now + 1_170_000,
    now + 2_370_000,
  ]);
  expect(new Set(due.arrivals.map(({ tripId }) => tripId)).size).toBe(3);
  expect((await read(240)).arrivals).toHaveLength(2);
});

it("reads a stop with no bus due, but refuses a board that has stopped updating", async () => {
  expect(await readHub({ "8": {}, "13": {}, "14": {} })).toEqual({ arrivals: [], partial: false });
  const stale = { etas: { "13": { etas: [] } }, calculation_time: now / 1000 - 600 };
  await expect(readHub({ "8": {}, "13": stale, "14": {} })).rejects.toThrow("boards unavailable");
});
