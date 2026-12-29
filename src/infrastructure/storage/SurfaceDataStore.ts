import type {
  BlockRunLookup,
  BlockTripLookup,
  RouteTerminalLookup,
  TripRouteLookup,
  TripTerminal,
} from "~/domain/surface/boarding";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type {
  SurfaceStop,
  SurfaceRoute,
  RouteDetails,
  NearbyStopResult,
} from "~/domain/surface/types";

/**
 * Storage seam for surface topology data. This module is the contract
 * only: the in-memory adapter lives in `memorySurfaceDataStore.ts`, the SQL
 * adapter in `d1SurfaceDataStore.ts`.
 *
 * Read-only contract: every read serves existing topology and never
 * fetches, revalidates, or persists. Topology mutation is explicit-only via
 * the crawl/topology-source seam (`surfaceStore/crawl`,
 * `surfaceStore/topology`) sequenced by SurfaceTopologyRefresh, never via
 * request-path reads.
 *
 * Failure semantics: database failures are errors, not empty results.
 * Read methods propagate failures through the Effect error channel so callers
 * (and ultimately the RPC layer) can distinguish "DB down" from a legitimate
 * empty result. Absent rows still resolve to Option.none / empty arrays.
 */
export interface RouteTripFacts {
  readonly terminals: ReadonlyMap<string, TripTerminal>;
  readonly directions: ReadonlyMap<string, number>;
}

export interface SurfaceDataStoreService {
  /** Resolve static route and direction membership for realtime trip identities. */
  readonly getRoutesForTrips?: TripRouteLookup;
  /** Resolve trips that a realtime feed names only by block and first departure. */
  readonly getTripsByBlockStart?: BlockTripLookup;
  /** The other trips of the blocks these trips belong to. */
  readonly getBlockRuns?: BlockRunLookup;
  /** Warms per-route reads with set-based queries so requests stay within their budget. */
  readonly preloadRoutes?: (routeIds: readonly string[]) => Effect.Effect<void, unknown>;
  /** Set-based equivalent of `getTripTerminals` and `getDirectionsForTrips`. */
  readonly getTripFactsForRoutes?: (
    tripIdsByRoute: ReadonlyMap<string, readonly string[]>,
  ) => Effect.Effect<ReadonlyMap<string, RouteTripFacts>, unknown>;
  readonly findNearbyStops: (
    lat: number,
    lon: number,
    radiusMeters?: number,
  ) => Effect.Effect<readonly NearbyStopResult[], unknown>;

  /**
   * Every direction id the route declares, ascending. A route may declare more
   * than two (a feed publishing no `direction_id` files everything under 0), so
   * callers enumerate rather than
   * assuming the 0/1 pair.
   */
  readonly getRouteDirectionIds: (routeId: string) => Effect.Effect<readonly number[], unknown>;

  /**
   * Map each trip id to the direction group the seeder filed it under, so a
   * realtime departure can be attributed to a group on feeds that publish no
   * direction_id. Trips absent from the map are not in the table.
   */
  readonly getTripTerminals: (
    routeId: string,
    tripIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, TripTerminal>, unknown>;

  readonly getRouteTerminals?: RouteTerminalLookup;

  readonly getDirectionsForTrips: (
    routeId: string,
    tripIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, number>, unknown>;

  readonly getRouteDetails: (
    routeId: string,
    directionId: number,
  ) => Effect.Effect<Option.Option<RouteDetails>, unknown>;

  readonly getRoute: (routeId: string) => Effect.Effect<Option.Option<SurfaceRoute>, unknown>;

  readonly getAllRoutes: () => Effect.Effect<readonly SurfaceRoute[], unknown>;

  /**
   * Whether this agency has any seeded topology. Absent when a store cannot
   * tell, which callers treat as seeded. Distinguishes an empty read of a
   * seeded agency, which is legitimate, from one of an agency never seeded.
   */
  readonly hasTopology?: Effect.Effect<boolean, unknown>;

  /** The last complete live read of a board set, from any data centre. */
  readonly readStationCalls?: (
    boardKey: string,
  ) => Effect.Effect<
    import("~/domain/surface/sharedStationReads").StationRead | undefined,
    unknown
  >;
  readonly writeStationCalls?: (
    boardKey: string,
    read: import("~/domain/surface/sharedStationReads").StationRead,
  ) => Effect.Effect<void, unknown>;

  readonly getStopsForRoutes: (
    routeIds: readonly string[],
  ) => Effect.Effect<readonly SurfaceStop[], unknown>;

  readonly getStopsByIds: (
    stopIds: readonly string[],
  ) => Effect.Effect<readonly SurfaceStop[], unknown>;
}

export class SurfaceDataStore extends Context.Service<SurfaceDataStore, SurfaceDataStoreService>()(
  "SurfaceDataStore",
) {}
