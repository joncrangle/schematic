import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchRouteStopEtas } from "~/infrastructure/realtime/routeStopEtas";

const NOW = Date.parse("2027-01-11T23:50:00-07:00");
const MINUTE = 60_000;
let reads = 0;

const call = (tripId: string, minutes: number, fields: Partial<ScheduledCall> = {}) => ({
  tripId,
  routeId: "7",
  stopId: "P",
  stopSequence: 3,
  time: NOW + minutes * MINUTE,
  first: false,
  boardable: true,
  ...fields,
});

/** Reads one refresh, where a trip's sign is the part of its ID before the dash. */
async function read(calls: ScheduledCall[], entries: string[], stopid?: string) {
  const asked: string[] = [];
  const lookup = Object.assign(() => Effect.succeed(new Map()), {
    callsAt: () => Effect.succeed(calls),
  }) as unknown as ScheduledStopLookup;
  const result = await fetchRouteStopEtas(
    {
      kind: "route_stop_etas",
      format: "json",
      // Answers are cached by URL, so each read asks its own site.
      url: `https://bus-${++reads}.test/data`,
      timeZone: "America/Denver",
    },
    {
      agencyId: "sample",
      now: () => NOW,
      routeIds: new Set(["7", "8"]),
      stopIds: new Set(["P", "Q"]),
      getScheduledStopTimes: lookup,
      getTripTerminals: (_route, ids) =>
        Effect.succeed(
          new Map(
            ids.map((id) => [id, { stopId: "Z", stopSequence: 9, headsign: id.split("-")[0]! }]),
          ),
        ),
      fetch: async (input) => {
        const query = new URL(String(input)).searchParams;
        const stop = query.get("stop_id")!;
        asked.push(`${query.get("route_id")}@${stop}`);
        const [ETA1 = "", ETA2 = "", ETA3 = ""] = entries;
        return Response.json({ ResultData: [{ ETA1, ETA2, ETA3, stopid: stopid ?? stop }] });
      },
    },
  );
  return { ...result, asked };
}

it("joins live times to their trips and leaves the timetable's own out", async () => {
  const { arrivals, partial } = await read(
    [call("Mall-1", 6), call("Mall-2", 20)],
    ["8 mins|R", "12:12 AM|R", "12:40 AM|S"],
  );
  expect(partial).toBe(false);
  expect(arrivals.map(({ tripId, predictedTime }) => [tripId, predictedTime])).toEqual([
    ["Mall-1", NOW + 8 * MINUTE],
    ["Mall-2", NOW + 22 * MINUTE],
  ]);
});

it("names every destination a bus may have when the timetable leaves it in doubt", async () => {
  const twoWays = await read([call("Mall-1", 6), call("Depot-1", 9)], ["8 mins|R"]);
  const doubt = { isRealtime: true, isOnwardTripUnknown: true, headsign: "Depot or Mall" };
  expect(twoWays.arrivals).toMatchObject([doubt]);
  const ends = call("Depot-2", 8, { boardable: false });
  const mayEnd = await read([call("Mall-1", 6), ends], ["8 mins|R"]);
  expect(mayEnd.arrivals).toMatchObject([doubt]);
  const doesEnd = await read([call("Mall-1", 60), ends], ["8 mins|R"]);
  expect(doesEnd.arrivals).toEqual([]);
});

it("lets each trip ending here explain one bus, and keeps a late departure beside it", async () => {
  const calls = [call("Mall-1", -50), call("Depot-2", 8, { boardable: false })];
  const { arrivals } = await read(calls, ["2 mins|R", "8 mins|R"]);
  expect(arrivals).toMatchObject([
    {
      predictedTime: NOW + 2 * MINUTE,
      isOnwardTripUnknown: true,
      headsign: "Depot or Mall",
    },
  ]);
  expect(arrivals).toHaveLength(1);
});

it("asks only for route and stop pairs with a boardable call near", async () => {
  const { asked } = await read(
    [
      call("Mall-1", 6),
      call("Mall-1", 9, { stopId: "Q", boardable: false }),
      call("Mall-3", 200, { routeId: "8" }),
    ],
    [],
  );
  expect(asked).toEqual(["7@P"]);
});

it("never reads an unreadable answer or a skipped pair as quiet", async () => {
  await expect(read([call("Mall-1", 6)], ["soon|R"])).rejects.toThrow("unavailable");
  await expect(read([call("Mall-1", 6)], ["8 mins|R"], "Q")).rejects.toThrow("unavailable");
  const many = Array.from({ length: 40 }, (_, index) => call("Mall-1", 6, { stopId: `S${index}` }));
  const { asked, partial } = await read(many, []);
  expect([asked.length, partial]).toEqual([28, true]);
});
