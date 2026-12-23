import { describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const bunAvailable = spawnSync("bun", ["--version"]).status === 0;
if (process.env.CI && !bunAvailable) {
  throw new Error("SQLite seeder integration tests require Bun in CI");
}

describe.skipIf(!bunAvailable)("manual Bun SQLite seeder", () => {
  it("is incremental, agency-isolated, and preserves existing feed_metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "seed-sqlite-"));
    try {
      const { stdout } = await promisify(execFile)(
        "bun",
        [
          "-e",
          `
        import { Database } from "bun:sqlite";
        import { seedAgencySqlite, deriveAgencySeedConfig, readSeededTables } from "./scripts/lib/gtfs-seeder-core.ts";
        import { projectGtfsTopology } from "./src/infrastructure/gtfs/staticTopology.ts";
        import { topologyArchive } from "./tests/helpers/gtfsArchive.ts";
        import assert from "node:assert/strict";
        globalThis.fetch = async () => { throw new Error("network leak"); };
        const path = process.env.SEED_TEST_DB_PATH;
        const { makeTestProvider } = await import("./tests/helpers/agency-fixtures.ts");
        const config = { ...deriveAgencySeedConfig(makeTestProvider({modes:["bus"],stationService:{routeType:"bus"}})), routeTypes: new Set([3]), routeIdField: "id" };
        const seed = async (options = {}) => {
          const archive = Buffer.from(topologyArchive(options));
          const topology = await projectGtfsTopology([archive], config);
          return seedAgencySqlite(config, archive, path, topology);
        };
        await seed();
        await seedAgencySqlite({ ...config, id: "other" }, Buffer.from(topologyArchive()), path);
        const db = new Database(path);
        db.exec("INSERT INTO feed_metadata (agency_id, key, value) VALUES ('sample', 'curated', 'keep me'); CREATE TABLE mutation_log (table_name TEXT NOT NULL)");
        for (const table of ["routes", "stops", "route_shapes", "route_stops", "stop_routes", "topology_meta", "seed_topology_meta"]) {
          for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
            const row = operation === "DELETE" ? "OLD" : "NEW";
            db.exec("CREATE TRIGGER audit_" + table + "_" + operation + " AFTER " + operation + " ON " + table + " WHEN " + row + ".agency_id = 'sample' BEGIN INSERT INTO mutation_log VALUES ('" + table + "'); END");
          }
        }
        await seed();
        await seed({ marker: "repacked" });
        assert.equal(db.query("SELECT COUNT(*) AS n FROM mutation_log").get().n, 0);
        const healthy = readSeededTables(path, "sample");
        const hashes = db.query("SELECT * FROM seed_topology_meta WHERE agency_id = 'sample'").get();
        db.exec("DELETE FROM stops WHERE agency_id = 'sample' AND id = '3'; UPDATE stops SET name = 'Damaged' WHERE agency_id = 'sample' AND id = '1'; DELETE FROM route_stops WHERE agency_id = 'sample' AND stop_sequence = 3; UPDATE route_stops SET stop_id = '2' WHERE agency_id = 'sample' AND stop_sequence = 1; DELETE FROM stop_routes WHERE agency_id = 'sample' AND stop_id = '3'");
        assert.deepEqual(db.query("SELECT * FROM seed_topology_meta WHERE agency_id = 'sample'").get(), hashes);
        db.exec("DELETE FROM mutation_log");
        await seed();
        assert.deepEqual(readSeededTables(path, "sample"), healthy);
        assert.deepEqual(db.query("SELECT table_name FROM mutation_log ORDER BY table_name").all().map(r => r.table_name), ["route_stops", "route_stops", "seed_topology_meta", "stop_routes", "stops", "stops", "topology_meta"]);
        db.exec("DELETE FROM mutation_log");
        await seed();
        assert.equal(db.query("SELECT COUNT(*) AS n FROM mutation_log").get().n, 0);
        db.exec("UPDATE seed_topology_meta SET table_hashes_json = 'INVALID JSON' WHERE agency_id = 'sample'; DELETE FROM mutation_log");
        await seed();
        assert.equal(db.query("SELECT COUNT(*) AS n FROM mutation_log").get().n, 0);
        assert.equal(db.query("SELECT table_hashes_json FROM seed_topology_meta WHERE agency_id = 'sample'").get().table_hashes_json, "INVALID JSON");
        await seed({ moved: true });
        assert.deepEqual(db.query("SELECT table_name FROM mutation_log ORDER BY table_name").all().map(r => r.table_name), ["seed_topology_meta", "stops", "topology_meta"]);
        db.exec("DELETE FROM mutation_log");
        await seed({ moved: true, removed: true });
        assert.deepEqual(db.query("SELECT table_name FROM mutation_log ORDER BY table_name").all().map(r => r.table_name), ["route_stops", "seed_topology_meta", "stop_routes", "stops", "topology_meta"]);
        assert.equal(db.query("SELECT COUNT(*) AS n FROM stops WHERE agency_id = 'other'").get().n, 3);
        const tables = readSeededTables(path, "sample");
        assert.equal(tables.find(t => t.table === "stop_routes").rows.length, 2);
        assert.deepEqual(tables.find(t => t.table === "feed_metadata").rows, [{ agency_id: "sample", key: "curated", value: "keep me" }]);
        db.close();
        console.log("SQLITE_INCREMENTAL_OK");
      `,
        ],
        { env: { ...process.env, SEED_TEST_DB_PATH: join(dir, "transit.db") } },
      );
      expect(stdout).toContain("SQLITE_INCREMENTAL_OK");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves existing topology when a multi-feed refresh is incomplete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "seed-partial-multifeed-"));
    try {
      const { stdout } = await promisify(execFile)(
        "bun",
        [
          "-e",
          `
        import { Database } from "bun:sqlite";
        import { deriveAgencySeedConfig, seedAgencySqlite, readSeededTables } from "./scripts/lib/gtfs-seeder-core.ts";
        import { topologyArchive } from "./tests/helpers/gtfsArchive.ts";
        import assert from "node:assert/strict";
        const { makeTestProvider } = await import("./tests/helpers/agency-fixtures.ts");
        const provider = makeTestProvider({
          id: "fictional-multi-feed",
          modes: ["bus"],
          stationService: { routeType: "bus" },
          staticTopology: { source: "seed", feeds: [
            { url: "https://example.test/bus.zip", cacheFileName: "bus.zip" },
            { url: "https://example.test/rail.zip", cacheFileName: "rail.zip" },
          ] },
        });
        const config = { ...deriveAgencySeedConfig(provider), routeTypes: new Set([3]), routeIdField: "id" };
        const path = process.env.SEED_TEST_DB_PATH;
        const original = Buffer.from(topologyArchive());
        await seedAgencySqlite(config, [original, original], path);
        const before = readSeededTables(path, config.id);
        const db = new Database(path);
        db.exec("CREATE TABLE mutation_log (table_name TEXT NOT NULL)");
        for (const table of ["routes", "stops", "route_shapes", "route_stops", "stop_routes", "topology_meta", "seed_topology_meta"]) {
          for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
            const row = operation === "DELETE" ? "OLD" : "NEW";
            db.exec("CREATE TRIGGER audit_" + table + "_" + operation + " AFTER " + operation + " ON " + table + " WHEN " + row + ".agency_id = 'fictional-multi-feed' BEGIN INSERT INTO mutation_log VALUES ('" + table + "'); END");
          }
        }
        db.close();
        await assert.rejects(seedAgencySqlite(config, [original], path), /archive count.*1.*2|2.*declared feeds/i);
        const after = readSeededTables(path, config.id);
        assert.deepEqual(after, before);
        const verify = new Database(path);
        assert.equal(verify.query("SELECT COUNT(*) AS n FROM mutation_log").get().n, 0);
        verify.close();
        console.log("PARTIAL_MULTIFEED_PRESERVES_TOPOLOGY");
      `,
        ],
        { env: { ...process.env, SEED_TEST_DB_PATH: join(dir, "transit.db") } },
      );
      expect(stdout).toContain("PARTIAL_MULTIFEED_PRESERVES_TOPOLOGY");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
