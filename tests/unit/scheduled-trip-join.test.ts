import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { TripTerminal } from "~/domain/surface/boarding";
import type { ScheduledStopLookup, ScheduledTrip } from "~/domain/surface/scheduledStopTimes";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const OUT = ["west", "mid", "hub", "park", "east"];
const BACK = ["east", "park", "hub", "mid", "west"];
const SHORT = ["west", "mid", "hub", "park"];

/** A published trip whose calls are five minutes apart, starting this many minutes from now. */
const published = (tripId: string, stops: readonly string[], starts: number): ScheduledTrip => ({
  tripId,
  routeId: "7",
  startsAt: NOW + starts * MINUTE,
  serviceDate: "20270115",
  baseSeconds: 0,
  calls: stops.map((stopId, index) => ({
    sequence: index + 1,
    stopId,
    arrival: index * 300,
    departure: index * 300,
  })),
});

interface LiveTrip {
  readonly id: string;
  /** Stop, minutes from now and, where the feed states one, the sequence. */
  readonly calls: readonly (readonly [stop: string, minutes: number, sequence?: number])[];
}

const DIRECTIONS: Readonly<Record<string, number>> = { out: 0, "out-late": 0, short: 0, back: 1 };

function setup(live: readonly LiveTrip[], timetable: readonly ScheduledTrip[] | "unavailable") {
  const feed = encodeFeed(
    NOW / 1000,
    live.map(({ id, calls }) =>
      encodeMessage(
        2,
        concatBuffers(
          encodeString(1, id),
          encodeMessage(
            3,
            concatBuffers(
              encodeMessage(1, concatBuffers(encodeString(1, id), encodeString(5, "7"))),
              ...calls.map(([stop, minutes, sequence]) =>
                encodeMessage(
                  2,
                  concatBuffers(
                    ...(sequence === undefined ? [] : [encodeVarintField(1, sequence)]),
                    encodeMessage(3, encodeVarintField(2, NOW / 1000 + minutes * 60)),
                    encodeString(4, stop),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const feeds: readonly RealtimeFeedConfig[] = [
    { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
    {
      kind: "trip_updates",
      url: "https://example.test/trips",
      format: "protobuf",
      tripJoin: "stops-and-time",
    },
  ];
  const getScheduledStopTimes: ScheduledStopLookup = Object.assign(
    () => Effect.succeed(new Map()),
    {
      tripsBetween: () =>
        timetable === "unavailable"
          ? Effect.fail(new Error("packs unavailable"))
          : Effect.succeed(timetable),
    },
  );
  return {
    agencyId: "sample",
    feeds,
    fetch: (async (url: string) =>
      new Response(
        new Uint8Array(url.endsWith("/trips") ? feed : encodeFeed(NOW / 1000, [])),
      )) as typeof globalThis.fetch,
    now: () => NOW,
    getScheduledStopTimes,
    getRoutesForTrips: (ids: readonly string[]) =>
      Effect.succeed(
        new Map(ids.map((id) => [id, { routeId: "7", directionId: DIRECTIONS[id] ?? 0 }] as const)),
      ),
  };
}

const ENDS: Readonly<Record<string, TripTerminal>> = {
  out: { stopId: "east", stopSequence: 5, headsign: "East End", directionId: 0 },
  "out-late": { stopId: "east", stopSequence: 5, headsign: "East End", directionId: 0 },
  short: { stopId: "park", stopSequence: 4, headsign: "Park", directionId: 0 },
  back: { stopId: "west", stopSequence: 5, headsign: "West End", directionId: 1 },
};

async function hubBoard(
  live: readonly LiveTrip[],
  timetable: readonly ScheduledTrip[] | "unavailable",
) {
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  const source = createGenericStationsSource({
    ...setup(live, timetable),
    stations: [{ ...station!, platformIds: ["hub"], lines: ["7"] }],
    getTripTerminals: (_route, ids) =>
      Effect.succeed(new Map(ids.flatMap((id) => (ENDS[id] ? [[id, ENDS[id]] as const] : [])))),
    getDirectionsForTrips: (_route, ids) =>
      Effect.succeed(
        new Map(ids.flatMap((id) => (id in DIRECTIONS ? [[id, DIRECTIONS[id]!] as const] : []))),
      ),
  });
  const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  return cards
    .flatMap((card) => card.arrivals)
    .map(({ label, times }) => [label, times.map((time) => (time - NOW) / MINUTE)]);
}

const timetable = [
  published("out", OUT, -5),
  published("out-late", OUT, 25),
  published("back", BACK, 0),
];

describe("trips joined to the timetable by stops and time", () => {
  it("ignores a feed ID that belongs to a different published trip", async () => {
    expect(
      await hubBoard(
        [
          {
            id: "back",
            calls: [
              ["hub", 7, 3],
              ["park", 12, 4],
            ],
          },
        ],
        timetable,
      ),
    ).toEqual([["→ East End", [7]]]);
  });

  it("joins a feed that numbers its calls differently and adds an unpublished stop", async () => {
    expect(
      await hubBoard(
        [
          {
            id: "901",
            calls: [
              ["west", 0, 11],
              ["mid", 5, 12],
              ["temporary", 7, 13],
              ["hub", 10, 14],
              ["park", 15, 15],
              ["east", 20, 16],
            ],
          },
        ],
        [published("out", OUT, 0)],
      ),
    ).toEqual([["→ East End", [10]]]);
  });

  it("keeps a late bus listed without a destination when trips ending elsewhere fit it too", async () => {
    const shared = [published("out", OUT, -10), published("short", SHORT, 5)];
    const late: LiveTrip = {
      id: "901",
      calls: [
        ["mid", 3, 2],
        ["hub", 8, 3],
      ],
    };
    const punctual: LiveTrip = {
      id: "902",
      calls: [
        ["mid", 10, 2],
        ["hub", 15, 3],
      ],
    };
    expect(await hubBoard([late], shared)).toEqual([["", [8]]]);
    expect(await hubBoard([punctual], shared)).toEqual([["→ Park", [15]]]);
  });

  it("still lists a departure when no published trip fits", async () => {
    const trips = [published("out", OUT, 600)];

    expect(await hubBoard([{ id: "back", calls: [["hub", 7, 3]] }], trips)).toEqual([["", [7]]]);
  });

  it("gives nearby departures the joined trip's direction and keeps the feed's trip ID", async () => {
    const source = createGenericGtfsRealtimeSource(
      setup(
        [
          {
            id: "902",
            calls: [
              ["park", 6, 2],
              ["hub", 11, 3],
            ],
          },
        ],
        timetable,
      ),
    );
    const { arrivals } = await Effect.runPromise(
      source.fetchRealtime(
        { agencyId: "sample", generatedAt: NOW, routes: [] },
        { stopIds: new Set(["hub"]), routeIds: new Set(["7"]) },
      ),
    );
    expect(arrivals).toMatchObject([{ tripId: "902", staticTripId: "back", directionId: 1 }]);
  });
});

it("names a trip whose ID differs from the timetable's only by its calendar suffix", async () => {
  const { feeds, ...options } = setup([{ id: "short_M31", calls: [["hub", 7, 3]] }], "unavailable");
  const [station] = makeStationSchematic(["Hub"]).stationIndex!;
  const source = createGenericStationsSource({
    ...options,
    feeds: feeds.map((feed) =>
      feed.kind === "trip_updates"
        ? { ...feed, tripJoin: undefined, stripTripIdSuffixPattern: "_M\\d+$" }
        : feed,
    ),
    stations: [{ ...station!, platformIds: ["hub"], lines: ["7"] }],
    getTripTerminals: (_route, ids) =>
      Effect.succeed(new Map(ids.flatMap((id) => (ENDS[id] ? [[id, ENDS[id]] as const] : [])))),
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  expect(card!.arrivals.map(({ label }) => label)).toEqual(["→ Park"]);
});

describe("stops joined to the timetable by trip and sequence", () => {
  /** The board of a feed that names its route 7 differently from the agency, which calls it Blue. */
  async function blueBoard(live: readonly LiveTrip[]) {
    const { feeds, getScheduledStopTimes, ...options } = setup(live, timetable);
    const stations = makeStationSchematic(["Hub", "Park", "Mid"]).stationIndex!;
    const source = createGenericStationsSource({
      ...options,
      feeds: feeds.map((feed) =>
        feed.kind === "trip_updates"
          ? { ...feed, tripJoin: undefined, stopJoin: "trip-sequence" as const }
          : feed,
      ),
      stations: stations.map((station) => ({
        ...station,
        platformIds: [station.id.replace("feed-", "")],
        lines: ["Blue"],
        departureRouteIds: ["Blue"],
      })),
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), getScheduledStopTimes, {
        routeIdAliases: () => ({ "7": "Blue" }),
        stopsByTrip: () =>
          Effect.succeed(
            new Map(
              timetable.map(({ tripId, calls }) => [
                tripId,
                new Map(calls.map(({ sequence, stopId }) => [sequence, stopId])),
              ]),
            ),
          ),
      }),
    });
    const cards = await Effect.runPromise(
      source.fetchByIds({ stationIds: ["hub", "park", "mid"] }),
    );
    return Object.fromEntries(
      cards.map((card) => [
        card.stationName,
        [
          card.arrivals.flatMap(({ times }) => times.map((time) => (time - NOW) / MINUTE)),
          card.arrivalsStale ? "partial" : "complete",
        ],
      ]),
    );
  }

  it("places the feed's own stop IDs by the calls their trips publish", async () => {
    expect(
      await blueBoard([
        {
          id: "out",
          calls: [
            ["9003", 7, 3],
            ["9004", 12, 4],
          ],
        },
      ]),
    ).toEqual({ Hub: [[7], "complete"], Park: [[12], "complete"], Mid: [[], "complete"] });
  });

  it("leaves out a renumbered trip's unknown stop and marks only its possible boards partial", async () => {
    expect(
      await blueBoard([
        {
          id: "out",
          // A detour dropped "west", so every later call sits one place early.
          calls: [
            ["mid", 2, 1],
            ["9003", 7, 2],
            ["park", 12, 3],
          ],
        },
      ]),
    ).toEqual({ Hub: [[], "partial"], Park: [[12], "complete"], Mid: [[2], "complete"] });
  });

  it("marks a trip's boards partial when an unknown stop states no sequence", async () => {
    expect(
      await blueBoard([
        {
          id: "out",
          calls: [
            ["mid", 2, 2],
            ["9003", 7],
          ],
        },
      ]),
    ).toEqual({ Hub: [[], "partial"], Park: [[], "partial"], Mid: [[2], "complete"] });
  });
});
