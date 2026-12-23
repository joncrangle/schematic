import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SURFACE_SCHEMA_STATEMENTS } from "~/infrastructure/storage/surfaceStore/schema";
import type { SqliteDatabaseLike } from "~/infrastructure/storage/RuntimeBindings";
import {
  migrateTopologyTables,
  type TopologyTableShape,
} from "../../scripts/lib/migrate-topology-tables";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";

const DatabaseSync = await loadDatabaseSync();
const ROWID_SCHEMA = [
  ...SURFACE_SCHEMA_STATEMENTS.map((sql) => sql.replace(/ WITHOUT ROWID$/, "")),
  "CREATE INDEX IF NOT EXISTS idx_stops_agency_code ON stops (agency_id, code)",
];

function liveDatabase() {
  const db = new DatabaseSync!(":memory:") as unknown as SqliteDatabaseLike;
  db.exec(`PRAGMA foreign_keys = ON;${ROWID_SCHEMA.join(";")}`);
  for (const agency of ["o'hare", "beta"])
    db.exec(
      ["r1", "r2"]
        .flatMap((route) => {
          const id = agency.replace("'", "''");
          return [
            `INSERT INTO routes (agency_id, id, short_name, long_name, route_type) VALUES ('${id}', '${route}', '1', 'One', 3)`,
            `INSERT INTO stops (agency_id, id, name, lat, lon, routes_json) VALUES ('${id}', '${route}-s', 'Stop', 1, 2, '[]')`,
            `INSERT INTO route_stops VALUES ('${id}', '${route}', 0, 1, '${route}-s')`,
            `INSERT INTO stop_routes VALUES ('${id}', '${route}-s', '${route}')`,
          ];
        })
        .join(";"),
    );
  return db;
}

const rows = (db: SqliteDatabaseLike, sql: string) => db.prepare(sql).all() as object[];
const contents = (db: SqliteDatabaseLike) =>
  ["route_stops", "stop_routes"].map((table) => rows(db, `SELECT * FROM ${table} ORDER BY 1, 2`));
const shapes = (db: SqliteDatabaseLike) =>
  rows(
    db,
    "SELECT name, sql LIKE '%WITHOUT ROWID' AS compact FROM sqlite_master WHERE type = 'table' AND (name LIKE '%_stops%' OR name LIKE 'stop_routes%' OR name LIKE '%guard') ORDER BY name",
  ).map((row) => Object.values(row));

/** Wrangler as the script calls it: a command per query, and an import that rolls back whole. */
function migrate(
  db: SqliteDatabaseLike,
  options: { to?: TopologyTableShape; maxWrites?: number; before?: (sql: string) => void } = {},
) {
  return migrateTopologyTables({
    configPath: "/lab/wrangler.json",
    to: options.to ?? "without-rowid",
    apply: true,
    maxWrites: options.maxWrites,
    commandRunner: async (args) => {
      const file = args[args.indexOf("--file") + 1]!;
      const isImport = args.includes("--file");
      const sql = isImport ? readFileSync(file, "utf8") : args[args.indexOf("--command") + 1]!;
      options.before?.(sql);
      if (/^SELECT/.test(sql)) return JSON.stringify([{ success: true, results: rows(db, sql) }]);
      db.exec("BEGIN");
      try {
        db.exec(sql);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return JSON.stringify([{ success: true, results: [] }]);
    },
  });
}

describe.skipIf(!DatabaseSync)("topology table migration", () => {
  it("converts both tables, keeps every row and foreign key, and converts back", async () => {
    const db = liveDatabase();
    const before = contents(db);

    // 4 + 4 rows copied, and 4 entries in the one secondary index.
    expect(await migrate(db)).toMatchObject({ outcome: "migrated", submittedWrites: 12 });
    expect(shapes(db)).toEqual([
      ["route_stops", 1],
      ["stop_routes", 1],
    ]);
    expect(contents(db)).toEqual(before);
    expect(rows(db, "SELECT name FROM sqlite_master WHERE name LIKE 'idx_%stop%'")).toEqual([
      { name: "idx_stops_agency_lat_lon" },
      { name: "idx_route_stops_stop" },
    ]);
    expect(() => db.exec("INSERT INTO route_stops VALUES ('beta', 'r1', 0, 2, 'missing')")).toThrow(
      /FOREIGN KEY/,
    );
    expect((await migrate(db)).outcome).toBe("unchanged");

    expect((await migrate(db, { to: "rowid" })).outcome).toBe("migrated");
    expect(shapes(db)).toEqual([
      ["route_stops", 0],
      ["stop_routes", 0],
    ]);
    expect(contents(db)).toEqual(before);
  });

  it("resumes after a stop, copying again only the agency that changed since", async () => {
    const db = liveDatabase();
    await expect(
      migrate(db, {
        before: (sql) => {
          if (sql.includes("DROP TABLE route_stops")) throw new Error("connection lost");
        },
      }),
    ).rejects.toThrow("connection lost");
    db.exec("DELETE FROM stop_routes WHERE agency_id = 'beta' AND route_id = 'r2'");
    const before = contents(db);

    const copied: string[] = [];
    await migrate(db, { before: (sql) => sql.includes("INSERT INTO stop_") && copied.push(sql) });

    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("IN ('beta')");
    expect(contents(db)).toEqual(before);
  });

  it("leaves the live tables untouched when a refresh lands between the copy and the swap", async () => {
    const db = liveDatabase();
    const attempt = migrate(db, {
      before: (sql) => {
        if (sql.includes("DROP TABLE route_stops"))
          db.exec("UPDATE route_stops SET stop_id = 'r2-s' WHERE agency_id = 'beta'");
      },
    });

    await expect(attempt).rejects.toThrow(/CHECK constraint/);
    expect(shapes(db)).toEqual([
      ["route_stops", 0],
      ["route_stops_next", 1],
      ["stop_routes", 0],
      ["stop_routes_next", 1],
    ]);
    expect((await migrate(db)).outcome).toBe("migrated");
    expect(rows(db, "SELECT DISTINCT stop_id FROM route_stops WHERE agency_id = 'beta'")).toEqual([
      { stop_id: "r2-s" },
    ]);
  });
});
