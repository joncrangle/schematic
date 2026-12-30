import { Effect } from "effect";
import { expect, it } from "vitest";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";

const NOW = Date.parse("2026-10-28T21:00:00Z");

/** The minutes a card lists, `~` before a dashed one. */
async function board(
  rows: readonly { readonly at: number; readonly live?: boolean | null; readonly bus?: string }[],
  mapping: object = { realtimeField: "live" },
) {
  const feed: RealtimeFeedConfig = {
    kind: "station_departures",
    format: "json",
    url: `https://sample.test/${crypto.randomUUID()}/{stopId}`,
    responseMapping: {
      routesPath: "$",
      departuresField: "$",
      routeIdField: "route",
      timeField: "time",
      timeFormat: "epoch-seconds",
      tripIdField: "trip",
      headsignField: "sign",
      ...mapping,
    },
  };
  const source = createGenericStationsSource({
    agencyId: "sample",
    routeType: "bus",
    now: () => NOW,
    feeds: [feed],
    stations: [{ id: "hub", name: "Hub", lat: 45, lon: -63, lines: ["1"], platformIds: ["hub"] }],
    fetch: (async () =>
      Response.json(
        rows.map((row, index) => ({
          ...row,
          route: "1",
          sign: "Mall",
          trip: `t${index}`,
          time: NOW / 1000 + row.at * 60,
        })),
      )) as unknown as typeof fetch,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  return card!.arrivals.flatMap(({ times, timetabledTimes }) =>
    times.map((time) => `${timetabledTimes?.includes(time) ? "~" : ""}${(time - NOW) / 60_000}`),
  );
}

it("dashes the times a source says aren't live, each in the place it had", async () => {
  const rows = [
    { at: 5, live: false },
    { at: 10, live: true },
    { at: 15, live: false },
    { at: 20, live: true },
  ];
  expect(await board(rows)).toEqual(["~5", "10", "~15"]);
});

it("keeps a time live where a live departure shares its minute", async () => {
  expect(
    await board([
      { at: 5, live: false },
      { at: 5.5, live: true },
    ]),
  ).toEqual(["5"]);
});

it("doesn't call a time scheduled where the source doesn't say", async () => {
  expect(await board([{ at: 5, live: null }])).toEqual(["5"]);
  expect(await board([{ at: 5 }, { at: 9, bus: "7" }], { realtimeMarkerField: "bus" })).toEqual([
    "5",
    "9",
  ]);
});
