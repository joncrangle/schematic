import { describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import { makeD1SurfaceDataStoreService } from "~/infrastructure/storage/d1SurfaceDataStore";
import {
  createNodeSqliteBinding,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import { makeSurfaceTopologyWriter } from "~/infrastructure/storage/SurfaceStoreWriter";
import { loadDatabaseSync, makeTempDbPath } from "../helpers/sqlite-fixture";
import type {
  RouteDetails,
  SurfaceRoute,
  SurfaceStop,
  SurfaceRouteType,
} from "~/domain/surface/types";

// Canonical D1 homes: every D1-backed case moved out of
// tests/unit (surfaceStore.test.ts, surface-store-kernel-contract.test.ts) so
// the unit tier stays memory+fakes with no SQLite engine. Memory/D1 pairs are
// it.each matrices over the backend — one home per behavior.

const DatabaseSync = await loadDatabaseSync();
const sqliteAvailable = DatabaseSync !== null;

function makeRoute(
  id: string,
  shortName: string,
  routeType: SurfaceRouteType = "bus",
  longName?: string,
): SurfaceRoute {
  return {
    id,
    shortName,
    longName: longName ?? `Route ${shortName}`,
    routeType,
    color: "#DA251D",
    textColor: "#FFFFFF",
  };
}

function makeStop(
  id: string,
  lat: number,
  lon: number,
  routes: readonly string[],
  name?: string,
): SurfaceStop {
  return { id, code: id, name: name ?? `Stop ${id}`, lat, lon, wheelchair: 1, routes: [...routes] };
}

function makeDetails(
  route: SurfaceRoute,
  directionId: number,
  headsign: string,
  polyline: string,
  stops: readonly SurfaceStop[],
): RouteDetails {
  return {
    route,
    shape: {
      id: `${route.id}_${directionId}_test`,
      routeId: route.id,
      directionId,
      headsign,
      polyline,
      minLat: 43.6,
      maxLat: 43.8,
      minLon: -79.5,
      maxLon: -79.3,
      pointCount: stops.length,
    },
    stops: [...stops],
  };
}

async function reconcileDetails(
  db: D1DatabaseBinding,
  details: RouteDetails,
  allStops: readonly SurfaceStop[] = details.stops,
  agencyId = "ttc",
) {
  return Effect.runPromise(
    makeSurfaceTopologyWriter({ agencyId, db }).reconcileRoute({
      routeId: details.route.id,
      detailsByDirection: new Map([[details.shape.directionId, details]]),
      allStops,
    }),
  );
}

const ROUTE_X = makeRoute("rX", "X");
const ROUTE_2 = makeRoute("r2", "2");
const ROUTE_10 = makeRoute("r10", "10");

const STOP_A = makeStop("SA", 43.65, -79.38, ["r10", "r2"], "Stop A");
const STOP_B = makeStop("SB", 43.651, -79.381, ["r10"], "Stop B");
const STOP_C = makeStop("SC", 43.66, -79.39, ["r2"], "Stop C");

// Bus dir0 with a west compass headsign: C1 Direction must preserve the
// compass word (Westbound), not the canonical bus dir0 literal (Northbound).
const DETAILS_10_WEST = makeDetails(ROUTE_10, 0, "West — 10 Test to Terminal", "poly-10", [
  STOP_A,
  STOP_B,
]);
const DETAILS_2_NORTH = makeDetails(ROUTE_2, 0, "North — 2 Test to End", "poly-2", [STOP_C]);
const DETAILS_X_EAST = makeDetails(ROUTE_X, 0, "East — X Test to End", "poly-x", [STOP_A]);

describe.skipIf(!sqliteAvailable)("surfaceStore D1 backend — ordering matrices", () => {
  it("D1: getAllRoutes returns canonical CAST order (X, 2, 10)", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    for (const details of [DETAILS_10_WEST, DETAILS_X_EAST, DETAILS_2_NORTH]) {
      await reconcileDetails(db, details);
    }
    const routes = await Effect.runPromise(makeD1SurfaceDataStoreService(db).getAllRoutes());
    expect(routes.map((r) => r.shortName)).toEqual(["X", "2", "10"]);
  });

  it("reuses warm topology without new D1 reads across polling-shaped calls", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await reconcileDetails(db, DETAILS_10_WEST, [STOP_A, STOP_B]);

    let prepareCount = 0;
    let batchCount = 0;
    const countedDb: D1DatabaseBinding = {
      prepare(query) {
        prepareCount++;
        return db.prepare(query);
      },
      exec: (query) => db.exec(query),
      batch: async (statements) => {
        batchCount++;
        return db.batch(statements);
      },
    };
    const store = makeD1SurfaceDataStoreService(countedDb);

    const readRound = async () => ({
      nearby: await Effect.runPromise(store.findNearbyStops(STOP_A.lat, STOP_A.lon, 500)),
      route: await Effect.runPromise(store.getRoute("r10")),
      details: await Effect.runPromise(store.getRouteDetails("r10", 0)),
      stops: await Effect.runPromise(store.getStopsForRoutes(["r10"])),
    });

    const firstRound = await readRound();
    const afterWarmup = prepareCount;
    const secondRound = await readRound();

    expect(secondRound).toEqual(firstRound);
    expect(prepareCount).toBe(afterWarmup);
    // Polling-shaped reads never persist: zero write batches across both rounds.
    expect(batchCount).toBe(0);
  });
});

describe.skipIf(!sqliteAvailable)("surfaceStore D1 backend — read semantics", () => {
  it("D1 miss returns none (never fabricates topology, never fetches)", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const svc = makeD1SurfaceDataStoreService(db);
    expect(Option.isNone(await Effect.runPromise(svc.getRouteDetails("r10", 0)))).toBe(true);
    expect(Option.isNone(await Effect.runPromise(svc.getRoute("r10")))).toBe(true);
  });

  it("gives a route's end only when every published trip shares it", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const far = makeStop("SF", 43.75, -79.38, ["r10", "r2"]);
    await reconcileDetails(db, makeDetails(ROUTE_10, 0, "", "p", [STOP_A, far, STOP_B]));
    await reconcileDetails(db, makeDetails(ROUTE_2, 0, "", "p", [STOP_A, far]));
    const store = makeD1SurfaceDataStoreService(db);
    const [{ agency_id: agencyId }] = (
      await db.prepare("SELECT agency_id FROM routes").all<{ agency_id: string }>()
    ).results!;
    for (const [routeId, stopId] of [
      ["r10", "SB"],
      ["r2", "SF"],
      ["r2", "SA"],
    ])
      await db
        .prepare("INSERT INTO route_trip_terminals VALUES (?, ?, 0, ?, 3, 0, ?)")
        .bind(agencyId, routeId, stopId, JSON.stringify([`${routeId}-${stopId}`]))
        .run();

    const ends = await Effect.runPromise(store.getRouteTerminals!(["r10", "r2"]));
    expect([...ends]).toMatchObject([
      ["r10", { stopId: "SB", callsAtEnd: 1, isCircuit: true, patternEnds: ["SA", "SB"] }],
    ]);
  });

  it("says a trip calls once at its end only when its direction's pattern shows it", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const store = makeD1SurfaceDataStoreService(db);
    await reconcileDetails(db, makeDetails(ROUTE_10, 0, "", "p", [STOP_A, STOP_C, STOP_B]));
    await reconcileDetails(db, makeDetails(ROUTE_10, 1, "", "p", [STOP_B, STOP_C, STOP_B]));
    const { results: calls } = await db
      .prepare("SELECT agency_id, MAX(stop_sequence) AS last FROM route_stops")
      .all<{ agency_id: string; last: number }>();
    const { agency_id: agencyId, last } = calls![0]!;
    for (const [tripId, directionId, stopId, sequence] of [
      ["whole", 0, "SB", last],
      ["longer", 0, "SB", last + 1],
      ["short-turn", 0, "SC", last - 1],
      ["loop", 1, "SB", last],
    ])
      await db
        .prepare("INSERT INTO route_trip_terminals VALUES (?, 'r10', ?, ?, ?, 0, ?)")
        .bind(agencyId, directionId, stopId, sequence, JSON.stringify([tripId]))
        .run();

    const ends = await Effect.runPromise(
      store.getTripTerminals("r10", ["whole", "longer", "short-turn", "loop"]),
    );
    expect(ends.size).toBe(4);
    expect([...ends].flatMap(([id, end]) => (end.isOnlyCallThere ? [id] : []))).toEqual(["whole"]);
  });

  it("reports seeded topology per agency, becoming true as soon as rows land", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const hasTopology = (agencyId: string) =>
      Effect.runPromise(makeD1SurfaceDataStoreService(db, { agencyId }).hasTopology!);
    const waiting = makeD1SurfaceDataStoreService(db, { agencyId: "waiting" });

    expect(await Effect.runPromise(waiting.hasTopology!)).toBe(false);
    await reconcileDetails(db, DETAILS_2_NORTH, [STOP_C], "seeded");

    expect(await hasTopology("seeded")).toBe(true);
    expect(await Effect.runPromise(waiting.hasTopology!)).toBe(false);
    await reconcileDetails(db, DETAILS_2_NORTH, [STOP_C], "waiting");
    expect(await Effect.runPromise(waiting.hasTopology!)).toBe(true);
  });
});

describe("surfaceStore D1 backend — failure semantics (fake binding, no SQLite engine)", () => {
  type Store = ReturnType<typeof makeD1SurfaceDataStoreService>;
  type StoreRead = (store: Store) => Effect.Effect<unknown, unknown>;

  it.each([
    ["findNearbyStops", (store: Store) => store.findNearbyStops(43.65, -79.38)],
    ["getStopsForRoutes", (store: Store) => store.getStopsForRoutes(["501"])],
  ] as [string, StoreRead][])("%s rejects when the database is down", async (_name, read) => {
    const dbDown: D1DatabaseBinding = {
      prepare: () => {
        throw new Error("database unavailable");
      },
      exec: async () => {
        throw new Error("database unavailable");
      },
      batch: async () => {
        throw new Error("database unavailable");
      },
    };

    await expect(
      Effect.runPromise(read(makeD1SurfaceDataStoreService(dbDown))),
    ).rejects.toMatchObject({
      cause: { message: "database unavailable" },
    });
  });
});
