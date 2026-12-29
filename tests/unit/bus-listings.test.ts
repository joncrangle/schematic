import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchArrivalPages } from "~/infrastructure/realtime/arrivalPages";

const local = (clock: string) => Date.parse(`2027-01-11T${clock}-10:00`);
let reads = 0;

const row = (route: string, sign: string, state: string) =>
  `<li><a href='board.asp?s=P&r=${route}&v=310'><b>${sign.replace(" ", "<i> </i>")}</b><br>` +
  `<i>Eastbound<br>${state}</i></a></li>`;
const call = (tripId: string, clock: string, boardable: boolean): ScheduledCall => ({
  tripId,
  routeId: "R7",
  stopId: "P",
  stopSequence: 1,
  time: local(clock),
  first: false,
  boardable,
});

function readPage(
  rows: string,
  now: number,
  { stop = "P", clock = "11:50 AM", calls = [] as ScheduledCall[] | Error } = {},
) {
  const callsAt = () => (calls instanceof Error ? Effect.fail(calls) : Effect.succeed(calls));
  return fetchArrivalPages(
    {
      kind: "arrival_pages",
      format: "html",
      layout: "bus-listing",
      // Responses are cached by URL, so each read asks its own site.
      url: `https://listing-${++reads}.test/board.asp`,
      timeZone: "Pacific/Honolulu",
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(["P"]),
      fetch: async () =>
        new Response(
          `<h2 style="color:black">Main St (Stop: ${stop})</h2>
          <h3>last update: <span id="t">${clock}</span></h3>
          <div id="listing"><ul>${rows}</ul></div>`,
        ),
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt,
      }) as unknown as ScheduledStopLookup,
      getTripTerminals: (_route, tripIds) =>
        Effect.succeed(
          new Map(
            tripIds.map((id) => [
              id,
              { stopId: "Z", stopSequence: 9, headsign: id.startsWith("in") ? "DEPOT" : "Beach" },
            ]),
          ),
        ),
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R7", "W"]),
          stopIds: new Set(["P"]),
          routesByShortName: new Map([
            ["7", ["R7"]],
            ["W LINE", ["W"]],
          ]),
        }),
    },
  );
}

it("lists every tracked bus and no timetable time", async () => {
  const { arrivals, partial } = await readPage(
    row("7", "7 Beach", "Bus 310 &#183; arriving in 1 minute") +
      row("7", "7 Beach", "scheduled &middot; 11:55 AM") +
      row("7", "7 Beach", "scheduled (no GPS signal) &middot; 11:58 AM") +
      row("7", "7 Depot", "Bus 311 &#183; Departing") +
      row("7", "7 Depot", "Bus 312 &#183; Departed") +
      row("W LINE", "W LINE HARBOR &amp; Mall", "Bus 313 &#183; 12:05 PM"),
    local("11:50:20"),
  );
  expect(partial).toBe(false);
  expect(arrivals).toMatchObject([
    { routeId: "R7", vehicleId: "310", predictedTime: local("11:51:00"), headsign: "Beach" },
    { routeId: "R7", vehicleId: "311", predictedTime: local("11:50:50"), headsign: "Depot" },
    { routeId: "W", vehicleId: "313", predictedTime: local("12:05:00"), headsign: "HARBOR & Mall" },
  ]);
  expect(arrivals).toHaveLength(3);
});

it("drops only a bus that every published call it could be ends here", async () => {
  const rows = row("7", "7 Depot", "Bus 1 &#183; 12:00 PM");
  const count = async (calls: ScheduledCall[] | Error) => {
    const { arrivals, partial } = await readPage(rows, local("11:50:00"), { calls });
    return [arrivals.length, partial];
  };
  expect(await count([call("in-1", "12:00:00", false)])).toEqual([0, false]);
  // Another destination's departures don't make this one a departure.
  const leaving = call("out-1", "12:00:00", true);
  expect(await count([call("in-1", "12:00:00", false), leaving])).toEqual([0, false]);
  expect(
    await count([call("in-1", "12:00:00", false), call("in-2", "11:40:00", true), leaving]),
  ).toEqual([1, false]);
  expect(await count(new Error("no timetable"))).toEqual([1, true]);
});

it("places times across midnight", async () => {
  const { arrivals } = await readPage(
    row("7", "7 Beach", "Bus 1 &#183; 12:04 AM"),
    local("23:58:00"),
    { clock: "11:57 PM" },
  );
  expect(arrivals).toMatchObject([{ predictedTime: local("23:58:00") + 6 * 60_000 }]);
});

it("never reads an unknown page or row as quiet", async () => {
  const quiet = "<li>no arrivals scheduled</li>";
  const now = local("11:50:00");
  await expect(readPage(quiet, now)).resolves.toEqual({ arrivals: [], partial: false });
  await expect(readPage("", now)).rejects.toThrow("unavailable");
  await expect(readPage(quiet, now, { stop: "Q" })).rejects.toThrow("unavailable");
  await expect(readPage(quiet, now, { clock: "11:40 AM" })).rejects.toThrow("unavailable");
  await expect(
    readPage(
      row("7", "7 Beach", "Bus 1 &#183; 12:00 PM") + row("7", "7 Beach", "Bus 2 &#183; soon"),
      now,
    ),
  ).resolves.toMatchObject({ partial: true, arrivals: [{ vehicleId: "1" }] });
});
