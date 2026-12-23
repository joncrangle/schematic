import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchInfoWebNotices } from "~/infrastructure/realtime/infoweb/infowebNotices";
import { fetchInfoWebArrivals } from "~/infrastructure/realtime/infoweb/infowebSource";

const timeZone = "America/Denver";
const local = (clock: string) => Date.parse(`2027-01-11T${clock}-07:00`);
let reads = 0;
/** Responses are cached by URL and body, so each read asks its own planner. */
const origin = () => `https://planner-${++reads}.test`;
const names = new Map([
  ["7", ["R7"]],
  ["8", ["R8"]],
  ["9", ["R9", "R9X"]],
]);
const reply = (result: unknown) => Response.json({ version: "1.1", result: [result] });

function planner(answer: (method: string, stopId: string, params: any) => unknown): typeof fetch {
  return async (_input, init) => {
    const { method, params } = JSON.parse(String(init?.body));
    return reply(answer(method, params.LinesRequest?.StopId, params));
  };
}

function readBoard(board: unknown, now: number, calls: readonly Partial<ScheduledCall>[] = []) {
  const lookup = Object.assign(() => Effect.succeed(new Map()), {
    callsAt: () =>
      Effect.succeed(
        calls.map((call) => ({
          routeId: "R7",
          stopId: "P",
          stopSequence: 4,
          first: false,
          boardable: true,
          ...call,
        })),
      ),
  }) as unknown as ScheduledStopLookup;
  return fetchInfoWebArrivals(
    {
      kind: "infoweb",
      format: "json",
      url: origin(),
      timeZone,
      stopIds: { P: "9001" },
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(["P", "unmapped"]),
      fetch: planner((_method, stopId) => {
        expect(stopId).toBe("9001");
        return board;
      }),
      getScheduledStopTimes: lookup,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R7", "R8"]),
          stopIds: new Set(["P"]),
          routesByShortName: names,
          stopsByCode: new Map([["42", ["P"]]]),
        }),
    },
  );
}
const row = (fields: Record<string, unknown>) => ({
  LineAbbr: "7",
  StopPublicId: "42",
  TripId: 555,
  ETimeUnadjusted: 43_200,
  RealTime: 43_320,
  IgnoreAdherence: false,
  VehicleNumber: "310",
  DestinationSign: "7 Downtown (Sample Transit)",
  ...fields,
});
const board = (...rows: unknown[]) => ({
  StopTimeResult: [{ Lines: [{}], StopTimesOutput: rows }],
});

it("keeps only tracked buses that riders can board, joined to their published trips", async () => {
  const { arrivals, partial } = await readBoard(
    board(
      row({}),
      row({ RealTime: null }),
      row({ IgnoreAdherence: true }),
      row({ ServiceAdjustmentTypes: [{ ServiceAdjustmentType: 4 }] }),
      row({ ETimeUnadjusted: 45_000, RealTime: 45_000 }),
      row({ ETimeUnadjusted: 46_800, RealTime: 46_860 }),
      row({ LineAbbr: "594" }),
    ),
    local("11:50:00"),
    [
      { tripId: "other", time: local("12:00:30") },
      { tripId: "555", time: local("12:00:00") },
      { tripId: "ends here", time: local("12:30:00"), boardable: false },
    ],
  );
  expect(partial).toBe(false);
  expect(arrivals).toMatchObject([
    { tripId: "555", vehicleId: "310", predictedTime: local("12:02:00"), delaySeconds: 120 },
    // A bus the timetable lacks still shows, named by its own sign.
    { tripId: "infoweb:555", predictedTime: local("13:01:00"), headsign: "Downtown" },
  ]);
});

it("keeps a bus whose short name two routes share, on the route that serves the stop", async () => {
  const { arrivals } = await readBoard(
    board(
      row({ LineAbbr: "9" }),
      row({ LineAbbr: "9", ETimeUnadjusted: 46_800, RealTime: 46_860 }),
    ),
    local("11:50:00"),
    [
      { routeId: "R9", tripId: "ends here", time: local("12:00:00"), boardable: false },
      { routeId: "R9X", tripId: "9X", time: local("12:00:00") },
    ],
  );
  expect(arrivals).toMatchObject([
    { routeId: "R9X", tripId: "9X" },
    { routeId: "R9X", tripId: "infoweb:555" },
  ]);
});

it.each([
  ["its service day", 87_000],
  ["its own day", 600],
])("places a bus after midnight counted from %s", async (_name, RealTime) => {
  const { arrivals } = await readBoard(
    board(row({ ETimeUnadjusted: RealTime, RealTime })),
    local("23:50:00"),
  );
  expect(arrivals[0]!.predictedTime).toBe(local("23:50:00") + 20 * 60_000);
});

it("reads a stop without service as quiet, and never another stop's board", async () => {
  const quiet = {
    StopTimeResult: [{ Lines: [{}] }],
    Validation: [{ Message: "There is no service at the requested Date-Time." }],
  };
  await expect(readBoard(quiet, local("03:00:00"))).resolves.toEqual({
    arrivals: [],
    partial: false,
  });
  for (const bad of [
    board(row({ StopPublicId: "43" })),
    { ...quiet, StopTimeResult: [{ Lines: [{ Fault: [{}] }] }] },
    { ...quiet, Validation: [{ Message: "No Stop Time from CTM Server!" }] },
  ])
    await expect(readBoard(bad, local("12:00:00"))).rejects.toThrow("unavailable");
});

const notices = (answer: Parameters<typeof planner>[0], boardStopIds?: readonly string[]) =>
  fetchInfoWebNotices({
    fetch: planner(answer),
    origin: origin(),
    timeZone,
    routesByShortName: names,
    boardStopIds,
  });

it("lists route notices once and keeps a notice for stops alone", async () => {
  const notice = {
    Id: "1",
    Title: "Rt 7 - Main St Detour",
    Statustype: "D",
    Begins: "01/09/2027",
    Expires: "01/31/2027 11:59 PM",
    Affects: "7",
    Texts: { Text: "<b>Main St closed</b>" },
  };
  const found = await notices((_method, _stop, { Type }) => ({
    Responsecode: "0",
    Statuses:
      Type === "S"
        ? [
            { Status: { ...notice, Affects: "9001" } },
            { Status: { ...notice, Id: "2", Title: "Rt 8 stop closed", Affects: "9001" } },
          ]
        : [notice, { ...notice, Id: "3", Title: "Snow", Affects: "GENERAL" }],
  }));
  expect(found).toMatchObject([
    {
      id: "notice:1",
      routes: ["R7"],
      start_time: "2027-01-09T07:00:00.000Z",
      expires_at: "2027-02-01T06:59:00.000Z",
    },
    { id: "notice:3", affectsAllRoutes: true },
    { id: "notice:2", routes: ["R8"] },
  ]);
});

it("collects remarks from boards, and fails rather than lose a board's remarks", async () => {
  const remark = (LineIdConst: number) => ({
    RemarkId: 70,
    LineIdConst,
    Validity: [{ FromDate: 20270109, ToDate: 30000101, FromTime: 3600, ToTime: 0 }],
    RemarkContent: [{ RemarkTitle: "Detour on Main", PlainText: "Between --- and ---" }],
  });
  const lines = [
    { LineIdConst: 1, LineAbbr: "7 " },
    { LineIdConst: 2, LineAbbr: "8" },
  ];
  const found = await notices(
    (_method, stop) => ({
      StopTimeResult: [{ Lines: lines, LinesRemarks: [remark(stop === "A" ? 1 : 2)] }],
    }),
    ["A", "B"],
  );
  expect(found).toEqual([
    expect.objectContaining({ routes: ["R7", "R8"], start_time: "2027-01-09T08:00:00.000Z" }),
  ]);
  expect(found[0]).not.toHaveProperty("expires_at");
  expect(found[0]).not.toHaveProperty("description");
  await expect(
    notices(
      (_method, stop) => (stop === "A" ? { StopTimeResult: [{ Lines: lines }] } : {}),
      ["A", "B"],
    ),
  ).rejects.toThrow();
});

it("carries every period of a remark", async () => {
  const day = (FromDate: number) => ({ FromDate, ToDate: FromDate, FromTime: 0, ToTime: 0 });
  const found = await notices(
    () => ({
      StopTimeResult: [
        {
          Lines: [{ LineIdConst: 1, LineAbbr: "7" }],
          LinesRemarks: [
            {
              RemarkId: 70,
              LineIdConst: 1,
              Validity: [day(20270109), day(20270116)],
              RemarkContent: [{ RemarkTitle: "Detour on Main" }],
            },
          ],
        },
      ],
    }),
    ["A"],
  );
  expect(found).toMatchObject([
    { start_time: "2027-01-09T07:00:00.000Z", expires_at: "2027-01-10T07:00:00.000Z" },
    { start_time: "2027-01-16T07:00:00.000Z", expires_at: "2027-01-17T07:00:00.000Z" },
  ]);
  expect(new Set(found.map(({ id }) => id)).size).toBe(2);
});
