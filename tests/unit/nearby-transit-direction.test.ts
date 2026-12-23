import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer, Option } from "effect";
import {
  NearbyTransit,
  NearbyTransitLive,
  NearbySnapshotSource,
  NearbyRealtimeState,
  SurfaceAgencyDefaults,
} from "~/services/surface/NearbyTransit";
import { SurfaceDataStore } from "~/infrastructure/storage/SurfaceDataStore";
import { collapsedDirectionLabel } from "~/components/nearby/RouteArrivalCard";
import type {
  ArrivalPrediction,
  RouteDetails,
  SurfaceRoute,
  SurfaceStop,
} from "~/domain/surface/types";
import type { AgencySnapshot } from "~/agencies/types";

/**
 * Inferred-direction collapse seam (NearbyTransit fuse, core-generic).
 *
 * When every prediction for a route is `directionInferred`, the compass words
 * are the adapter's claim, not the operator's: the fuse must merge into a
 * single bucket (no duplicated opposite rows) and surface the operator's own
 * headsign/destination. Honest collapsed labels (production
 * `collapsedDirectionLabel`, same rule as `currentHeadsign`, gated ONLY on
 * directionInferred): inferred destination -> `→ X` ONLY (drop the guessed
 * compass, show to-station — a rider must never see a factually incorrect
 * NORTHBOUND prefix); known destination -> `Eastbound → X`; headsign-only
 * -> `→ Y` (regardless of inferred, headsign is operator text); neither on
 * an inferred direction -> `""` (stop + times only, never a false compass
 * claim); neither on a real/legacy direction -> bare label, never " to "
 * with empty destination, never invented headsign. Any real direction_id
 * keeps the two-direction behavior exactly. No network, no silent skips —
 * every test invokes production code.
 */

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const makeStop = (id: string, lat: number, routes: readonly string[]): SurfaceStop => ({
  id,
  code: `${id}-code`,
  name: `Stop ${id}`,
  lat,
  lon: -79.3857,
  wheelchair: 1,
  routes,
});

const route7: SurfaceRoute = {
  id: "7",
  shortName: "7",
  longName: "King",
  routeType: "bus",
  color: "#006BB7",
  textColor: "#FFFFFF",
};

const makeDetails = (
  directionId: number,
  stops: readonly SurfaceStop[],
  headsign: string,
): RouteDetails => ({
  route: route7,
  shape: {
    id: `7_${directionId}_live`,
    routeId: "7",
    directionId,
    headsign,
    polyline: "",
    minLat: 43.6,
    maxLat: 43.8,
    minLon: -79.5,
    maxLon: -79.3,
    pointCount: stops.length,
  },
  stops,
});

const makePrediction = (
  stopId: string,
  directionId: number,
  predictedTime: number,
  extra?: Partial<ArrivalPrediction>,
): ArrivalPrediction => ({
  tripId: `trip_${stopId}_${directionId}_${predictedTime}`,
  routeId: "7",
  directionId,
  vehicleId: "v1",
  stopSequence: 12,
  stopId,
  predictedTime,
  delaySeconds: 0,
  scheduleRelationship: "SCHEDULED",
  isRealtime: true,
  ...extra,
});

const emptySnapshot: AgencySnapshot = {
  agencyId: "ttc",
  generatedAt: 0,
  freshness: "live",
  alerts: [],
};

/**
 * A route whose direction the wire never states, and one that states it. The
 * distinction is per route, not per agency: no manifest field decides whether a
 * compass word may be shown, because no compass word is ever derived from a
 * direction index in the first place.
 */
const SILENT_WIRE_AGENCY = "grt";

async function runNearby(
  stop: SurfaceStop,
  details: ReadonlyMap<string, Option.Option<RouteDetails>>,
  preds: readonly ArrivalPrediction[],
  agencyId: string = SILENT_WIRE_AGENCY,
  tripDirections: ReadonlyMap<string, number> = new Map(),
) {
  return runNearbyMulti(
    [{ stop, distanceMeters: 100, walkingMinutes: 2 }],
    details,
    new Map([[stop.id, preds]]),
    agencyId,
    tripDirections,
  );
}

async function runNearbyMulti(
  stopItems: readonly { stop: SurfaceStop; distanceMeters: number; walkingMinutes: number }[],
  details: ReadonlyMap<string, Option.Option<RouteDetails>>,
  predsByStop: ReadonlyMap<string, readonly ArrivalPrediction[]>,
  agencyId: string = SILENT_WIRE_AGENCY,
  tripDirections: ReadonlyMap<string, number> = new Map(),
) {
  const layers = Layer.mergeAll(
    Layer.succeed(
      SurfaceDataStore,
      SurfaceDataStore.of({
        getTripTerminals: () => Effect.succeed(new Map()),
        getDirectionsForTrips: () => Effect.succeed(tripDirections),
        getRouteDirectionIds: (routeId) =>
          Effect.succeed(
            [...details.keys()]
              .filter((key) => key.startsWith(`${routeId}:`))
              .map((key) => Number(key.slice(routeId.length + 1)))
              .filter((directionId) => Number.isInteger(directionId))
              .sort((a, b) => a - b),
          ),
        getRouteDetails: (routeId, directionId) =>
          Effect.succeed(details.get(`${routeId}:${directionId}`) ?? Option.none()),
        getRoute: (routeId) =>
          Effect.succeed(routeId === "7" ? Option.some(route7) : Option.none()),
        getAllRoutes: () => Effect.succeed([]),
        getStopsForRoutes: () => Effect.succeed([]),
        getStopsByIds: () => Effect.succeed([]),
        findNearbyStops: () => Effect.succeed([...stopItems]),
      }),
    ),
    Layer.succeed(
      NearbyRealtimeState,
      NearbyRealtimeState.of({
        getState: Effect.succeed({
          generatedAt: NOW,
          feedTimestamp: NOW,
          stopArrivals: new Map(),
          activeTripCount: 0,
          etags: {},
        }),
        isArrivalsStale: Effect.succeed(false),
        getRealtimeSnapshot: (agencyId: string) =>
          Effect.succeed({ agencyId, updatedAt: NOW, vehicles: [], arrivals: [] }),
        getStopArrivals: (input: { stopId: string }) =>
          Effect.succeed(predsByStop.get(input.stopId) ?? []),
        getRouteVehicles: () => Effect.succeed([]),
        getUnassignedVehicles: () => Effect.succeed([]),
        refreshOnce: Effect.void,
      }),
    ),
    Layer.succeed(
      NearbySnapshotSource,
      NearbySnapshotSource.of({ getSnapshot: Effect.succeed(emptySnapshot) }),
    ),
    Layer.succeed(SurfaceAgencyDefaults, {
      agencyId,
      focus: { lat: 43.6532, lon: -79.3832 },
      fallbackBounds: { minLat: 43.58, maxLat: 43.86, minLon: -79.64, maxLon: -79.11 },
    }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* NearbyTransit;
      return yield* svc.getNearbyTransit({
        agencyId,
        lat: 43.6709,
        lon: -79.3857,
        radius: 500,
      });
    }).pipe(Effect.provide(Layer.provide(NearbyTransitLive, layers))),
  );
}

describe("NearbyTransit inferred-direction collapse", () => {
  it("suppresses the bare compass word when inferred predictions carry no headsign or destination", async () => {
    const stop = makeStop("s1", 43.6709, ["7"]);
    const details = new Map([
      ["7:0", Option.some(makeDetails(0, [stop], ""))],
      ["7:1", Option.some(makeDetails(1, [stop], ""))],
    ]);
    const preds = [makePrediction("s1", 0, NOW + 60_000, { directionInferred: true })];

    const results = await runNearby(stop, details, preds);

    // No text is invented and no compass claim is rendered: one row with an
    // empty label but the arrivals intact (stop + times only).
    expect(results[0]?.directions?.map((direction) => direction.directionId)).toEqual([0]);
    // No headsign and no geometry, so there is nothing to read a direction from.
    expect(results[0]?.directions?.[0]?.label).toBe("");
    expect(results[0]?.directions?.[0]?.destination).toBe("");
    expect(results[0]?.directions?.[0]?.directionInferred).toBe(true);
    expect(results[0]?.directions?.[0]?.arrivals).toEqual([NOW + 60_000]);
    // Truly empty stays empty: the feed stated no headsign, no destination and
    // the fixture has no geometry, so nothing is coerced into a compass word.
    const bare = results[0]?.directions?.[0];
    if (!bare) throw new Error("expected the single direction to render");
    expect(bare.headsign).toBe("");
    expect(bare.label).toBe("");
    const bareLabel = collapsedDirectionLabel(bare);
    expect(bareLabel).toBe("");
    expect(bareLabel).not.toContain(" to ");
    // No terminal was stated either, so there is nothing for the arrow to name.
    expect(bareLabel).not.toContain("→");
    expect(bareLabel).not.toContain("Northbound");
  });

  it("keeps the operator's compass word when the static headsign states the direction", async () => {
    // The flag must mean "this compass word is ours", not "the realtime feed
    // was silent". TTC-style static headsigns name the direction themselves
    // ("North, 97 Yonge to Steeles Ave"); that word is the operator's
    // statement and keeps rendering even when no direction_id is on the wire.
    const stop = makeStop("s1", 43.6709, ["97"]);
    const details = new Map([
      ["97:0", Option.some(makeDetails(0, [stop], "North, 97 Yonge to Steeles Ave"))],
      ["97:1", Option.some(makeDetails(1, [stop], "South, 97 Yonge to Finch"))],
    ]);
    const preds = [makePrediction("s1", 0, NOW + 60_000, { directionInferred: true })];

    const results = await runNearby(stop, details, preds);

    const direction = results[0]?.directions?.[0];
    expect(direction?.directionInferred).toBeUndefined();
    expect(collapsedDirectionLabel(direction!)).toBe("Northbound → Steeles Ave");
  });

  it("never points an arrow at a sign that is only a direction", () => {
    const signed = { label: "", destination: "", headsign: "Rt 4 Outbound" };
    expect(collapsedDirectionLabel(signed)).toBe("Outbound");
  });
});
