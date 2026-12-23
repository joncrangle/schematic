import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type {
  D1DatabaseBinding,
  D1PreparedStatement,
} from "~/infrastructure/storage/RuntimeBindings";
import {
  makeSurfaceTopologyWriter,
  type FetchedRouteTopology,
} from "~/infrastructure/storage/SurfaceStoreWriter";
import type { RouteDetails, SurfaceRoute, SurfaceStop } from "~/domain/surface/types";
import { createNodeSqliteBinding } from "~/infrastructure/storage/RuntimeBindings";
import { loadDatabaseSync, makeTempDbPath } from "../helpers/sqlite-fixture";
import { withD1ParameterLimit } from "../helpers/d1-limit-binding";

const DatabaseSync = await loadDatabaseSync();

const ROUTE: SurfaceRoute = {
  id: "501",
  shortName: "501",
  longName: "Queen",
  routeType: "streetcar",
  color: "#DA251D",
  textColor: "#FFFFFF",
};

const STOPS: readonly SurfaceStop[] = [
  {
    id: "s1",
    code: "s1",
    name: "Queen & Yonge",
    lat: 43.65,
    lon: -79.38,
    wheelchair: 1,
    routes: ["501"],
  },
];

const STOP_2: SurfaceStop = {
  id: "s2",
  code: "s2",
  name: "Queen & Bay",
  lat: 43.651,
  lon: -79.381,
  wheelchair: 1,
  routes: ["501"],
};

const DETAILS: RouteDetails = {
  route: ROUTE,
  shape: {
    id: "501_0_live",
    routeId: "501",
    directionId: 0,
    headsign: "East — 501 Queen to Neville Park",
    polyline: "polyline",
    minLat: 43.6,
    maxLat: 43.8,
    minLon: -79.5,
    maxLon: -79.3,
    pointCount: 1,
  },
  stops: STOPS,
};

function details(
  directionId: number,
  headsign: string,
  stops: readonly SurfaceStop[],
  route: SurfaceRoute = ROUTE,
  polyline = `polyline-${directionId}`,
): RouteDetails {
  return {
    route,
    shape: {
      id: `${route.id}_${directionId}_live`,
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
    stops,
  };
}

function fetched(
  routeId: string,
  detailsByDirection: ReadonlyMap<number, RouteDetails>,
  allStops: readonly SurfaceStop[],
): FetchedRouteTopology {
  return { routeId, detailsByDirection, allStops };
}

async function reconcile(
  db: D1DatabaseBinding,
  value: FetchedRouteTopology,
  agencyId = "ttc",
): Promise<Awaited<ReturnType<typeof Effect.runPromise>>> {
  return Effect.runPromise(makeSurfaceTopologyWriter({ agencyId, db }).reconcileRoute(value));
}

async function seedBothDirections(db: D1DatabaseBinding, agencyId = "ttc"): Promise<void> {
  await reconcile(
    db,
    fetched(
      ROUTE.id,
      new Map([
        [0, details(0, "East — 501 Queen to Neville Park", [STOPS[0]!, STOP_2])],
        [1, details(1, "West — 501 Queen to Long Branch", [STOP_2, STOPS[0]!])],
      ]),
      [STOPS[0]!, STOP_2],
    ),
    agencyId,
  );
}

function countedBinding(db: D1DatabaseBinding): {
  readonly db: D1DatabaseBinding;
  readonly getBatchCount: () => number;
  readonly getStatementCount: () => number;
  readonly getPreparedQueries: () => readonly string[];
} {
  let batchCount = 0;
  let statementCount = 0;
  const preparedQueries: string[] = [];
  const counted: D1DatabaseBinding = {
    prepare: (query) => {
      preparedQueries.push(query);
      return db.prepare(query);
    },
    exec: (query) => db.exec(query),
    batch: async (statements: D1PreparedStatement[]) => {
      batchCount++;
      statementCount += statements.length;
      return db.batch(statements);
    },
  };
  return {
    db: counted,
    getBatchCount: () => batchCount,
    getStatementCount: () => statementCount,
    getPreparedQueries: () => preparedQueries,
  };
}

describe.skipIf(!DatabaseSync)("SurfaceTopologyWriter", () => {
  it("reconciles 150 stops without exceeding D1's per-query parameter limit", async () => {
    const sqlite = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const limited = withD1ParameterLimit(sqlite);
    const stops = Array.from({ length: 150 }, (_, index): SurfaceStop => ({
      id: `fictional-stop-${index}`,
      code: `fictional-stop-${index}`,
      name: `Stop ${index}`,
      lat: 43.6 + index / 100_000,
      lon: -79.5,
      wheelchair: 0,
      routes: [ROUTE.id],
    }));

    const first = await reconcile(
      limited.db,
      fetched(ROUTE.id, new Map([[0, details(0, "Eastbound", stops)]]), stops),
    );
    expect(first).toEqual({ outcome: "updated", routeId: ROUTE.id });

    const retained = stops.slice(0, 3);
    await reconcile(
      limited.db,
      fetched(ROUTE.id, new Map([[0, details(0, "Eastbound", retained)]]), retained),
    );
    const remaining = await sqlite
      .prepare(
        "SELECT stop_id FROM stop_routes WHERE agency_id = ? AND route_id = ? ORDER BY stop_id",
      )
      .bind("ttc", ROUTE.id)
      .all<{ stop_id: string }>();

    expect(remaining.results.map((row) => row.stop_id)).toEqual(
      retained.map((stop) => stop.id).sort(),
    );
    expect(limited.getMaxBoundCount()).toBeLessThanOrEqual(100);
  });

  it("reconciles changed stop facts and one direction sequence selectively", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await seedBothDirections(db);
    const changedStop = { ...STOP_2, name: "Queen & Bay Updated" };
    const counted = countedBinding(db);
    const outcome = await reconcile(
      counted.db,
      fetched(
        ROUTE.id,
        new Map([
          [0, details(0, "East — 501 Queen to Neville Park", [changedStop, STOPS[0]!])],
          [1, details(1, "West — 501 Queen to Long Branch", [changedStop, STOPS[0]!])],
        ]),
        [STOPS[0]!, changedStop],
      ),
    );

    expect(outcome).toEqual({ outcome: "updated", routeId: ROUTE.id });
    expect(counted.getBatchCount()).toBe(1);
    expect(counted.getStatementCount()).toBe(4);
    const sequence = await db
      .prepare(
        "SELECT stop_id FROM route_stops WHERE agency_id = ? AND route_id = ? AND direction_id = ? ORDER BY stop_sequence",
      )
      .bind("ttc", ROUTE.id, 0)
      .all<{ stop_id: string }>();
    expect(sequence.results.map((row) => row.stop_id)).toEqual(["s2", "s1"]);
    const stop = await db
      .prepare("SELECT name FROM stops WHERE agency_id = ? AND id = ?")
      .bind("ttc", STOP_2.id)
      .first<{ name: string }>();
    expect(stop?.name).toBe("Queen & Bay Updated");
  });

  it("preserves stored geometry when an empty incoming polyline has other changes", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await seedBothDirections(db);
    const counted = countedBinding(db);
    const incoming = details(0, "East — Updated destination", [STOPS[0]!, STOP_2], ROUTE, "");
    const outcome = await reconcile(
      counted.db,
      fetched(
        ROUTE.id,
        new Map([
          [0, incoming],
          [1, details(1, "West — 501 Queen to Long Branch", [STOP_2, STOPS[0]!])],
        ]),
        [STOPS[0]!, STOP_2],
      ),
    );

    expect(outcome).toEqual({ outcome: "updated", routeId: ROUTE.id });
    const shape = await db
      .prepare(
        "SELECT headsign, polyline FROM route_shapes WHERE agency_id = ? AND route_id = ? AND direction_id = ?",
      )
      .bind("ttc", ROUTE.id, 0)
      .first<{ headsign: string; polyline: string }>();
    expect(shape).toEqual({ headsign: "East — Updated destination", polyline: "polyline-0" });
  });

  it("preserves co-located route memberships when refreshing a shared stop", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const otherRoute = { ...ROUTE, id: "700", shortName: "700", longName: "Other route" };
    const sharedStop = { ...STOPS[0]!, routes: [ROUTE.id, otherRoute.id] };
    await reconcile(
      db,
      fetched(
        otherRoute.id,
        new Map([[0, details(0, "700 to Terminal", [sharedStop], otherRoute)]]),
        [sharedStop],
      ),
    );

    const refreshed = { ...sharedStop, name: "Updated Queen & Yonge", routes: [ROUTE.id] };
    await reconcile(
      db,
      fetched(
        ROUTE.id,
        new Map([[0, details(0, "East — 501 Queen to Neville Park", [refreshed])]]),
        [refreshed],
      ),
    );

    const memberships = await db
      .prepare(
        "SELECT route_id FROM stop_routes WHERE agency_id = ? AND stop_id = ? ORDER BY route_id",
      )
      .bind("ttc", sharedStop.id)
      .all<{ route_id: string }>();
    const stop = await db
      .prepare("SELECT routes_json FROM stops WHERE agency_id = ? AND id = ?")
      .bind("ttc", sharedStop.id)
      .first<{ routes_json: string }>();
    expect(memberships.results.map((row) => row.route_id)).toEqual([ROUTE.id, otherRoute.id]);
    expect(JSON.parse(stop!.routes_json).sort()).toEqual([ROUTE.id, otherRoute.id].sort());
  });

  it("removes every membership when a refreshed route has no stops", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await reconcile(
      db,
      fetched(ROUTE.id, new Map([[0, details(0, "East — 501", [STOPS[0]!, STOP_2])]]), [
        STOPS[0]!,
        STOP_2,
      ]),
    );

    await reconcile(db, fetched(ROUTE.id, new Map([[0, details(0, "East — 501", [])]]), []));

    const memberships = await db
      .prepare("SELECT stop_id FROM stop_routes WHERE agency_id = ? AND route_id = ?")
      .bind("ttc", ROUTE.id)
      .all<{ stop_id: string }>();
    expect(memberships.results).toEqual([]);
  });

  it("reports a failed atomic batch and leaves no partial route topology", async () => {
    const base = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const failingDb: D1DatabaseBinding = {
      prepare: (query) => base.prepare(query),
      exec: (query) => base.exec(query),
      batch: (statements) =>
        base.batch([
          ...statements,
          base.prepare("INSERT INTO table_that_does_not_exist (id) VALUES (?)").bind("boom"),
        ]),
    };

    await expect(
      reconcile(failingDb, fetched(ROUTE.id, new Map([[0, DETAILS]]), STOPS)),
    ).rejects.toMatchObject({
      agencyId: "ttc",
      routeId: ROUTE.id,
      phase: "commit",
    });
    const routes = await base
      .prepare("SELECT COUNT(*) AS count FROM routes WHERE agency_id = ?")
      .bind("ttc")
      .first<{ count: number }>();
    expect(routes?.count).toBe(0);
  });

  it("returns unchanged without a topology batch for equivalent fetched topology", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    const seedWriter = makeSurfaceTopologyWriter({ agencyId: "ttc", db });
    await Effect.runPromise(
      seedWriter.reconcileRoute({
        routeId: ROUTE.id,
        detailsByDirection: new Map([[DETAILS.shape.directionId, DETAILS]]),
        allStops: STOPS,
      }),
    );

    let batchCount = 0;
    const countedDb: D1DatabaseBinding = {
      prepare: (query) => db.prepare(query),
      exec: (query) => db.exec(query),
      batch: async (statements) => {
        batchCount++;
        return db.batch(statements);
      },
    };

    const outcome = await Effect.runPromise(
      makeSurfaceTopologyWriter({ agencyId: "ttc", db: countedDb }).reconcileRoute({
        routeId: ROUTE.id,
        detailsByDirection: new Map([[DETAILS.shape.directionId, DETAILS]]),
        allStops: STOPS,
      }),
    );

    expect(outcome).toEqual({ outcome: "unchanged", routeId: ROUTE.id });
    expect(batchCount).toBe(0);
  });

  it("removes legacy duplicate shape rows while preserving the canonical row", async () => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await reconcile(db, fetched(ROUTE.id, new Map([[0, DETAILS]]), STOPS));
    await db
      .prepare(
        "INSERT INTO route_shapes (agency_id, id, route_id, direction_id, headsign, polyline, min_lat, max_lat, min_lon, max_lon, point_count, direction_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "ttc",
        "501_0_live",
        ROUTE.id,
        0,
        "Stale live shape",
        "stale-polyline",
        43.6,
        43.8,
        -79.5,
        -79.3,
        2,
        "Eastbound",
      )
      .run();

    await reconcile(db, fetched(ROUTE.id, new Map([[0, DETAILS]]), STOPS));

    const rows = await db
      .prepare(
        "SELECT id FROM route_shapes WHERE agency_id = ? AND route_id = ? AND direction_id = ?",
      )
      .bind("ttc", ROUTE.id, 0)
      .all<{ id: string }>();
    expect(rows.results.map((row) => row.id)).toEqual(["501_0_canonical"]);
  });

  it.each([
    {
      name: "a nonblank route id mismatch",
      value: fetched("different", new Map([[0, DETAILS]]), STOPS),
    },
    {
      name: "a direction map key mismatch",
      value: fetched(ROUTE.id, new Map([[1, DETAILS]]), STOPS),
    },
    {
      name: "inconsistent route facts",
      value: fetched(
        ROUTE.id,
        new Map([
          [0, DETAILS],
          [1, details(1, "West — 501 Queen to Long Branch", STOPS, { ...ROUTE, color: "#000000" })],
        ]),
        STOPS,
      ),
    },
    {
      name: "a directional stop absent from the union",
      value: fetched(ROUTE.id, new Map([[0, DETAILS]]), []),
    },
    {
      name: "conflicting duplicate stop facts",
      value: fetched(ROUTE.id, new Map([[0, DETAILS]]), [
        { ...STOPS[0]!, name: "Other stop" },
        STOPS[0]!,
      ]),
    },
  ])("rejects $name before mutation", async ({ value }) => {
    const db = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await db.exec(
      "CREATE TABLE routes (agency_id TEXT NOT NULL, id TEXT NOT NULL, short_name TEXT NOT NULL, long_name TEXT NOT NULL, route_type INTEGER NOT NULL, color TEXT NOT NULL, text_color TEXT NOT NULL, PRIMARY KEY (agency_id, id))",
    );
    const counted = countedBinding(db);

    await expect(reconcile(counted.db, value)).rejects.toMatchObject({
      agencyId: "ttc",
      phase: "validation",
    });
    expect(counted.getBatchCount()).toBe(0);
    const rows = await db
      .prepare("SELECT COUNT(*) AS count FROM routes WHERE agency_id = ?")
      .bind("ttc")
      .first<{ count: number }>();
    expect(rows?.count).toBe(0);
  });
});
