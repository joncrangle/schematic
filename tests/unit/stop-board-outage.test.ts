import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { unlistedCalls, timetabledCallRow } from "~/infrastructure/realtime/timetableStandIns";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const START = Date.parse("2027-01-11T10:00:00-07:00");
const MINUTE = 60_000;
/** Minutes from the start that each published trip leaves the hub. */
const TIMETABLE = { "7-late": 8, "7-next": 12, "7-after": 40, "7-left": -5, "7-far": 200 };
let sites = 0;

beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

function hub(settings: object, answer: (signal?: AbortSignal | null) => Promise<Response>) {
  const [station] = makeStationSchematic(["Hub"], "7").stationIndex!;
  const stopId = station!.platformIds[0]!;
  const calls: ScheduledCall[] = Object.entries(TIMETABLE).map(([tripId, minutes]) => ({
    tripId,
    routeId: "7",
    stopId,
    stopSequence: 3,
    time: START + minutes * MINUTE,
    first: false,
    boardable: true,
  }));
  const source = createGenericStationsSource({
    agencyId: "sample",
    stations: [{ ...station!, departureRouteIds: ["7"] }],
    feeds: [
      {
        kind: "route_stop_etas",
        format: "json",
        // Answers are cached by URL, so each board asks its own site.
        url: `https://board-${++sites}.test/data`,
        timeZone: "America/Denver",
        ...settings,
      },
    ],
    getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
      callsAt: () => Effect.succeed(calls),
    }) as unknown as ScheduledStopLookup,
    getTripTerminals: (_route, ids) =>
      Effect.succeed(
        new Map(ids.map((id) => [id, { stopId: "Z", stopSequence: 9, headsign: "Mall" }])),
      ),
    fetch: ((_input, init) => answer(init?.signal)) as typeof fetch,
  });
  /** Each listed time in minutes from the start, with those from the timetable marked "~". */
  return async () => {
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    return {
      times: card!.arrivals.flatMap(({ times, timetabledTimes }) =>
        times.map(
          (time) => `${timetabledTimes?.includes(time) ? "~" : ""}${(time - START) / MINUTE}`,
        ),
      ),
      isStale: card!.arrivalsStale === true,
    };
  };
}

const live = (ETA1: string) =>
  Response.json({ ResultData: [{ ETA1, ETA2: "", ETA3: "", stopid: "platform-hub" }] });
const down = () => Promise.reject(new Error("connection reset"));

it("lists the timetable, never as live, when a board that was never read fails", async () => {
  // The bus due five minutes ago may be running late, so its call stays.
  expect(await hub({ timetableDuringOutage: true }, down)()).toEqual({
    times: ["~-5", "~8", "~12"],
    isStale: true,
  });
  expect(await hub({}, down)()).toEqual({ times: [], isStale: true });
});

it("keeps live times for three minutes of an outage, then falls back to the timetable", async () => {
  let isDown = false;
  // The board's bus stands for the 12-minute call, so that one isn't listed beside it.
  const board = hub({ timetableDuringOutage: true }, () =>
    isDown ? down() : Promise.resolve(live("11 mins|R")),
  );
  expect(await board()).toEqual({ times: ["11"], isStale: false });
  isDown = true;
  vi.setSystemTime(START + 2.9 * MINUTE);
  expect(await board()).toEqual({ times: ["~-5", "~8", "11"], isStale: true });
  vi.setSystemTime(START + 3.5 * MINUTE);
  expect(await board()).toEqual({ times: ["~-5", "~8", "~12"], isStale: true });
  isDown = false;
  vi.setSystemTime(START + 5 * MINUTE);
  expect(await board()).toEqual({ times: ["16"], isStale: false });
});

it("lets a late bus stand for its own trip, not the one behind it", () => {
  const call = (tripId: string, minutes: number): ScheduledCall => ({
    tripId,
    routeId: "7",
    stopId: "P",
    stopSequence: 3,
    time: START + minutes * MINUTE,
    first: false,
    boardable: true,
  });
  const late = { ...timetabledCallRow(call("late", 13)), isRealtime: true };
  const calls = [call("late", 2), call("next", 14)];
  expect(unlistedCalls([late], calls, START).map(({ tripId }) => tripId)).toEqual(["next"]);
  // A bus known to be no published trip hides neither.
  const extra = { ...late, tripId: "extra", isOnwardTripUnknown: true };
  expect(unlistedCalls([extra], calls, START)).toHaveLength(2);
});

it("stops waiting for a stalled board at the feed's own limit", async () => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  const stalled = (signal?: AbortSignal | null) =>
    new Promise<Response>((_, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason)),
    );
  const board = hub({ timetableDuringOutage: true, requestTimeoutMs: 20 }, stalled);
  const settled = await Promise.race([
    board().then(({ isStale }) => isStale),
    new Promise((resolve) => setTimeout(resolve, 3_000, "still waiting")),
  ]);
  expect(settled).toBe(true);
});
