import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";

const now = Date.parse("2027-01-04T17:35:20Z");
const line = (route: string, to: string, time: string, rest: string) =>
  `<hr/><h2><strong class="larger">#${route}&nbsp;</strong><!-- @22 --> To ${to} &nbsp;<strong class="larger">${time}</strong><span class="smaller"><br/>&nbsp;${rest}</span>`;
const page = (body: string, clock = "12:35 PM", stop = "0042") =>
  `<p>Currently: ${clock}&nbsp;62°F</p><ul><li>Selected Stop #: ${stop}</li></ul>${body}<hr /><p>- <a href="home.jsp">Home</a></p>`;
let serial = 0;
const read = (board: string) =>
  Effect.runPromise(
    createGenericGtfsRealtimeSource({
      agencyId: "sample",
      feeds: [
        {
          kind: "bustime",
          format: "html",
          url: `https://sample.test/${++serial}/bustime/wireless/html`,
          timeZone: "America/New_York",
        },
      ],
      now: () => now,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["4", "33"]),
          stopIds: new Set(["P"]),
          stopsByCode: new Map([["0042", ["P"]]]),
        }),
      fetch: (async () => new Response(board)) as typeof fetch,
    }).fetchRealtime(
      { agencyId: "sample", generatedAt: now, routes: [] },
      { stopIds: new Set(["P"]), routeIds: new Set(["4", "33"]) },
    ),
  );

it("keeps the buses a text page tracks, with the destinations it prints", async () => {
  const board = page(
    line("33", "NORTH SHORE", "DUE", "(Vehicle 722)") +
      line(
        "4",
        "EASTGATE &amp; HAMILTON PL",
        '1&nbsp;H</strong> <strong class="larger">9&nbsp;MIN',
        "(Vehicle 169)",
      ) +
      line("4", "DOWNTOWN", "24&nbsp;MIN", "SCH") +
      line("4", "DOWNTOWN", "27&nbsp;MIN", "(Last vehicle for route)") +
      line("33", "SOUTH SIDE", "40&nbsp;MIN", "(Vehicle 151 - Last vehicle for route)"),
  );

  const { arrivals, partial } = await read(board);

  expect(partial).toBe(false);
  expect(
    arrivals.map(({ routeId, headsign, vehicleId, predictedTime }) => [
      routeId,
      headsign,
      vehicleId,
      (predictedTime - now) / 60_000,
    ]),
  ).toEqual([
    ["33", "NORTH SHORE", "722", 0.5],
    ["4", "EASTGATE & HAMILTON PL", "169", 69],
    ["33", "SOUTH SIDE", "151", 40],
  ]);
  // A drawn line's first stop would otherwise turn these into arrivals that end there.
  expect(arrivals.every(({ directionAuthoritative }) => directionAuthoritative)).toBe(true);
});

it("reads a quiet stop as empty", async () => {
  const quiet = "<hr/><strong>No service is scheduled for this stop at this time.</strong>";

  expect(await read(page(quiet))).toMatchObject({ arrivals: [], partial: false });
});

const bus = line("4", "DOWNTOWN", "9&nbsp;MIN", "(Vehicle 168)");
it.each([
  ["a stuck clock", page(bus, "11:20 AM")],
  ["another stop", page(bus, "12:35 PM", "0043")],
  ["neither a bus nor a quiet stop", page("")],
  ["an unreadable countdown", page(line("4", "DOWNTOWN", "DELAYED", "(Vehicle 168)"))],
])("doesn't take a page with %s for a complete board", async (_name, board) => {
  expect(await read(board).catch(() => ({ partial: true, arrivals: [] }))).toMatchObject({
    partial: true,
    arrivals: [],
  });
});
