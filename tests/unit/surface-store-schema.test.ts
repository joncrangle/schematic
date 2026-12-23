import { describe, expect, it } from "vitest";
import {
  ensureSurfaceSchema,
  SURFACE_SCHEMA_STATEMENTS,
  CREATE_SURFACE_TABLES_SQL,
} from "~/infrastructure/storage/surfaceStore/schema";
import {
  createSyncSqliteBinding,
  type D1DatabaseBinding,
  type SqliteDatabaseLike,
} from "~/infrastructure/storage/RuntimeBindings";
import { loadDatabaseSync } from "../helpers/sqlite-fixture";

const DatabaseSync = await loadDatabaseSync();
const sqliteAvailable = DatabaseSync !== null;

function makeMemoryBinding(): { raw: SqliteDatabaseLike; binding: D1DatabaseBinding } {
  const raw = new DatabaseSync!(":memory:") as unknown as SqliteDatabaseLike;
  const binding = createSyncSqliteBinding(raw);
  return { raw, binding };
}

describe("Surface Store Schema", () => {
  describe("wire-format regression guard", () => {
    it("keeps every statement on one physical line in the Miniflare bootstrap", () => {
      expect(CREATE_SURFACE_TABLES_SQL).toBe(`${SURFACE_SCHEMA_STATEMENTS.join(";\n")};`);
      for (const statement of SURFACE_SCHEMA_STATEMENTS) {
        expect(statement).not.toMatch(/[\r\n]/);
      }
    });
  });

  describe.skipIf(!sqliteAvailable)("runtime bootstrap behavior", () => {
    it("is idempotent when called multiple times on the same binding", async () => {
      const { binding } = makeMemoryBinding();
      await ensureSurfaceSchema(binding);
      // Second call should resolve without error
      await expect(ensureSurfaceSchema(binding)).resolves.toBeUndefined();
    });

    it("costs one read and no DDL for a cold isolate on a fully provisioned database", async () => {
      const { binding } = makeMemoryBinding();
      await ensureSurfaceSchema(binding);
      const queries: string[] = [];
      const execs: string[] = [];
      const coldIsolate: D1DatabaseBinding = {
        prepare: (sql) => {
          queries.push(sql);
          return binding.prepare(sql);
        },
        exec: (sql) => {
          execs.push(sql);
          return binding.exec(sql);
        },
        batch: binding.batch,
      };

      await ensureSurfaceSchema(coldIsolate);

      expect(queries).toHaveLength(1);
      expect(execs).toEqual([]);
    });

    it("re-runs the DDL when any schema object is missing", async () => {
      const { binding } = makeMemoryBinding();
      await ensureSurfaceSchema(binding);
      await binding.exec("DROP INDEX idx_stops_agency_lat_lon");
      const execs: string[] = [];
      const coldIsolate: D1DatabaseBinding = {
        prepare: binding.prepare,
        exec: (sql) => {
          execs.push(sql);
          return binding.exec(sql);
        },
        batch: binding.batch,
      };

      await ensureSurfaceSchema(coldIsolate);

      expect(execs).toEqual([CREATE_SURFACE_TABLES_SQL]);
      const restored = await binding
        .prepare("SELECT name FROM sqlite_master WHERE name = 'idx_stops_agency_lat_lon'")
        .first();
      expect(restored).not.toBeNull();
    });

    it("evicts failed bootstrap so subsequent calls retry", async () => {
      const { binding } = makeMemoryBinding();
      const originalExec = binding.exec;
      let shouldFail = true;
      binding.exec = async (sql: string) => {
        if (shouldFail) {
          throw new Error("synthetic disk full");
        }
        return originalExec(sql);
      };

      await expect(ensureSurfaceSchema(binding)).rejects.toThrow("synthetic disk full");

      shouldFail = false;
      await expect(ensureSurfaceSchema(binding)).resolves.toBeUndefined();
    });
  });
});
