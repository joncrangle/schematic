import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { unlistedCalls, timetabledCallRow } from "~/infrastructure/realtime/timetableStandIns";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const START = Date.parse("2027-01-11T10:00:00-07:00");
const MINUTE = 60_000;
/** Minutes from the start that each published trip leaves the hub. */
const TIMETABLE = { "7-late": 8, "7-next": 12, "7-after": 40, "7-left": -5, "7-far": 200 };
let sites = 0;

beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

function hub(
  settings: object,
  answer: (signal?: AbortSignal | null) => Promise<Response>,
  names = ["Hub"],
  startsHere = false,
) {
  const { stationIndex, sequences } = makeStationSchematic(names, "7");
  const stopId = "platform-hub";
  const calls: ScheduledCall[] = Object.entries(TIMETABLE).map(([tripId, minutes]) => ({
    tripId,
    routeId: "7",
    stopId,
    stopSequence: 3,
    time: START + minutes * MINUTE,
    first: startsHere,
    boardable: true,
  }));
  const source = createGenericStationsSource({
    agencyId: "sample",
    stations: stationIndex!.map((station) => ({ ...station, departureRouteIds: ["7"] })),
    ...(names.length > 1 ? { lineSequences: sequences } : {}),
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
      callsAt: (routeIds: readonly string[]) =>
        Effect.succeed(calls.filter(({ routeId }) => routeIds.includes(routeId))),
    }) as unknown as ScheduledStopLookup,
    getDirectionsForTrips: (_route, ids) =>
      Effect.succeed(new Map(ids.filter((id) => id in TIMETABLE).map((id) => [id, 1]))),
    getTripTerminals: (_route, ids) =>
      Effect.succeed(
        new Map(
          ids
            .filter((id) => id in TIMETABLE)
            .map((id) => [id, { stopId: "Z", stopSequence: 9, headsign: "Mall" }]),
        ),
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

it("lists the timetable while a trip feed can't be read, but no trip it had cancelled", async () => {
  const entity = (tripId: string, ...rest: Uint8Array[]) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, tripId),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(
              1,
              concatBuffers(
                encodeString(1, tripId),
                encodeString(5, "7"),
                ...(rest.length === 0 ? [encodeVarintField(4, 3)] : []),
              ),
            ),
            ...rest,
          ),
        ),
      ),
    );
  const leaves = encodeMessage(
    2,
    concatBuffers(
      encodeMessage(3, encodeVarintField(2, (START + 11 * MINUTE) / 1000)),
      encodeString(4, "platform-hub"),
    ),
  );
  const feed = encodeFeed(START / 1000, [entity("7-late", leaves), entity("7-next")]);
  // The read is retried after a short real wait.
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  let isDown = false;
  const board = hub({ kind: "trip_updates", format: "protobuf", timetableDuringOutage: true }, () =>
    isDown ? down() : Promise.resolve(new Response(Uint8Array.from(feed))),
  );
  expect(await board()).toEqual({ times: ["11"], isStale: false });
  isDown = true;
  vi.setSystemTime(START + 2.5 * MINUTE);
  expect(await board()).toEqual({ times: ["~-5", "11", "~40"], isStale: true });
  vi.setSystemTime(START + 4 * MINUTE);
  expect(await board()).toEqual({ times: ["~-5", "~8", "~40"], isStale: true });
});

it("lists the timetable for a trip feed never read, unless its trips may not run", async () => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  const board = (settings: object) =>
    hub({ kind: "trip_updates", format: "protobuf", ...settings }, down)();
  const timetable = { times: ["~-5", "~8", "~12"], isStale: true };
  const [plain, unnamed, otherRoutes, hidden, alerted, noticed] = await Promise.all([
    board({}),
    board({ untrackedTrips: "timetable" }),
    board({ untrackedTrips: "timetable", untrackedTripRouteIds: ["8"] }),
    board({ scheduleOnlyPredictions: "drop", untrackedTrips: "hide" }),
    board({ cancelsOnlyInAlerts: true }),
    board({
      untrackedTrips: "timetable",
      cancelledTrainNotices: { url: "https://notices.test/alerts", tripNumberPattern: "(.+)" },
    }),
  ]);
  expect(plain).toEqual(timetable);
  expect(unnamed).toEqual(timetable);
  for (const board of [otherRoutes, hidden, alerted, noticed])
    expect(board).toEqual({ times: [], isStale: true });
});

it("lists the timetable where a vendor's board answers but is empty", async () => {
  const swiv = { kind: "cadavl_swiv", stopMap: { "platform-hub": "1" }, lineMap: { "70": "7" } };
  const board = hub({ ...swiv, untrackedTrips: "timetable" }, () =>
    Promise.resolve(Response.json({ listeHoraires: [] })),
  );
  // The board would still list a late bus, so a call whose time has passed is left out.
  expect(await board()).toEqual({ times: ["~8", "~12", "~40"], isStale: false });
});

it("keeps a trip that starts at a Passio stop listed past its time, as a waiting bus may be left out", async () => {
  const passio = { kind: "passio_boards", userId: "1", untrackedTrips: "timetable" };
  const empty = () => Promise.resolve(Response.json({ ETAs: { "platform-hub": [] } }));
  const timesWhere = async (startsHere: boolean) =>
    (await hub(passio, empty, ["Hub"], startsHere)()).times;
  expect(await timesWhere(true)).toEqual(["~-5", "~8", "~12"]);
  expect(await timesWhere(false)).toEqual(["~8", "~12", "~40"]);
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
  // A delayed row's time is when it was read, already past, and says nothing of the trip behind it.
  const delayed = { ...late, predictedTime: START - 1, isDelayed: true as const };
  expect(unlistedCalls([delayed], calls, START).map(({ tripId }) => tripId)).toEqual(["next"]);
  // A bus known to be no published trip hides neither.
  const extra = { ...late, tripId: "extra", isOnwardTripUnknown: true };
  expect(unlistedCalls([extra], calls, START)).toHaveLength(2);
});

it("lets a bus signed for another lap stand for the lap it is running", () => {
  const call = (tripId: string, minutes: number): ScheduledCall => ({
    ...{ tripId, routeId: "7", stopId: "P", stopSequence: 3, first: false, boardable: true },
    time: START + minutes * MINUTE,
  });
  const bus = (tripId: string, minutes: number) => ({
    ...timetabledCallRow(call(tripId, minutes)),
    isRealtime: true,
  });
  const listed = (row: ReturnType<typeof bus>, calls: ScheduledCall[], mislabelsLaps = true) =>
    unlistedCalls([row], calls, START, { mislabelsLaps }).map(({ tripId }) => tripId);
  const laps = [call("last", -55), call("this", 5), call("next", 65)];
  expect(listed(bus("last", 7), laps)).toEqual(["next"]);
  expect(listed(bus("next", 7), laps)).toEqual(["next"]);
  expect(listed(bus("last", 7), laps, false)).toEqual(["this", "next"]);
  // A bus a little late keeps its own trip, and so does a very late one with no other call near.
  const close = [call("last", -8), call("this", 5)];
  expect(listed(bus("last", 6), close)).toEqual(["this"]);
  // No bus runs so far ahead of its trip.
  expect(listed(bus("next", 7), [call("this", 5), call("next", 23)])).toEqual(["next"]);
  expect(listed(bus("this", 40), laps)).toEqual(["next"]);
});

it("keeps a loop's departures when a live row is the arrival that ends a trip", () => {
  const call = (tripId: string, minutes: number, stopSequence: number): ScheduledCall => ({
    tripId,
    routeId: "7",
    stopId: "P",
    stopSequence,
    time: START + minutes * MINUTE,
    first: stopSequence === 1,
    boardable: stopSequence === 1,
  });
  const calls = [call("lap", 5, 1), call("lap", 25, 9), call("next", 30, 1)];
  const ending = { ...timetabledCallRow(calls[1]!), isRealtime: true };
  expect(unlistedCalls([ending], calls, START).map(({ tripId }) => tripId)).toEqual([
    "lap",
    "next",
  ]);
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

it("keeps a vendor's live times at the end of a line beside timetable rows", async () => {
  const swiv = { kind: "cadavl_swiv", stopMap: { "platform-hub": "1" }, lineMap: { "70": "7" } };
  // Seconds after local midnight.
  const call = { horaire: 36_660, horaireApplicable: 36_660, etatPassage: 0, etatHoraire: 1 };
  const destination = [{ libelle: "MALL", horaires: [{ ...call, idHoraire: 1 }] }];
  const answer = () =>
    Promise.resolve(Response.json({ listeHoraires: [{ idLigne: 70, destination }] }));
  const listed = async (routes: object) =>
    (await hub({ ...swiv, untrackedTrips: "timetable", ...routes }, answer, ["Mall", "Hub"])())
      .times;
  const times = await listed({});
  expect(times).toContain("11");
  expect(times).toContain("~40");
  expect(await listed({ untrackedTripRouteIds: ["other"] })).toEqual(["11"]);
});
