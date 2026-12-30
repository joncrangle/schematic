import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import gtfsIndexRaw from "../fixtures/realtime/tsimobile/gtfs-index.json";
import { TsimobileGtfsIndexSchema } from "~/agencies/types";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { makeTestManifest, makeStationSchematic } from "../helpers/agency-fixtures";

const wire = readFileSync(
  new URL("../fixtures/realtime/tsimobile/daytime.json", import.meta.url),
  "utf8",
);
const now = Date.parse("2026-10-07T00:35:00Z");
const gtfsIndex = Schema.decodeUnknownSync(TsimobileGtfsIndexSchema)(gtfsIndexRaw);
const feed = {
  kind: "tsimobile" as const,
  url: "https://example.test/trains",
  format: "json" as const,
  pollIntervalSeconds: 300,
  gtfsIndex,
};
// Authored identities for shared filtering, provider and station-card behavior.
// Recorded operator IDs stay confined to the wire-format regression cases.
const fixtureIndex = {
  stops: { CENT: "fixture-central", NORT: "fixture-north" },
  trains: {
    "901": { routeId: "fixture-route", directionId: 0 as const, headsign: "North Town" },
    "902": { routeId: "other-route", directionId: 1 as const, headsign: "South Town" },
  },
};
const fixtureDeparture = now + 120_000;
const fixtureWire = JSON.stringify(
  Object.fromEntries(
    ["901", "902"].map((number) => [
      number,
      {
        instance: "2026-10-07",
        departed: true,
        arrived: false,
        from: "Central",
        to: "North Town",
        lat: 44,
        lng: -76,
        speed: 40,
        poll: new Date(now - 30_000).toISOString(),
        times: ["CENT", "NORT"].map((code, index) => {
          const time = new Date(fixtureDeparture + index * 60_000).toISOString();
          return {
            station: code === "CENT" ? "Central" : "North Town",
            code,
            tz: "UTC",
            scheduled: time,
            estimated: time,
            eta: "2 min",
            departure: { scheduled: time, estimated: time },
          };
        }),
      },
    ]),
  ),
);
const fixtureFeed = { ...feed, gtfsIndex: fixtureIndex };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("filters frozen train fixes without discarding live multi-day instances", async () => {
  const document = JSON.parse(wire);
  document["1 (10-04)"].poll = "2026-10-06T00:00:00Z";
  const source = createGenericGtfsRealtimeSource({
    agencyId: "ghosts",
    feeds: [feed],
    fetch: vi.fn(async () => new Response(JSON.stringify(document))),
    now: () => now,
  });
  const result = await Effect.runPromise(
    source.fetchRealtime({ agencyId: "ghosts", generatedAt: now, routes: [] }),
  );
  expect(result.vehicles.some((v) => v.tripId === "1:2026-10-04")).toBe(false);
  expect(result.arrivals.some((a) => a.tripId === "1:2026-10-04")).toBe(false);
  expect(result.vehicles.some((v) => v.tripId === "2:2026-10-05")).toBe(true);
});

it("does not turn missing departure estimates or terminal arrivals into boarding rows", async () => {
  const document = JSON.parse(wire);
  const train = document["668"];
  const stop = train.times.find((stop: { code: string }) => stop.code === "KGON");
  stop.departure.estimated = null;
  const source = createGenericGtfsRealtimeSource({
    agencyId: "missing-estimate",
    feeds: [feed],
    fetch: vi.fn(async () => new Response(JSON.stringify({ "668": train }))),
    now: () => now,
  });
  const result = await Effect.runPromise(
    source.fetchRealtime({ agencyId: "missing-estimate", generatedAt: now, routes: [] }),
  );
  expect(result.vehicles.length).toBe(1);
  expect(result.arrivals.some((arrival) => arrival.stopId === gtfsIndex.stops.KGON)).toBe(false);
  expect(result.arrivals.some((arrival) => arrival.stopId === gtfsIndex.stops.MTRL)).toBe(false);
  expect(result.arrivals.length).toBeGreaterThan(0);
});

it("keeps every other train and stop when the document names an unknown one", async () => {
  const document = JSON.parse(wire);
  const known = document["668"];
  const read = (body: unknown, agencyId: string) =>
    Effect.runPromise(
      createGenericGtfsRealtimeSource({
        agencyId,
        feeds: [feed],
        fetch: vi.fn(async () => new Response(JSON.stringify(body))),
        now: () => now,
      }).fetchRealtime({ agencyId, generatedAt: now, routes: [] }),
    );
  const before = await read({ "668": known }, "known-only");
  const detour = {
    ...known,
    times: known.times.map((stop: { code: string }) =>
      stop.code === "KGON" ? { ...stop, code: "TEMP" } : stop,
    ),
  };
  const after = await read({ "668": detour, "99999": known }, "with-unknowns");
  expect(after.vehicles).toEqual(before.vehicles);
  expect(after.arrivals.length).toBeGreaterThan(0);
  expect(after.arrivals).toEqual(
    before.arrivals.filter((arrival) => arrival.stopId !== gtfsIndex.stops.KGON),
  );
});

it("accepts completed-only documents as quiet and rejects an unobserved empty document", async () => {
  const document = JSON.parse(wire);
  for (const train of Object.values(document) as { arrived: boolean }[]) train.arrived = true;
  const source = createGenericGtfsRealtimeSource({
    agencyId: "quiet",
    feeds: [feed],
    fetch: vi.fn(async () => new Response(JSON.stringify(document))),
    now: () => now,
  });
  const topology = { agencyId: "quiet", generatedAt: now, routes: [] };
  const result = await Effect.runPromise(source.fetchRealtime(topology));
  expect(result.vehicles).toEqual([]);
  expect(result.arrivals).toEqual([]);
  const empty = createGenericGtfsRealtimeSource({
    agencyId: "empty",
    feeds: [feed],
    fetch: vi.fn(async () => new Response("{}")),
    now: () => now,
  });
  await expect(Effect.runPromise(empty.fetchRealtime(topology))).rejects.toThrow(
    "Network train feed unavailable",
  );
});

it("honors the network cadence across repeated requests and rejects a failed refresh", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const fetch = vi.fn(async () => new Response(fixtureWire));
  const source = createGenericGtfsRealtimeSource({
    agencyId: "cadence",
    feeds: [fixtureFeed],
    fetch,
    now: Date.now,
  });
  const topology = { agencyId: "cadence", generatedAt: now, routes: [] };
  await Effect.runPromise(source.fetchRealtime(topology));
  vi.setSystemTime(now + 60_000);
  await Effect.runPromise(source.fetchRealtime(topology));
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockImplementation(async () => new Response("unavailable", { status: 429 }));
  vi.setSystemTime(now + 300_000);
  await expect(Effect.runPromise(source.fetchRealtime(topology))).rejects.toThrow(
    "Network train feed unavailable",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.setSystemTime(now + 315_000);
  await expect(Effect.runPromise(source.fetchRealtime(topology))).rejects.toThrow(
    "Network train feed unavailable",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockImplementation(async () => new Response(fixtureWire));
  vi.setSystemTime(now + 600_000);
  await Effect.runPromise(source.fetchRealtime(topology));
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("makes no network request for stations absent from its index", async () => {
  const fetch = vi.fn(async () => new Response(fixtureWire));
  const provider = createAgencyProvider({
    manifest: makeTestManifest({
      id: "no-station",
      modes: ["rail"],
      stationService: { routeType: "rail" },
      alerts: undefined,
      realtime: { feeds: [fixtureFeed] },
    }),
    schematic: makeStationSchematic(["Central"]),
  });
  const source = provider.createStationsSource!({ fetch, now: () => now });
  expect(await Effect.runPromise(source.fetchByIds({ stationIds: ["other-town"] }))).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("lists trains that haven't left as scheduled, but never a cancelled one", async () => {
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const notice = (en: string) => [{ header: { en } }];
  const waiting = (scheduled: number, fields: object = {}, stop: object = {}) => ({
    instance: "2026-10-07",
    departed: false,
    arrived: false,
    times: [{ code: "CENT", eta: "\u2014", departure: { scheduled: at(scheduled) }, ...stop }],
    ...fields,
  });
  const document = {
    "1": waiting(30),
    "2": waiting(40, {}, { departure: { scheduled: at(40), estimated: at(65) } }),
    "3": waiting(50, { alerts: notice("Train 3 - Checked baggage cancelled") }),
    "4": waiting(60, { alerts: notice("Train 4 is cancelled today") }),
    "5": waiting(70, {}, { cancelled: true }),
    "6": waiting(200),
    "7": waiting(80, { alerts: notice("Trains 7 and 8 of October 7th cancelled") }),
    "8": waiting(80, { alerts: notice("Cancellation of train 8") }),
  };
  const provider = createAgencyProvider({
    manifest: makeTestManifest({
      id: "waiting-trains",
      modes: ["rail"],
      stationService: { routeType: "rail" },
      alerts: undefined,
      realtime: {
        feeds: [
          {
            ...fixtureFeed,
            gtfsIndex: {
              stops: { CENT: "platform-central" },
              trains: Object.fromEntries(
                Object.keys(document).map((number) => [number, fixtureIndex.trains["901"]]),
              ),
            },
          },
        ],
      },
    }),
    schematic: makeStationSchematic(["Central"]),
  });
  const source = provider.createStationsSource!({
    fetch: vi.fn(async () => new Response(JSON.stringify(document))),
    now: () => now,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["central"] }));
  expect(
    card!.arrivals.map(({ label, times, timetabledTimes }) => [label, times, timetabledTimes]),
  ).toEqual([
    ["Train 1 → North Town", [Date.parse(at(30))], [Date.parse(at(30))]],
    ["Train 3 → North Town", [Date.parse(at(50))], [Date.parse(at(50))]],
    ["Train 2 → North Town", [Date.parse(at(65))], undefined],
  ]);
});
