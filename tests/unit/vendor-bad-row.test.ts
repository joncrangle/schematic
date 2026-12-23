import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";

const now = Date.parse("2027-01-11T12:00:00Z");
const topology = { agencyId: "sample", generatedAt: now, routes: [] };
const [lat, lng] = [52, -113];
const iso = new Date(now).toISOString();

const bustimeXml = (id: number, latitude: number | null) =>
  `<bus><id>${id}</id><rt>7</rt><lat>${latitude ?? ""}</lat><lon>${lng}</lon></bus>`;
const bustimeJson = (vid: number, latitude: number | null) => ({
  ...{ vid, rt: "7", lat: latitude, lon: lng, tmstmp: "20270111 12:00" },
});
const transloc = (VehicleID: number, Latitude: number | null) => ({
  ...{ VehicleID, RouteID: 7, Latitude, Longitude: lng, Heading: null, Seconds: 1 },
  IsOnRoute: true,
});
const passio = (busId: number, latitude: number | null) => ({
  ...{ busId, userId: 9, routeId: 7, tripId: 1, latitude: latitude && `${latitude}` },
  ...{ longitude: `${lng}`, calculatedCourse: null, created: "12:00 PM" },
  ...{ outdated: 0, outOfService: 0 },
});
const tripspark = (key: number, latitude: number | null) => ({
  key: `${key}`,
  location: { latitude, longitude: lng, lastGpsDate: iso },
});
const tsimobile = (_: number, latitude: number | null) => ({
  ...{ instance: "2027-01-11", departed: true, arrived: false, times: [], poll: iso },
  ...{ lat: latitude ?? 95, lng },
});

/** Every vendor's vehicle list, built from the same three rows. */
const vendors: [string, unknown, (rows: (number | null)[], url: string) => unknown][] = [
  [
    "bustime xml",
    { kind: "bustime", format: "xml" },
    (rows) => `<buses>${rows.map((row, i) => bustimeXml(i, row)).join("")}</buses>`,
  ],
  [
    "bustime json",
    { kind: "bustime", format: "json", timeZone: "UTC" },
    (rows) => ({ "bustime-response": { vehicle: rows.map((row, i) => bustimeJson(i + 1, row)) } }),
  ],
  [
    "transloc",
    { kind: "transloc", format: "json", routeIds: ["7"] },
    (rows, url) => (url.includes("GetMap") ? rows.map((row, i) => transloc(i, row)) : []),
  ],
  [
    "passio",
    {
      ...{ kind: "passio", format: "json", userId: "9", timeZone: "UTC" },
      ...{ routeMap: { "7": "7" }, stopRoutes: {} },
    },
    (rows) => ({ buses: { a: rows.map((row, i) => passio(i, row)) } }),
  ],
  [
    "tripspark",
    {
      ...{ kind: "tripspark", format: "json", dateTimezone: "UTC", vehicleTimeZone: "UTC" },
      sessionTokenArgument: 3,
    },
    (rows, url) => {
      if (url.includes("GetBaseData")) return { routes: [{ key: "k", shortName: "7" }] };
      if (!url.includes("GetVehicles"))
        return '<script>new Home.HomeViewModel("/", "maps", {}, "ZmljdGlvbmFs", document.body);</script>';
      const vehicles = rows.map((row, i) => tripspark(i, row));
      return [{ routeKey: "k", vehiclesByDirections: [{ vehicles }] }];
    },
  ],
  [
    "tripspark-flat",
    {
      ...{ kind: "tripspark", format: "json", dateTimezone: "UTC", vehicleTimeZone: "UTC" },
      sessionTokenArgument: 3,
    },
    (rows, url) => {
      if (url.includes("GetBaseData")) return { routes: [{ key: "k", shortName: "7" }] };
      if (!url.includes("GetVehicles"))
        return '<script>new Home.HomeViewModel("/", "maps", {}, "ZmljdGlvbmFs", document.body);</script>';
      const vehicles = rows.map((row, i) => tripspark(i, row));
      return vehicles.map((vehicle) => ({ ...vehicle, routeKey: "k" }));
    },
  ],
  [
    "tsimobile",
    {
      ...{ kind: "tsimobile", format: "json" },
      gtfsIndex: {
        stops: {},
        trains: Object.fromEntries(
          [1, 2, 3].map((n) => [n, { routeId: "7", directionId: 0, headsign: "North" }]),
        ),
      },
    },
    (rows) => Object.fromEntries(rows.map((row, i) => [i + 1, tsimobile(i, row)])),
  ],
];

it.each(vendors)(
  "%s keeps the other buses when one row is unreadable",
  async (name, feed, body) => {
    const read = (rows: (number | null)[], id: string) =>
      Effect.runPromise(
        createGenericGtfsRealtimeSource({
          agencyId: `${name}-${id}`,
          feeds: [
            { ...(feed as object), url: `https://${id}.${name.replace(" ", "-")}.test` },
          ] as RealtimeFeedConfig[],
          now: () => now,
          getSourceAgencyScope: () =>
            Effect.succeed({ routeIds: new Set(["7"]), stopIds: new Set<string>() }),
          fetch: (async (input) => {
            const reply = body(rows, String(input instanceof Request ? input.url : input));
            return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), {
              headers: {
                Date: new Date(now).toUTCString(),
                "Set-Cookie": ".MyRide.RequestVerificationToken=session; Path=/",
              },
            });
          }) as typeof fetch,
        }).fetchRealtime(topology, { vehiclesOnly: true }),
      );
    const result = await read([lat, null, lat], "one-bad");
    expect(result.vehicles).toHaveLength(2);
    expect(result.partial).toBe(true);
    await expect(read([null], "all-bad")).rejects.toThrow();
  },
);
