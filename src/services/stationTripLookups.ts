import * as Effect from "effect/Effect";
import {
  blockTripKey,
  type BlockRunPair,
  type BlockRunLookup,
  type BlockTrip,
  type BlockTripLookup,
  type RouteTerminal,
  type RouteTerminalLookup,
  type TripFactsWarmer,
  type StopNameLookup,
  type TripDirectionLookup,
  type TripRoute,
  type TripRouteLookup,
  type TripTerminal,
  type TripTerminalLookup,
} from "~/domain/surface/boarding";
import type { AlertIdentityLookups } from "~/infrastructure/alerts/staticAlertIdentities";
import { logger } from "~/infrastructure/logging/logger";
import type {
  RouteTripFacts,
  SurfaceDataStoreService,
} from "~/infrastructure/storage/SurfaceDataStore";

type StationTripStore = Pick<
  SurfaceDataStoreService,
  | "getRoutesForTrips"
  | "getDirectionsForTrips"
  | "getTripTerminals"
  | "getRouteTerminals"
  | "getTripFactsForRoutes"
  | "getTripsByBlockStart"
  | "getBlockRuns"
>;

const MEMO_TTL_MS = 60 * 60 * 1000;
// A trip D1 does not know yet may appear on the next refresh, so misses expire quickly.
const MISS_TTL_MS = 120 * 1000;
const MEMO_MAX_ENTRIES = 20_000;
// The batch costs two queries, so fewer routes than this are cheaper one by one.
const MIN_BATCHED_ROUTES = 3;
const INDEX_WARN_INTERVAL_MS = 10 * 60 * 1000;

// Per-isolate memo of D1 trip answers, `null` meaning D1 knows no such trip; Map order gives LRU eviction.
class TripMemo<V> {
  private readonly entries = new Map<
    string,
    { readonly expiresAt: number; readonly value: V | null }
  >();

  get(key: string): { readonly value: V | null } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expiresAt <= Date.now()) return undefined;
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, value: V | null): void {
    this.entries.delete(key);
    this.entries.set(key, {
      expiresAt: Date.now() + (value === null ? MISS_TTL_MS : MEMO_TTL_MS),
      value,
    });
    if (this.entries.size > MEMO_MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }
}

const routeMemo = new TripMemo<TripRoute>();
const directionMemo = new TripMemo<number>();
const terminalMemo = new TripMemo<TripTerminal>();
const routeTerminalMemo = new TripMemo<RouteTerminal>();
const blockMemo = new TripMemo<BlockTrip>();
const blockRunMemo = new TripMemo<BlockRunPair>();

// Repeat polls query D1 only for trip ids it has not answered within the TTL.
function memoizedLookup<V>(
  memo: TripMemo<V>,
  keyPrefix: string,
  tripIds: readonly string[],
  fromDatabase: (ids: readonly string[]) => Effect.Effect<ReadonlyMap<string, V>, unknown>,
): Effect.Effect<ReadonlyMap<string, V>, unknown> {
  const resolved = new Map<string, V>();
  const uncached: string[] = [];
  for (const id of tripIds) {
    const cached = memo.get(`${keyPrefix}\u0000${id}`);
    if (!cached) uncached.push(id);
    else if (cached.value !== null) resolved.set(id, cached.value);
  }
  if (uncached.length === 0) return Effect.succeed(resolved);
  return fromDatabase(uncached).pipe(
    Effect.map((found) => {
      for (const id of uncached) {
        const value = found.get(id);
        memo.set(`${keyPrefix}\u0000${id}`, value ?? null);
        if (value !== undefined) resolved.set(id, value);
      }
      return resolved;
    }),
  );
}

const stopNameMemo = new TripMemo<string>();

/** Stop names change only with a reseed, so repeat polls answer them without D1. */
export function memoizedStopNames(
  agencyId: string,
  getStore: Effect.Effect<Pick<SurfaceDataStoreService, "getStopsByIds">, unknown, never>,
): StopNameLookup {
  return (stopIds) =>
    memoizedLookup(stopNameMemo, agencyId, stopIds, (uncached) =>
      getStore.pipe(
        Effect.flatMap((store) => store.getStopsByIds(uncached)),
        Effect.map((stops) => new Map(stops.map((stop) => [stop.id, stop.name]))),
      ),
    );
}

const lastIndexWarning = new Map<string, number>();
function warnIndexUnavailable(agencyId: string, cause: unknown): void {
  const now = Date.now();
  if (now - (lastIndexWarning.get(agencyId) ?? -Infinity) < INDEX_WARN_INTERVAL_MS) return;
  lastIndexWarning.set(agencyId, now);
  logger.warn("Static trip index unavailable; resolving trips in D1", {
    agencyId,
    cause: cause instanceof Error ? cause.message : String(cause),
  });
}

// Trips missing from the seed-time index (D1 refreshes each agency about weekly; the index only on a
// redeploy) resolve in D1 until a redeploy restores savings. Terminals are not indexed: always D1, memoized.
export function selectStationTripLookups(
  agencyId: string,
  identities: Pick<AlertIdentityLookups, "hasTripIdentities" | "getRoutesForTrips">,
  getStore: Effect.Effect<StationTripStore, unknown, never>,
): {
  readonly getRoutesForTrips: TripRouteLookup;
  readonly getTripsByBlockStart: BlockTripLookup;
  readonly getBlockRuns: BlockRunLookup;
  readonly getDirectionsForTrips: TripDirectionLookup;
  readonly getTripTerminals: TripTerminalLookup;
  readonly getRouteTerminals: RouteTerminalLookup;
  readonly getTripFactsForRoutes: (
    tripIdsByRoute: ReadonlyMap<string, readonly string[]>,
  ) => Effect.Effect<ReadonlyMap<string, RouteTripFacts>, unknown>;
  readonly warmTripFacts: TripFactsWarmer;
} {
  const databaseRoutes = (ids: readonly string[]) =>
    memoizedLookup(routeMemo, agencyId, ids, (uncached) =>
      getStore.pipe(
        Effect.flatMap((db) =>
          db.getRoutesForTrips
            ? db.getRoutesForTrips(uncached)
            : Effect.succeed(new Map<string, TripRoute>()),
        ),
      ),
    );

  // A failed index load degrades to D1 for every trip.
  const indexedRoutes = (tripIds: readonly string[]) =>
    identities.getRoutesForTrips(tripIds).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          warnIndexUnavailable(agencyId, cause);
          return new Map<string, TripRoute>() as ReadonlyMap<string, TripRoute>;
        }),
      ),
    );

  // Index hits answer directly; only the index's misses go to D1.
  const resolveTrips = <V>(
    tripIds: readonly string[],
    project: (trip: TripRoute) => V | undefined,
    fromDatabase: (ids: readonly string[]) => Effect.Effect<ReadonlyMap<string, V>, unknown>,
  ): Effect.Effect<ReadonlyMap<string, V>, unknown> => {
    if (!identities.hasTripIdentities) return fromDatabase(tripIds);
    return indexedRoutes(tripIds).pipe(
      Effect.flatMap((trips) => {
        const resolved = new Map<string, V>();
        for (const [id, trip] of trips) {
          const value = project(trip);
          if (value !== undefined) resolved.set(id, value);
        }
        const misses = tripIds.filter((id) => !trips.has(id));
        if (misses.length === 0) return Effect.succeed<ReadonlyMap<string, V>>(resolved);
        return fromDatabase(misses).pipe(
          Effect.map((found): ReadonlyMap<string, V> => new Map([...resolved, ...found])),
        );
      }),
    );
  };

  const databaseTripFacts = (
    db: StationTripStore,
    tripIdsByRoute: ReadonlyMap<string, readonly string[]>,
  ): Effect.Effect<ReadonlyMap<string, RouteTripFacts>, unknown> =>
    db.getTripFactsForRoutes
      ? db.getTripFactsForRoutes(tripIdsByRoute)
      : Effect.forEach(tripIdsByRoute, ([routeId, tripIds]) =>
          Effect.all({
            terminals: db.getTripTerminals(routeId, tripIds),
            directions: db.getDirectionsForTrips(routeId, tripIds),
          }).pipe(Effect.map((facts) => [routeId, facts] as const)),
        ).pipe(Effect.map((entries) => new Map(entries)));

  // Trip ids can be reused between feed versions, so these answers stay with D1.
  const getTripFactsForRoutes = (tripIdsByRoute: ReadonlyMap<string, readonly string[]>) =>
    Effect.gen(function* () {
      const facts = new Map<
        string,
        { terminals: Map<string, TripTerminal>; directions: Map<string, number> }
      >();
      const uncachedByRoute = new Map<string, readonly string[]>();
      for (const [routeId, tripIds] of tripIdsByRoute) {
        const routeFacts = {
          terminals: new Map<string, TripTerminal>(),
          directions: new Map<string, number>(),
        };
        facts.set(routeId, routeFacts);
        const keyPrefix = `${agencyId}\u0000${routeId}\u0000`;
        const uncached = new Set<string>();
        for (const tripId of tripIds) {
          const direction = directionMemo.get(keyPrefix + tripId);
          if (!direction) uncached.add(tripId);
          else if (direction.value !== null) routeFacts.directions.set(tripId, direction.value);
          const terminal = terminalMemo.get(keyPrefix + tripId);
          if (!terminal) uncached.add(tripId);
          else if (terminal.value !== null) routeFacts.terminals.set(tripId, terminal.value);
        }
        if (uncached.size > 0) uncachedByRoute.set(routeId, [...uncached]);
      }
      if (uncachedByRoute.size === 0) return facts;

      const db = yield* getStore;
      const found = yield* databaseTripFacts(db, uncachedByRoute);
      for (const [routeId, tripIds] of uncachedByRoute) {
        const routeFacts = facts.get(routeId)!;
        const foundFacts = found.get(routeId);
        const keyPrefix = `${agencyId}\u0000${routeId}\u0000`;
        for (const tripId of tripIds) {
          const terminal = foundFacts?.terminals.get(tripId);
          terminalMemo.set(keyPrefix + tripId, terminal ?? null);
          if (terminal !== undefined) routeFacts.terminals.set(tripId, terminal);
          const direction = foundFacts?.directions.get(tripId);
          directionMemo.set(keyPrefix + tripId, direction ?? null);
          if (direction !== undefined) routeFacts.directions.set(tripId, direction);
        }
      }
      return facts;
    });

  const warmTripFacts: TripFactsWarmer = (tripIdsByRoute) =>
    Effect.suspend(() => {
      const unread = new Map<string, readonly string[]>();
      for (const [routeId, tripIds] of tripIdsByRoute) {
        const missing = tripIds.filter(
          (tripId) => !terminalMemo.get(`${agencyId}\u0000${routeId}\u0000${tripId}`),
        );
        if (missing.length > 0) unread.set(routeId, missing);
      }
      if (unread.size < MIN_BATCHED_ROUTES) return Effect.void;
      return Effect.asVoid(getTripFactsForRoutes(unread));
    });

  const getTripsByBlockStart: BlockTripLookup = (requests) => {
    const byKey = new Map(requests.map((request) => [blockTripKey(request), request]));
    return memoizedLookup(blockMemo, agencyId, [...byKey.keys()], (uncached) =>
      getStore.pipe(
        Effect.flatMap((db) =>
          db.getTripsByBlockStart
            ? db.getTripsByBlockStart(uncached.map((key) => byKey.get(key)!))
            : Effect.succeed(new Map<string, BlockTrip>()),
        ),
      ),
    );
  };

  const getBlockRuns: BlockRunLookup = (routeByTrip) =>
    memoizedLookup(blockRunMemo, agencyId, [...routeByTrip.keys()], (uncached) =>
      getStore.pipe(
        Effect.flatMap(
          (db) =>
            db.getBlockRuns?.(new Map(uncached.map((id) => [id, routeByTrip.get(id)!]))) ??
            Effect.succeed(new Map<string, BlockRunPair>()),
        ),
      ),
    );

  return {
    getTripsByBlockStart,
    getBlockRuns,
    getTripFactsForRoutes,
    warmTripFacts,
    getRouteTerminals: (routeIds) =>
      memoizedLookup(routeTerminalMemo, agencyId, routeIds, (uncached) =>
        getStore.pipe(
          Effect.flatMap(
            (db) =>
              db.getRouteTerminals?.(uncached) ?? Effect.succeed(new Map<string, RouteTerminal>()),
          ),
        ),
      ),
    getRoutesForTrips: (tripIds, options) => {
      if (!options?.indexedOnly) return resolveTrips(tripIds, (trip) => trip, databaseRoutes);
      // D1 counts every trip in an agency's rows as read, whichever ids are asked for.
      return identities.hasTripIdentities
        ? indexedRoutes(tripIds)
        : Effect.succeed(new Map<string, TripRoute>());
    },
    getDirectionsForTrips: (routeId, tripIds) => {
      // Trip ids can move between feed versions, so loaded D1 terminals outrank the index.
      const fromTerminals = new Map<string, number>();
      const unresolved: string[] = [];
      for (const tripId of tripIds) {
        const directionId = terminalMemo.get(`${agencyId}\u0000${routeId}\u0000${tripId}`)?.value
          ?.directionId;
        if (directionId === undefined) unresolved.push(tripId);
        else fromTerminals.set(tripId, directionId);
      }
      if (unresolved.length === 0) return Effect.succeed(fromTerminals);
      return resolveTrips(
        unresolved,
        (trip) => (trip.routeId === routeId ? trip.directionId : undefined),
        (ids) =>
          memoizedLookup(directionMemo, `${agencyId}\u0000${routeId}`, ids, (uncached) =>
            getStore.pipe(Effect.flatMap((db) => db.getDirectionsForTrips(routeId, uncached))),
          ),
      ).pipe(Effect.map((directions) => new Map([...directions, ...fromTerminals])));
    },
    getTripTerminals: (routeId, tripIds) =>
      memoizedLookup(terminalMemo, `${agencyId}\u0000${routeId}`, tripIds, (uncached) =>
        getStore.pipe(Effect.flatMap((db) => db.getTripTerminals(routeId, uncached))),
      ),
  };
}
