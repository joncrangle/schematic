import { Effect } from "effect";
import { expect, it } from "vitest";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { timetableTripIds } from "~/infrastructure/realtime/scheduledTripJoin";
import { trainsCancelledBy } from "~/infrastructure/realtime/untrackedTrips";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = Date.parse("2026-12-28T12:00:00-06:00");
const SECONDS = NOW / 1000;

/** Minutes from now that each timetabled train leaves the hub. */
const TIMETABLE = {
  801: 5,
  803: 20,
  804: 30,
  805: 35,
  317: 40,
  806: -5,
  807: -9,
  809: -11,
  811: 181,
};

const update = (number: number, ...rest: Uint8Array[]) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, `u${number}`),
      encodeMessage(
        3,
        concatBuffers(
          encodeMessage(
            1,
            concatBuffers(
              encodeString(1, `SL_X${number}_A`),
              encodeString(5, "SL"),
              ...(rest.length === 0 ? [encodeVarintField(4, 3)] : []),
            ),
          ),
          ...rest,
        ),
      ),
    ),
  );
const call = (minutes: number) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeMessage(3, encodeVarintField(2, SECONDS + minutes * 60)),
      encodeString(4, "platform-hub"),
    ),
  );
const notice = (id: string, headline: string, routeId = "SL") =>
  encodeAlertEntity({ id, selectors: [{ routeId }], effect: 8, headline });

async function board(
  settings: object,
  bodies: { trips?: Uint8Array; alerts?: Uint8Array } = {},
  timetableRoute = "SL",
  hubSequence = 1,
): Promise<{ rows: unknown[]; isStale: boolean }> {
  const {
    // 801 runs late, and the feed cancels 803 itself.
    trips = encodeFeed(SECONDS, [update(801, call(9)), update(803)]),
    alerts = encodeFeed(SECONDS, [notice("other", "Elevator out of service")]),
  } = bodies;
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  const source = createGenericStationsSource({
    agencyId: "sample",
    stations: [{ ...station!, lines: [timetableRoute], departureRouteIds: [timetableRoute] }],
    feeds: [
      {
        kind: "trip_updates",
        url: "https://sample.test/trips",
        format: "protobuf",
        ...settings,
      },
    ],
    fetch: (async (url: string) => {
      const body = new URL(url).pathname === "/trips" ? trips : alerts;
      return body.length > 0
        ? new Response(Uint8Array.from(body))
        : new Response(null, { status: 403 });
    }) as typeof fetch,
    now: () => NOW,
    routeLineMap: { SL: timetableRoute },
    getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
      callsAt: (routeIds: readonly string[]) =>
        Effect.succeed(
          Object.entries(routeIds.includes(timetableRoute) ? TIMETABLE : {}).map(
            ([number, minutes]) => ({
              tripId: `SL_X${number}_A`,
              routeId: timetableRoute,
              stopId: "platform-hub",
              stopSequence: hubSequence,
              time: NOW + minutes * 60_000,
              first: true,
              boardable: true,
            }),
          ),
        ),
      tripsBetween: () =>
        Effect.succeed(
          Object.entries(TIMETABLE).map(([number, minutes]) => ({
            tripId: `SL_X${number}_A`,
            routeId: timetableRoute,
            startsAt: NOW,
            serviceDate: "20261228",
            baseSeconds: 0,
            calls: [
              {
                sequence: hubSequence,
                stopId: "platform-hub",
                arrival: null,
                departure: minutes * 60,
              },
            ],
          })),
        ),
    }) satisfies ScheduledStopLookup,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  return {
    rows: card!.arrivals
      .flatMap((group) =>
        group.times.map((time) => [
          (time - NOW) / 60_000,
          group.timetabledTimes?.includes(time) ? "timetable" : "live",
        ]),
      )
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    isStale: card!.arrivalsStale === true,
  };
}

const timetable = { untrackedTrips: "timetable" };
const withNotices = {
  ...timetable,
  cancelledTrainNotices: { url: "https://sample.test/alerts", tripNumberPattern: "_X(\\d+)_" },
};

it("lists the trips a feed doesn't name where asked, with one late row at most before the next", async () => {
  expect(await board({})).toEqual({ rows: [[9, "live"]], isStale: false });
  expect(await board(timetable)).toEqual({
    rows: [
      [-5, "timetable"],
      [9, "live"],
      [30, "timetable"],
    ],
    isStale: false,
  });
});

it("lists a named trip's calls past the last one its update lists, where asked", async () => {
  // The feed names 803 with its first stop alone, two stops before the hub.
  const firstStop = encodeMessage(
    2,
    concatBuffers(
      encodeVarintField(1, 1),
      encodeMessage(3, encodeVarintField(2, SECONDS + 600)),
      encodeString(4, "platform-yard"),
    ),
  );
  const bodies = { trips: encodeFeed(SECONDS, [update(803, firstStop)]) };
  const read = async (settings: object, sequence: number) =>
    (await board(settings, bodies, "SL", sequence)).rows;
  const listsPast = { ...timetable, untrackedCallsAfterLast: true };
  expect(await read(timetable, 3)).not.toContainEqual([20, "timetable"]);
  expect(await read(listsPast, 3)).toContainEqual([20, "timetable"]);
  // A call the update reaches stays the feed's.
  expect(await read(listsPast, 1)).not.toContainEqual([20, "timetable"]);
});

it("leaves out the timetabled trip a bus under another trip's name could be running", async () => {
  const misnames = { ...timetable, misnamesTrips: true };
  const sequenced = (minutes: number) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeVarintField(1, 1),
        encodeMessage(3, encodeVarintField(2, SECONDS + minutes * 60)),
        encodeString(4, "platform-hub"),
      ),
    );
  const named = async (number: number, minutes: number, settings: object = misnames) =>
    (
      await board(settings, {
        trips: encodeFeed(SECONDS, [update(number, sequenced(minutes))]),
      })
    ).rows;
  // 807 was due nine minutes ago, so its bus is on one of the trips that leave before it calls.
  expect(await named(807, 30, timetable)).toContainEqual([5, "timetable"]);
  expect(await named(807, 30)).toEqual([[30, "live"]]);
  // A bus on its own trip leaves the others listed, but not one close enough to be the same bus.
  const own = await named(801, 9);
  expect(own).toContainEqual([9, "live"]);
  expect(own).toContainEqual([30, "timetable"]);
  expect(own).not.toContainEqual([20, "timetable"]);
});

it("lists unnamed trips of the declared routes only", async () => {
  expect((await board({ ...timetable, untrackedTripRouteIds: ["Other"] })).rows).toEqual([
    [9, "live"],
  ]);
  expect((await board({ ...timetable, untrackedTripRouteIds: ["SL"] })).rows).toHaveLength(3);
});

it("lists a timetable-only route from the timetable, not its estimates", async () => {
  // The feed calls the route "SL" and the timetable "Blue", as versioned feeds do.
  const listed = await board({ timetableRouteIds: ["Blue"] }, {}, "Blue");
  expect(listed.rows).toContainEqual([5, "timetable"]);
  expect(listed.rows.filter((row) => (row as unknown[])[1] === "live")).toEqual([]);
});

it("drops the timetable row of a train a notice cancels, never a live one", async () => {
  const alerts = encodeFeed(SECONDS, [
    notice("a", "SWS #805 Will not operate today, Mechanical issues."),
    notice("b", "SWS Trains #804 and #806 will not operate, mechanical issues."),
    notice("c", "ME Train 317 Delayed"),
    notice("d", "Train #801 will not operate."),
    notice("e", "Train #807 will not operate.", "OTHER"),
  ]);
  expect(await board(withNotices, { alerts })).toEqual({
    rows: [
      [-9, "timetable"],
      [9, "live"],
      [40, "timetable"],
    ],
    isStale: false,
  });
});

it("marks the card stale when either feed can't be read, adding no rows without the trip feed", async () => {
  const unread = new Uint8Array();
  expect(await board(withNotices, { trips: unread })).toEqual({ rows: [], isStale: true });
  const { rows, isStale } = await board(withNotices, { alerts: unread });
  expect([rows.length, isStale]).toEqual([3, true]);
});

it("withholds a train an alert cancels before it takes effect, and every row while alerts are unread", async () => {
  const settings = { ...timetable, cancelledTripsFrom: "https://sample.test/alerts" };
  const cancels = (number: number, effect: number, startsIn: number) =>
    encodeAlertEntity({
      id: `${number}`,
      selectors: [{ routeId: "SL", tripId: `SL_X${number}_A` }],
      effect,
      startSec: SECONDS + startsIn * 60,
    });
  const alerts = encodeFeed(SECONDS, [
    // In force only from the train's departure, as the MBTA files them.
    cancels(804, 1, 30),
    cancels(805, 2, 35),
    // Tomorrow's train has the same ID, and a delay cancels nothing.
    cancels(806, 1, 24 * 60),
    cancels(317, 3, 0),
  ]);
  expect(await board(settings, { alerts })).toEqual({
    rows: [
      [-5, "timetable"],
      [9, "live"],
      [40, "timetable"],
    ],
    isStale: false,
  });
  // Without the trip feed the timetable stands in, but not for a cancelled train.
  const down = await board(settings, { trips: new Uint8Array(), alerts });
  expect(down.rows).toContainEqual([20, "timetable"]);
  expect(down.rows).not.toContainEqual([30, "timetable"]);
  const unread = { alerts: new Uint8Array() };
  expect((await board(settings, { trips: new Uint8Array(), ...unread })).rows).toEqual([]);
  expect(await board(settings, unread)).toEqual({ rows: [[9, "live"]], isStale: true });
  // A board without those routes lists nothing from the timetable, so it stays current.
  expect(await board({ ...settings, untrackedTripRouteIds: ["Other"] }, unread)).toEqual({
    rows: [[9, "live"]],
    isStale: false,
  });
});

it.each([
  ["Trains #804 and #806 are cancelled due to a signal problem", ["804", "806"]],
  [
    "Train #804, scheduled to depart Hub at 5:35 PM, will not operate due to a crew shortage. Train #806, scheduled to depart Hub at 6:05 PM will accommodate passengers.",
    ["804"],
  ],
  ["Train 804 will not operate between Hub and Union", []],
  ["Train 804 will not operate tomorrow", []],
  ["Passengers for train 804 will not operate doors", []],
])("reads the trains cancelled by: %s", (text, numbers) => {
  expect(trainsCancelledBy(text)).toEqual(numbers);
});

it("trusts a joined feed's own trip IDs only while most are the timetable's", () => {
  const feed = { tripJoin: "stops-and-time" } as const;
  const feedIds = ["1", "2", "3", "cancelled"];
  const joined = (...pairs: [string, string][]) => timetableTripIds(feedIds, feed, new Map(pairs));

  expect(joined(["1", "1"], ["2", "2"], ["3", "9"])).toEqual([...feedIds, "1", "2", "9"]);
  // The cancelled trip has nothing to join by, so it would be listed as scheduled.
  expect(joined(["1", "7"], ["2", "8"], ["3", "3"])).toBeUndefined();
  expect(joined()).toBeUndefined();
  expect(timetableTripIds([], feed)).toEqual([]);
});
