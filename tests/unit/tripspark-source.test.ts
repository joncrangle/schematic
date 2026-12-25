import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { fetchTripSparkArrivals } from "~/infrastructure/realtime/tripspark/tripsparkSource";
const now = Date.parse("2027-01-11T12:00:00Z");
it("joins public codes, shares the anonymous handshake, and excludes timetable rows", async () => {
  let handshakes = 0;
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://sample.test/") {
      handshakes++;
      return new Response(
        '<script>new Home.HomeViewModel("/", "maps", { culture: "en" }, "ZmljdGlvbmFs", document.body);</script>',
        { headers: { "Set-Cookie": ".MyRide.RequestVerificationToken=session; Path=/; HttpOnly" } },
      );
    }
    expect(new Headers(init?.headers).get("RequestVerificationToken")).toBe("fictional");
    expect(new Headers(init?.headers).get("Cookie")).toBe(
      ".MyRide.RequestVerificationToken=session",
    );
    if (url.includes("GetBaseData"))
      return Response.json({ routes: [{ key: "route-key", shortName: "7", directionList: [] }] });
    if (url.includes("GetVehicles"))
      return Response.json([
        {
          routeKey: "route-key",
          vehiclesByDirections: [
            {
              vehicles: [
                {
                  key: "bus",
                  location: {
                    latitude: 52,
                    longitude: -113,
                    lastGpsDate: "2027-01-11T12:00:00",
                    heading: 180,
                  },
                },
              ],
            },
          ],
        },
      ]);
    expect(JSON.parse(String(init?.body))).toMatchObject({ stopCode: "0042", date: "2027-01-11" });
    return Response.json({
      routeStopSchedules: [
        {
          routeNumber: "7",
          directionName: "Downtown",
          stopTimes: [
            {
              tripPointId: "point",
              estimatedDepartTimeUtc: "2027-01-11T12:03:00Z",
              isRealtime: true,
              isCancelled: false,
              isOffRoute: false,
            },
            {
              tripPointId: "scheduled",
              estimatedDepartTimeUtc: "2027-01-11T12:05:00Z",
              isRealtime: false,
            },
          ],
        },
      ],
    });
  };
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [
      {
        kind: "tripspark",
        format: "json",
        url: "https://sample.test",
        dateTimezone: "UTC",
        vehicleTimeZone: "UTC",
        sessionTokenArgument: 3,
        pollIntervalSeconds: 60,
      },
    ],
    fetch,
    now: () => now,
    getSourceAgencyScope: () =>
      Effect.succeed({
        routeIds: new Set(["R7"]),
        stopIds: new Set(["P"]),
        routesByShortName: new Map([["7", ["R7"]]]),
        stopsByCode: new Map([["0042", ["P"]]]),
      }),
  });
  const result = await Effect.runPromise(
    source.fetchRealtime(
      { agencyId: "sample", generatedAt: now, routes: [] },
      { routeIds: new Set(["R7"]), stopIds: new Set(["P"]) },
    ),
  );
  expect(result).toMatchObject({
    partial: false,
    vehicles: [{ vehicleId: "bus", routeId: "R7", timestamp: now }],
    arrivals: [
      {
        tripId: "tripspark:point",
        stopId: "P",
        routeId: "R7",
        predictedTime: now + 180000,
        isRealtime: true,
      },
    ],
  });
  expect(result.arrivals).toHaveLength(1);
  expect(handshakes).toBe(1);
});

it("keeps the readable departures of a stop board and fails one with none", async () => {
  const good = {
    tripPointId: "good",
    estimatedDepartTimeUtc: "2027-01-11T12:03:00Z",
    isRealtime: true,
  };
  // Each board has its own host, past the shared poll cache.
  const read = (host: string, stopTimes: unknown[]) =>
    fetchTripSparkArrivals(
      {
        kind: "tripspark",
        format: "json",
        url: `https://${host}.test`,
        dateTimezone: "UTC",
        vehicleTimeZone: "UTC",
      },
      {
        agencyId: "sample",
        now: () => now,
        stopIds: new Set(["P", "no-code"]),
        fetch: async () =>
          Response.json({ routeStopSchedules: [{ routeNumber: "7", stopTimes }, null] }),
        getSourceAgencyScope: () =>
          Effect.succeed({
            routeIds: new Set(["7"]),
            stopIds: new Set(["P", "no-code"]),
            stopsByCode: new Map([["0042", ["P"]]]),
          }),
      },
    );
  const bad = { ...good, tripPointId: "bad", estimatedDepartTimeUtc: null };
  await expect(read("mixed", [bad, good])).resolves.toMatchObject({
    partial: true,
    arrivals: [{ tripId: "tripspark:good" }],
  });
  await expect(read("unreadable", [bad])).rejects.toThrow("All TripSpark stop boards failed");
});

it("asks by stop id without stop codes and reads a zero-padded route number", async () => {
  const asked: unknown[] = [];
  const result = await fetchTripSparkArrivals(
    {
      kind: "tripspark",
      format: "json",
      url: "https://numbered-by-id.test",
      dateTimezone: "UTC",
      vehicleTimeZone: "UTC",
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(["S1"]),
      fetch: async (_input, init) => {
        asked.push(JSON.parse(String(init?.body)));
        return Response.json({
          routeStopSchedules: [
            {
              routeNumber: "07",
              stopTimes: [
                {
                  tripPointId: "point",
                  estimatedDepartTimeUtc: "2027-01-11T12:03:00Z",
                  isRealtime: true,
                },
              ],
            },
          ],
        });
      },
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["7"]),
          stopIds: new Set(["S1"]),
          routesByShortName: new Map([["7", ["7"]]]),
          stopsByCode: new Map(),
        }),
    },
  );
  expect(asked).toMatchObject([{ stopCode: "S1" }]);
  expect(result.arrivals).toMatchObject([{ stopId: "S1", routeId: "7" }]);
});

it.each([
  ["Out Bound", { label: "Outbound", generatedLabel: "outbound" }],
  ["Regular Loop", { label: "Loop", isLoop: true }],
  ["Full Route", { label: "Loop", isLoop: true }],
  ["Non-Peak", { label: "Loop", isLoop: true }],
  ["CCW", { label: "Counterclockwise" }],
  ["to/from Fairview & Mill Stn.", { label: "Loop", isLoop: true }],
  ["South / Sud", { label: "Southbound", generatedLabel: "southbound" }],
  ["Mill Stn.", { label: "→ Mill Stn." }],
  // The route's own name says nothing about where the bus goes.
  ["Express", { label: "" }],
])("labels a departure whose site calls its direction %s", async (directionName, expected) => {
  const source = createGenericStationsSource({
    agencyId: "sample",
    routeType: "bus",
    now: () => now,
    stations: [{ id: "S1", name: "Hub", lat: 43, lon: -79, lines: ["7"], platformIds: ["S1"] }],
    feeds: [
      {
        kind: "tripspark",
        format: "json",
        url: `https://${directionName.replace(/\W+/g, "-").replace(/-$/, "")}.test`,
        dateTimezone: "UTC",
        vehicleTimeZone: "UTC",
      },
    ],
    fetch: (async () =>
      Response.json({
        routeStopSchedules: [
          {
            routeNumber: "7",
            routeName: "Express Weekday",
            directionName,
            stopTimes: [
              {
                tripPointId: "point",
                estimatedDepartTimeUtc: "2027-01-11T12:03:00Z",
                isRealtime: true,
              },
            ],
          },
        ],
      })) as unknown as typeof fetch,
    getSourceAgencyScope: () =>
      Effect.succeed({
        routeIds: new Set(["7"]),
        stopIds: new Set(["S1"]),
        stopsByCode: new Map(),
      }),
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["S1"] }));
  const [row] = card!.arrivals;
  expect({
    label: row!.label,
    ...(row!.generatedLabel ? { generatedLabel: row!.generatedLabel } : {}),
    ...(row!.isLoop ? { isLoop: row!.isLoop } : {}),
  }).toEqual(expected);
  expect(row!.times).toEqual([now + 180_000]);
});

it("answers from the next times while a slow stop board is computed, losing no cancellation", async () => {
  const asked: unknown[] = [];
  const at = (minute: string) => `2027-01-11T12:${minute}:00Z`;
  const call = (minute: string, more = {}) => ({
    tripPointId: minute,
    estimatedDepartTimeUtc: at(minute),
    isRealtime: true,
    ...more,
  });
  let slow = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("GetStopEstimates")) {
      if (slow) return new Promise<Response>(() => {});
      return Response.json({
        routeStopSchedules: [
          {
            routeNumber: "7",
            directionName: "Outbound",
            stopTimes: [call("10"), call("20", { isCancelled: true })],
          },
        ],
      });
    }
    if (url.includes("GetBaseData"))
      return Response.json({
        routes: [
          {
            key: "seven",
            shortName: "7",
            directionList: [{ direction: { key: "out", name: "Outbound" } }],
          },
          {
            key: "nine",
            shortName: "9",
            directionList: [{ direction: { key: "in", name: "Inbound" } }],
          },
        ],
      });
    asked.push(JSON.parse(String(init?.body)));
    const stop = (directionKey: string, minutes: string[]) => ({
      directionKey,
      stopCode: "0042",
      nextStopTimes: minutes.map((minute) => call(minute)),
    });
    return Response.json([
      { routeKey: "seven", nearbyStops: [stop("out", ["10", "21", "30"])] },
      { routeKey: "nine", nearbyStops: [stop("in", ["15"])] },
    ]);
  };
  let clock = now;
  const read = () =>
    fetchTripSparkArrivals(
      {
        kind: "tripspark",
        format: "json",
        url: "https://slow.test",
        dateTimezone: "UTC",
        vehicleTimeZone: "UTC",
        pollIntervalSeconds: 60,
      },
      {
        agencyId: "sample",
        now: () => clock,
        quickAfterMs: 5,
        stopIds: new Set(["P"]),
        fetch,
        // Route 9 is proven to end here; nothing is proven of route 7.
        getRouteTerminals: () =>
          Effect.succeed(
            new Map([["R9", { stopId: "P", stopSequence: 9, callsAtEnd: 1, isCircuit: false }]]),
          ),
        getSourceAgencyScope: () =>
          Effect.succeed({
            routeIds: new Set(["R7", "R9"]),
            stopIds: new Set(["P"]),
            routesByShortName: new Map([
              ["7", ["R7"]],
              ["9", ["R9"]],
            ]),
            stopsByCode: new Map([["0042", ["P"]]]),
          }),
      },
    );
  const full = await read();
  expect(full.partial).toBe(false);
  expect(asked).toHaveLength(0);
  slow = true;
  clock += 61_000;
  const quick = await read();
  expect(quick).toMatchObject({ partial: true, replaces: true });
  expect(quick.arrivals.map((a) => [a.routeId, a.predictedTime])).toEqual([
    ["R7", Date.parse(at("10"))],
    ["R7", Date.parse(at("30"))],
  ]);
  expect(asked).toHaveLength(1);
});

/** A full board first, then a slow one, so the second read answers from the next times. */
async function readNextTimesAfter(
  host: string,
  fullBoard: readonly Record<string, unknown>[],
  nextStops: readonly unknown[],
  slowBoard = () => new Promise<Response>(() => {}),
) {
  let slow = false,
    clock = now;
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("GetStopEstimates")) {
      if (slow) return slowBoard();
      return Response.json({
        routeStopSchedules: [{ routeNumber: "7", directionName: "Outbound", stopTimes: fullBoard }],
      });
    }
    if (url.includes("GetBaseData"))
      return Response.json({
        routes: [
          {
            key: "seven",
            shortName: "7",
            directionList: [{ direction: { key: "out", name: "Outbound" } }],
          },
        ],
      });
    return Response.json([{ routeKey: "seven", nearbyStops: nextStops }]);
  };
  const read = () =>
    fetchTripSparkArrivals(
      {
        kind: "tripspark",
        format: "json",
        url: `https://${host}.test`,
        dateTimezone: "UTC",
        vehicleTimeZone: "UTC",
        pollIntervalSeconds: 60,
      },
      {
        agencyId: "sample",
        now: () => clock,
        quickAfterMs: 5,
        stopIds: new Set(["P", "Q"]),
        fetch,
        getSourceAgencyScope: () =>
          Effect.succeed({
            routeIds: new Set(["R7"]),
            stopIds: new Set(["P", "Q"]),
            routesByShortName: new Map([["7", ["R7"]]]),
            stopsByCode: new Map([
              ["0042", ["P"]],
              ["0043", ["Q"]],
            ]),
          }),
      },
    );
  await read();
  slow = true;
  clock += 61_000;
  return read();
}
const callAt = (time: string, more = {}) => ({
  tripPointId: time,
  estimatedDepartTimeUtc: `2027-01-11T${time}Z`,
  isRealtime: true,
  ...more,
});
const nextStop = (stopCode: string, times: string[]) => ({
  directionKey: "out",
  stopCode,
  nextStopTimes: times.map((time) => callAt(time)),
});

it("takes at most one next time for a remembered cancellation, and none in doubt", async () => {
  const kept = async (host: string, running: string[], next: string[]) => {
    const result = await readNextTimesAfter(
      host,
      [callAt("12:20:00", { isCancelled: true }), ...running.map((time) => callAt(time))],
      [nextStop("0042", next), nextStop("0043", [])],
    );
    return result.arrivals.map((a) => new Date(a.predictedTime).toISOString().slice(11, 19));
  };
  // The closest goes; its neighbour, perhaps a replacement, stays.
  expect(await kept("closest", [], ["12:20:30", "12:22:00"])).toEqual(["12:22:00"]);
  // A running call listed as close to the next time may be the one it names.
  expect(await kept("running", ["12:21:00"], ["12:21:00"])).toEqual(["12:21:00"]);
  expect(await kept("replacement", ["12:20:00"], ["12:20:00"])).toEqual(["12:20:00"]);
  expect(await kept("tie", [], ["12:19:00", "12:21:00"])).toEqual(["12:19:00", "12:21:00"]);
});

it("keeps an earlier read's calls when the next times leave a stop out", async () => {
  const board = [callAt("12:20:00")];
  const whole = await readNextTimesAfter("whole", board, [
    nextStop("0042", ["12:20:00"]),
    nextStop("0043", []),
  ]);
  expect(whole.replaces).toBe(true);
  const gap = await readNextTimesAfter("gap", board, [nextStop("0042", ["12:20:00"])]);
  expect(gap).toMatchObject({ partial: true });
  expect(gap.replaces).toBeUndefined();
  // With the board failing too, an answer naming none of the asked stops is no answer.
  const failing = () =>
    new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("down")), 20));
  await expect(readNextTimesAfter("none", board, [], failing)).rejects.toThrow();
});
