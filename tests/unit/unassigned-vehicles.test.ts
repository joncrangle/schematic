import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect, it, vi } from "vitest";

import { routeIdMatcher, routeIdsMatch } from "~/domain/surface/routeIds";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { trackedTripIds } from "~/infrastructure/realtime/trackedTrips";
import { createMemorySurfaceDataStore } from "~/infrastructure/storage/memorySurfaceDataStore";
import { NearbyTransit } from "~/services/surface/NearbyTransit";
import { makeLiveSurfaceTransitLayer } from "~/services/surface/SurfaceTransit";
import {
  concatBuffers,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
} from "../helpers/gtfs-rt-binary";
import { makeTestProvider } from "../helpers/agency-fixtures";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { makeTestManifest, makeTestSchematic } = await import("../helpers/agency-fixtures");
  return {
    agencyCatalog: [{ manifest: makeTestManifest(), schematic: makeTestSchematic() }],
  };
});

const NOW_SECONDS = Math.floor(Date.now() / 1000);
const STOP = { lat: 43.65, lon: -79.38 };

function vehicle(id: string, trip: { tripId?: string; routeId?: string } = {}): Uint8Array {
  const descriptor = concatBuffers(
    ...(trip.tripId ? [encodeString(1, trip.tripId)] : []),
    ...(trip.routeId ? [encodeString(5, trip.routeId)] : []),
  );
  // Just short of the stop, so a line-attached vehicle would derive an arrival there.
  const position = concatBuffers(encodeFloat(1, STOP.lat - 0.004), encodeFloat(2, STOP.lon));
  return encodeMessage(
    2,
    concatBuffers(
      encodeString(1, id),
      encodeMessage(
        4,
        concatBuffers(
          ...(descriptor.length ? [encodeMessage(1, descriptor)] : []),
          encodeMessage(2, position),
          encodeMessage(8, encodeString(1, id)),
        ),
      ),
    ),
  );
}

const route = (id: string) => ({
  id,
  shortName: id,
  longName: `Route ${id}`,
  routeType: "bus" as const,
  color: "#000000",
  textColor: "#FFFFFF",
});

function layer(vehicles: readonly Uint8Array[]) {
  const source = createGenericGtfsRealtimeSource({
    agencyId: "sample",
    feeds: [
      { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
      { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
    ],
    fetch: async (input) =>
      new Response(
        concatBuffers(
          encodeFeedHeader(NOW_SECONDS),
          ...(String(input).endsWith("/vehicles") ? vehicles : []),
        ).slice().buffer,
      ),
  });
  return makeLiveSurfaceTransitLayer("sample", {
    storeLayer: createMemorySurfaceDataStore({
      routes: [route("10"), route("20")],
      stops: [
        {
          id: "start",
          name: "Start",
          ...STOP,
          lat: STOP.lat - 0.01,
          wheelchair: 0,
          routes: ["10"],
        },
        { id: "stop", name: "Stop", ...STOP, wheelchair: 0, routes: ["10"] },
        { id: "end", name: "End", ...STOP, lat: STOP.lat + 0.01, wheelchair: 0, routes: ["10"] },
      ],
      shapes: [
        {
          id: "10_0",
          routeId: "10",
          directionId: 0,
          headsign: "North",
          polyline: "",
          minLat: 43,
          maxLat: 44,
          minLon: -80,
          maxLon: -79,
          pointCount: 0,
        },
      ],
      routeStops: [
        { routeId: "10", directionId: 0, stopId: "start", stopSequence: 1 },
        { routeId: "10", directionId: 0, stopId: "stop", stopSequence: 2 },
        { routeId: "10", directionId: 0, stopId: "end", stopSequence: 3 },
      ],
    }),
    realtimeByAgencyId: new Map([["sample", source]]),
    snapshot: Effect.succeed({
      agencyId: "sample",
      generatedAt: Date.now(),
      freshness: "live",
      alerts: [],
    }),
  });
}

const track = (routeId: string) =>
  Effect.gen(function* () {
    const service = yield* NearbyTransit;
    return Option.getOrThrow(
      yield* service.getRouteTracking({ agencyId: "sample", routeId, directionId: 0 }),
    );
  });

const ids = (vehicles: readonly { vehicleId: string }[] = []) =>
  vehicles.map((v) => v.vehicleId).sort();

it.each([
  ["no trip at all", {}],
  ["a trip that joins no static route", { tripId: "unseeded" }],
  ["a route the network does not know", { routeId: "99" }],
])("serves a vehicle with %s as unassigned, on no line", async (_case, trip) => {
  const program = Effect.all({ ten: track("10"), twenty: track("20") }).pipe(
    Effect.provide(
      layer([
        vehicle("lost", trip),
        vehicle("on-10", { routeId: "10" }),
        vehicle("on-20", { routeId: "20" }),
      ]),
    ),
  );
  const { ten, twenty } = await Effect.runPromise(program);

  expect(ids(ten.vehicles)).toEqual(["on-10"]);
  expect(ids(twenty.vehicles)).toEqual(["on-20"]);
  for (const tracking of [ten, twenty]) {
    expect(tracking.unassignedVehicles).toEqual([
      expect.objectContaining({ vehicleId: "lost", routeId: "", longitude: expect.any(Number) }),
    ]);
  }
});

it("derives no departure from a vehicle with no route", async () => {
  const nearby = (vehicles: readonly Uint8Array[]) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* NearbyTransit;
        return yield* service.getNearbyTransit({ agencyId: "sample", ...STOP, radius: 500 });
      }).pipe(Effect.provide(layer(vehicles))),
    );
  const arrivals = async (vehicles: readonly Uint8Array[]) =>
    (await nearby(vehicles)).flatMap((card) => card.arrivals);

  // The same fix on the route does derive one, so the empty result is meaningful.
  expect(await arrivals([vehicle("bus", { routeId: "10" })])).not.toEqual([]);
  expect(await arrivals([vehicle("bus")])).toEqual([]);
});

it.each([
  { scope: { includedRouteIds: ["10"] }, expected: ["lost"] },
  { scope: { sourceAgencyIds: ["1"] }, expected: [] },
])("serves a route-less vehicle only when the feed is this operator's: $scope", async (entry) => {
  const provider = makeTestProvider({ staticTopology: { source: "seed", ...entry.scope } });
  const source = provider.createRealtimeSource!({
    fetch: async () =>
      new Response(concatBuffers(encodeFeedHeader(NOW_SECONDS), vehicle("lost")).slice().buffer),
    now: () => Date.now(),
    getRoutesForTrips: () => Effect.succeed(new Map()),
  });
  const snapshot = await Effect.runPromise(
    source.fetchRealtime(
      { agencyId: "sample", generatedAt: 0, routes: [] },
      { vehiclesOnly: true },
    ),
  );
  expect(ids(snapshot.vehicles)).toEqual(entry.expected);
});

it("lets no route-less vehicle vouch for a trip's departures", () => {
  const { vehiclePositions } = decodeGtfsRealtimeSync(vehicle("lost", { tripId: "unseeded" }));
  expect(trackedTripIds(vehiclePositions, Date.now(), 60_000)).toEqual(new Set());
});

it("keeps a bus on its line when a route-less fix repeats its trip", () => {
  const { vehiclePositions } = decodeGtfsRealtimeSync(
    concatBuffers(
      vehicle("a-lost", { tripId: "t" }),
      vehicle("z-routed", { tripId: "t", routeId: "10" }),
    ),
    { duplicateVehicleFixes: "collapse-by-trip" },
  );
  expect(ids(vehiclePositions)).toEqual(["z-routed"]);
});

it("matches a route list exactly as the pairwise route match does", () => {
  const routes = ["10", "date-LW", "7A", " "];
  const matches = routeIdMatcher(routes);
  for (const id of ["10", "20", "lw", "x-10", "other-date-LW", "7a", "A", "date", ""])
    expect([id, matches(id)]).toEqual([id, routes.some((route) => routeIdsMatch(id, route))]);
});
