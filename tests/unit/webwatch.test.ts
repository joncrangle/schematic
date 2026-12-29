import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { fetchWebWatchArrivals } from "~/infrastructure/realtime/webwatch";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const NOW = Date.parse("2027-01-11T11:50:00-06:00");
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
const crossing = (schedTime: string, predTime: string | null, cancelled = false) => ({
  cancelled,
  schedTime,
  schedPeriod: schedTime.startsWith("12") ? "pm" : "am",
  predTime,
  predPeriod: predTime && (predTime.startsWith("12") ? "pm" : "am"),
});

/** A tracker and its timetable, where a trip's ID opens with the static direction it runs. */
function tracker(calls: ScheduledCall[], crossings: Record<number, unknown[]>) {
  const requests: { routeID: number; directionID: number; stopID: number }[][] = [];
  const lookup = Object.assign(() => Effect.succeed(new Map()), {
    callsAt: () => Effect.succeed(calls),
  }) as unknown as ScheduledStopLookup;
  return {
    requests,
    feed: {
      kind: "webwatch" as const,
      format: "json" as const,
      // Answers are cached by URL, so each read asks its own site.
      url: `https://bus-${++reads}.test/TMWebWatch/`,
      timeZone: "America/Chicago",
      directionIds: { "2": 0, "3": 1 } as const,
    },
    options: {
      agencyId: "sample",
      now: () => NOW,
      getScheduledStopTimes: lookup,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["7"]),
          stopIds: new Set<string>(),
          stopsByCode: new Map(calls.map(({ stopId }, index) => [String(100 + index), [stopId]])),
        }),
      getTripTerminals: (_route: string, ids: readonly string[]) =>
        Effect.succeed(
          new Map(
            ids.map((id) => [id, { stopId: "Z", stopSequence: 9, directionId: Number(id[0]) }]),
          ),
        ),
      fetch: (async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("getRouteInfo"))
          return Response.json({ d: [{ id: 70, abbr: "7" }] });
        const { stops } = (await request.json()) as { stops: (typeof requests)[number] };
        requests.push(stops);
        return Response.json({
          d: {
            errorMessage: null,
            routeStops: stops.map(({ routeID, directionID, stopID }) => ({
              routeID,
              stops: [{ directionID, stopID, crossings: crossings[directionID] ?? null }],
            })),
          },
        });
      }) as typeof fetch,
    },
  };
}

async function read(
  calls: ScheduledCall[],
  crossings: Record<number, unknown[]>,
  maxSubrequests?: number,
) {
  const { feed, options, requests } = tracker(calls, crossings);
  const result = await fetchWebWatchArrivals(feed, {
    ...options,
    maxSubrequests,
    routeIds: new Set(["7"]),
    stopIds: new Set(calls.map(({ stopId }) => stopId)),
  });
  return { ...result, requests };
}

it("joins each direction's live times to its own trips", async () => {
  const { arrivals, partial } = await read(
    [
      call("1-south", 6),
      call("0-north", 6),
      call("0-layover", 25),
      call("1-ends", 15, { boardable: false }),
    ],
    {
      2: [crossing("11:56", "11:58"), crossing("12:10", "12:11"), crossing("12:40", null)],
      3: [crossing("11:56", "11:55"), crossing("12:05", "12:05"), crossing("12:20", null, true)],
    },
  );
  expect(partial).toBe(false);
  expect(
    arrivals.map(({ tripId, predictedTime, delaySeconds }) => [
      tripId,
      (predictedTime - NOW) / MINUTE,
      delaySeconds,
    ]),
  ).toEqual([
    ["0-north", 8, 120],
    ["0-layover", 21, 60],
    ["1-south", 5, -60],
  ]);
});

it("keeps a bus that no published trip explains", async () => {
  const { arrivals } = await read([call("0-north", 60)], { 2: [crossing("11:20", "11:55")] });
  expect(arrivals).toMatchObject([
    { predictedTime: NOW + 5 * MINUTE, isRealtime: true, isOnwardTripUnknown: true },
  ]);
});

it("fills a station board with the calls the tracker says nothing of", async () => {
  const [station] = makeStationSchematic(["Hub"], "7").stationIndex!;
  const stopId = station!.platformIds[0]!;
  // The cancellation at 12:31 is of a trip the timetable lacks, not of the one at 12:40.
  const { feed, options } = tracker(
    [
      call("0-tracked", 6, { stopId }),
      call("0-canceled", 30, { stopId }),
      call("0-behind", 32, { stopId }),
      call("0-unlisted", 50, { stopId }),
      call("0-gone", -3, { stopId }),
    ],
    {
      2: [
        crossing("11:56", "11:58"),
        crossing("12:20", null, true),
        crossing("12:22", null),
        crossing("12:31", null, true),
      ],
    },
  );
  const board = async (settings: object) => {
    const source = createGenericStationsSource({
      ...options,
      stations: [{ ...station!, departureRouteIds: ["7"] }],
      feeds: [{ ...feed, ...settings }],
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    return card!.arrivals.flatMap(({ times, timetabledTimes }) =>
      times.map((time) => `${timetabledTimes?.includes(time) ? "~" : ""}${(time - NOW) / MINUTE}`),
    );
  };
  expect(await board({})).toEqual(["8"]);
  expect(await board({ untrackedTrips: "timetable" })).toEqual(["8", "~32", "~50"]);
});

it("splits a hub into bounded requests and says when some stops went unread", async () => {
  const hub = Array.from({ length: 40 }, (_, index) =>
    call(`0-${index}`, 6, { stopId: `P${index}` }),
  );
  const whole = await read(hub, {});
  // The requests go out together, so either may arrive first.
  const sizes = whole.requests.map((stops) => stops.length).sort((a, b) => a - b);
  expect([sizes, whole.partial]).toEqual([[20, 60], false]);
  const cut = await read(hub, {}, 2);
  expect([cut.requests.length, cut.partial]).toEqual([1, true]);
});

it("asks for a mapped stop by the tracker's own number, and counts an unmapped one unread", async () => {
  const calls = [call("0-north", 6), call("0-far", 9, { stopId: "Q" })];
  const { feed, options, requests } = tracker(calls, {});
  const { partial } = await fetchWebWatchArrivals(
    { ...feed, stopIds: { P: 306 } },
    { ...options, routeIds: new Set(["7"]), stopIds: new Set(["P", "Q"]) },
  );
  expect(requests.flat().map(({ stopID }) => stopID)).toEqual([306, 306]);
  expect(partial).toBe(true);
  const unmapped = await fetchWebWatchArrivals(
    { ...feed, stopIds: { P: 306 } },
    { ...options, routeIds: new Set(["7"]), stopIds: new Set(["Q"]) },
  );
  expect([unmapped.arrivals, unmapped.partial]).toEqual([[], true]);
});
