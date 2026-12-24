import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchArrivalPages } from "~/infrastructure/realtime/arrivalPages";

const local = (clock: string) => Date.parse(`2027-01-11T${clock}-07:00`);
let reads = 0;

const row = (fields: { bus?: string; due?: string; scheduled?: string; status?: string }) => {
  const {
    bus = "310",
    due = "12:02",
    scheduled = "12:00 PM",
    status = "reporting and arriving Late.",
  } = fields;
  return `<tr id="Grd" title="Bus #${bus} - TripId: 555 - BLOCK: 9 - SchedTime: ${scheduled}" class="more">
    <td><span id="Grd_lbRoutheShortName_0">7</span>
    <img id="Grd_imgWifi_0" alt="Bus is ${status}" /></td>
    <td><span id="Grd_lbTripHeadSign_0">Downtown &amp; Mall</span></td>
    <td><span id="Grd_lbArrivalTime_0" class="t">${due}</span></td></tr>`;
};

function readPage(rows: string, now: number, loaded = "P") {
  const lookup = Object.assign(() => Effect.succeed(new Map()), {
    callsAt: () => Effect.succeed([]),
  }) as unknown as ScheduledStopLookup;
  return fetchArrivalPages(
    {
      kind: "arrival_pages",
      format: "html",
      // Responses are cached by URL, so each read asks its own site.
      url: `https://bus-${++reads}.test/stop`,
      timeZone: "America/Denver",
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(["P"]),
      fetch: async () =>
        new Response(
          `<input type="hidden" id="Arrivals_txtLoadedStopId" value="${loaded}" /><table>${rows}</table>`,
        ),
      getScheduledStopTimes: lookup,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R7"]),
          stopIds: new Set(["P"]),
          routesByShortName: new Map([["7", ["R7"]]]),
        }),
    },
  );
}

it("keeps reporting buses and leaves the timetable's own times out", async () => {
  const { arrivals, partial } = await readPage(
    row({}) + row({ bus: " As Scheduled", status: "not reporting, position unknown." }),
    local("11:50:00"),
  );
  expect(partial).toBe(false);
  expect(arrivals).toMatchObject([
    {
      routeId: "R7",
      vehicleId: "310",
      predictedTime: local("12:02:00"),
      delaySeconds: 120,
      headsign: "Downtown & Mall",
    },
  ]);
  expect(arrivals).toHaveLength(1);
});

it("places a time without AM or PM beside its schedule, across midnight", async () => {
  const { arrivals } = await readPage(
    row({ scheduled: "11:58 PM", due: "12:04" }),
    local("23:50:00"),
  );
  expect(arrivals).toMatchObject([{ predictedTime: local("23:50:00") + 14 * 60_000 }]);
});

it("keeps a listed bus due through its minute, but not a leftover one", async () => {
  const read = async (clock: string) =>
    (await readPage(row({}), local(clock))).arrivals[0]!.predictedTime;
  expect(await read("12:02:40")).toBe(local("12:03:10"));
  expect(await read("12:09:00")).toBe(local("12:02:00"));
});

it("never reads an unknown page or row as quiet", async () => {
  const quiet = "<tr><td>No current prediction</td></tr>";
  const now = local("03:00:00");
  await expect(readPage(quiet, now)).resolves.toEqual({ arrivals: [], partial: false });
  await expect(readPage("", now)).rejects.toThrow("unavailable");
  await expect(readPage(quiet, now, "Q")).rejects.toThrow("unavailable");
  await expect(readPage(row({ status: "resting." }), now)).rejects.toThrow("unavailable");
  const mixed = readPage(row({}) + row({}).replace("TripId", "Trip"), local("11:50:00"));
  await expect(mixed).resolves.toMatchObject({
    partial: true,
    arrivals: [{ tripId: "arrival_pages:555" }],
  });
});
