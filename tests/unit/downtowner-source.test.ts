import { expect, it } from "vitest";
import { fetchDowntownerArrivals } from "~/infrastructure/realtime/downtowner/downtownerSource";

const now = 1_800_000_000_000;
let sequence = 0;
/** Reads the hub's board, given each rider stop's minutes to bus 4 or its whole document. */
function readHub(boards: Record<string, number | object>) {
  const url = `https://sample.test/${++sequence}`;
  return fetchDowntownerArrivals(
    {
      ...{ kind: "downtowner", format: "json", url, routeIds: {} },
      stopIds: { "13": "HUB", "8": "EAST", "14": "WEST" },
      sharedLoop: {
        routeIds: ["1"],
        stopRoutes: { "8": "red", "14": "blue", "13": { "8": "red", "14": "blue" } },
      },
    },
    {
      ...{ agencyId: "sample", now: () => now, stopIds: new Set(["HUB"]) },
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
