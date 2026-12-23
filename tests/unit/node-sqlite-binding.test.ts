import { describe, expect, it } from "vitest";
import { createNodeSqliteBinding } from "~/infrastructure/storage/RuntimeBindings";
import { loadDatabaseSync, makeTempDbPath } from "../helpers/sqlite-fixture";

const DatabaseSync = await loadDatabaseSync();
const sqliteAvailable = DatabaseSync !== null;

describe.skipIf(!sqliteAvailable)("createNodeSqliteBinding batch()", () => {
  it("rolls back the entire sequence when any statement fails", async () => {
    const binding = await createNodeSqliteBinding(makeTempDbPath(), DatabaseSync!);
    await binding.exec("CREATE TABLE things (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)");
    await binding.prepare("INSERT INTO things (name) VALUES (?)").bind("sentinel").run();

    await expect(
      binding.batch([
        binding.prepare("INSERT INTO things (name) VALUES (?)").bind("first"),
        binding.prepare("INSERT INTO missing_table (name) VALUES (?)").bind("boom"),
        binding.prepare("INSERT INTO things (name) VALUES (?)").bind("never"),
      ]),
    ).rejects.toThrow();

    const names = await binding
      .prepare("SELECT name FROM things ORDER BY id")
      .all<{ name: string }>();
    expect(names.results.map((r) => r.name)).toEqual(["sentinel"]);
  });
});
