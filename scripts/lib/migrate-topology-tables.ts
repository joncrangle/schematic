import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import { SURFACE_SCHEMA_STATEMENTS } from "~/infrastructure/storage/surfaceStore/schema";
import type { SeedRow } from "~/infrastructure/storage/surfaceStore/seedSync";
import { escapeSqlValue, runWrangler, type RemoteSeedCommandRunner } from "./remote-seed-store";

/** The tables this migration rebuilds. Nothing references them, so a swap orphans no row. */
const TABLES = ["route_stops", "stop_routes"] as const;
type Table = (typeof TABLES)[number];
export type TopologyTableShape = "without-rowid" | "rowid";

const UNUSED_INDEX = "idx_stops_agency_code";
const GUARD = "topology_migration_guard";
/** Rows copied by one command, well inside D1's 30 second statement limit. */
const COPY_ROWS = 50_000;
const DEFAULT_MAX_WRITES = 2_000_000;

const shadow = (table: Table) => `${table}_next`;
const WITHOUT_ROWID = / WITHOUT ROWID$/i;

function declared(table: Table) {
  const create = SURFACE_SCHEMA_STATEMENTS.find((sql) =>
    sql.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`),
  )!;
  const body = create.slice(create.indexOf("("));
  return {
    columns: [...body.matchAll(/[(,] ?([a-z_]+) (?:TEXT|INTEGER|REAL)/g)].map((match) => match[1]!),
    createShadow: (shape: TopologyTableShape) =>
      `CREATE TABLE IF NOT EXISTS ${shadow(table)} ${body.replace(WITHOUT_ROWID, "")}${shape === "rowid" ? "" : " WITHOUT ROWID"}`,
    indexes: SURFACE_SCHEMA_STATEMENTS.filter((sql) => sql.includes(` ON ${table} (`)),
  };
}

export interface TopologyMigrationResult {
  readonly outcome: "planned" | "paused" | "migrated" | "unchanged";
  /** Billed writes still needed when the run began, and those this run submitted. */
  readonly plannedWrites: number;
  readonly submittedWrites: number;
}

/**
 * Rebuilds the topology tables in the target shape beside the live ones, then swaps them in
 * one import. Riders read the live tables until the swap. A stopped run leaves only the
 * copies, and the next run keeps every agency whose copy is still exact.
 */
export async function migrateTopologyTables(options: {
  readonly configPath: string;
  readonly to: TopologyTableShape;
  readonly apply?: boolean;
  /** Billed writes this run may submit; a larger migration resumes on the next run. */
  readonly maxWrites?: number;
  readonly location?: readonly string[];
  readonly commandRunner?: RemoteSeedCommandRunner;
  readonly log?: (message: string) => void;
}): Promise<TopologyMigrationResult> {
  const run = options.commandRunner ?? runWrangler;
  const log = options.log ?? (() => {});
  const maxWrites = options.maxWrites ?? DEFAULT_MAX_WRITES;
  const base = [
    ...["bunx", "wrangler", "d1", "execute", TRANSIT_BINDING_NAME],
    ...(options.location ?? ["--remote"]),
    ...["--yes", "--config", options.configPath],
  ];
  const query = async (sql: string): Promise<SeedRow[]> => {
    const output = JSON.parse(await run([...base, "--json", "--command", sql])) as {
      success: boolean;
      results: SeedRow[];
    }[];
    if (!Array.isArray(output) || output.some((result) => !result.success))
      throw new Error("Topology migration query failed");
    return output.flatMap((result) => result.results);
  };
  const countByAgency = async (table: string) =>
    new Map(
      (await query(`SELECT agency_id, COUNT(*) AS n FROM ${table} GROUP BY agency_id`)).map(
        (row) => [String(row.agency_id), Number(row.n)] as const,
      ),
    );
  const matches = (table: Table) =>
    declared(table)
      .columns.map((column) => `copy.${column} = live.${column}`)
      .join(" AND ");

  const master = new Map(
    (await query("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL")).map(
      (row) => [String(row.name), String(row.sql)] as const,
    ),
  );
  for (const table of TABLES)
    if (!master.has(table)) throw new Error(`${table} is missing; seed the database first`);
  const shapeOf = (sql: string): TopologyTableShape =>
    WITHOUT_ROWID.test(sql) ? "without-rowid" : "rowid";
  const pending = TABLES.filter((table) => shapeOf(master.get(table)!) !== options.to);
  const dropsIndex = options.to === "without-rowid" && master.has(UNUSED_INDEX);

  const work: { table: Table; live: Map<string, number>; stale: string[] }[] = [];
  for (const table of pending) {
    const live = await countByAgency(table);
    const existing = master.get(shadow(table));
    if (existing !== undefined && shapeOf(existing) !== options.to)
      throw new Error(
        `${shadow(table)} is left from a migration the other way; drop it, then run again`,
      );
    let stale = [...live.keys()];
    if (existing !== undefined) {
      const copied = await countByAgency(shadow(table));
      const same = new Map(
        (
          await query(
            `SELECT live.agency_id AS agency_id, COUNT(*) AS n FROM ${table} AS live JOIN ${shadow(table)} AS copy ON ${matches(table)} GROUP BY live.agency_id`,
          )
        ).map((row) => [String(row.agency_id), Number(row.n)] as const),
      );
      stale = [...new Set([...live.keys(), ...copied.keys()])].filter(
        (id) => copied.get(id) !== live.get(id) || same.get(id) !== live.get(id),
      );
    }
    work.push({ table, live, stale });
  }

  const total = (rows: Iterable<number>) => [...rows].reduce((sum, n) => sum + n, 0);
  // Measured: a WITHOUT ROWID row is one write, and a rowid row is two with its primary key.
  const perRow = options.to === "without-rowid" ? 1 : 2;
  const swapWrites = total(
    work.map(({ table, live }) => total(live.values()) * declared(table).indexes.length),
  );
  const plannedWrites =
    total(work.map(({ live, stale }) => perRow * total(stale.map((id) => live.get(id) ?? 0)))) +
    swapWrites;
  for (const { table, live, stale } of work)
    log(`${table}: ${total(live.values())} rows, ${stale.length} of ${live.size} agencies to copy`);
  log(
    `About ${plannedWrites} billed writes remain, ${swapWrites} of them in the swap${dropsIndex ? `; ${UNUSED_INDEX} will be dropped` : ""}`,
  );
  if (!pending.length && !dropsIndex)
    return { outcome: "unchanged", plannedWrites, submittedWrites: 0 };
  if (!options.apply) return { outcome: "planned", plannedWrites, submittedWrites: 0 };
  if (swapWrites > maxWrites)
    throw new Error(`The swap alone needs ${swapWrites} writes, above the limit of ${maxWrites}`);

  if (dropsIndex) await query(`DROP INDEX IF EXISTS ${UNUSED_INDEX}`);
  let submittedWrites = 0;
  for (const { table, live, stale } of work) {
    const { columns, createShadow } = declared(table);
    await query(createShadow(options.to));
    for (let from = 0; from < stale.length;) {
      const ids: string[] = [];
      let rows = 0;
      do {
        rows += live.get(stale[from]!) ?? 0;
        ids.push(stale[from++]!);
      } while (from < stale.length && rows + (live.get(stale[from]!) ?? 0) <= COPY_ROWS);
      if (submittedWrites + rows * perRow > maxWrites) {
        log(`Paused after about ${submittedWrites} writes; run again to continue`);
        return { outcome: "paused", plannedWrites, submittedWrites };
      }
      const where = `WHERE agency_id IN (${ids.map(escapeSqlValue).join(", ")})`;
      await query(
        `DELETE FROM ${shadow(table)} ${where}; INSERT INTO ${shadow(table)} (${columns.join(", ")}) SELECT ${columns.join(", ")} FROM ${table} ${where}`,
      );
      submittedWrites += rows * perRow;
    }
  }
  if (submittedWrites + swapWrites > maxWrites) {
    log(`Copied; the swap waits for a run with ${swapWrites} writes to spend`);
    return { outcome: "paused", plannedWrites, submittedWrites };
  }

  if (pending.length) {
    // An import rolls back whole, so a failed check or statement leaves the live tables as they were.
    const swap = [
      `DROP TABLE IF EXISTS ${GUARD}`,
      `CREATE TABLE ${GUARD} (differences INTEGER NOT NULL CHECK (differences = 0))`,
      ...pending.flatMap((table) => [
        `INSERT INTO ${GUARD} SELECT COUNT(*) FROM ${table} AS live LEFT JOIN ${shadow(table)} AS copy ON ${matches(table)} WHERE copy.agency_id IS NULL`,
        `INSERT INTO ${GUARD} SELECT (SELECT COUNT(*) FROM ${table}) - (SELECT COUNT(*) FROM ${shadow(table)})`,
      ]),
      ...pending.flatMap((table) => [
        `DROP TABLE ${table}`,
        `ALTER TABLE ${shadow(table)} RENAME TO ${table}`,
        ...declared(table).indexes,
      ]),
      `DROP TABLE ${GUARD}`,
    ];
    const dir = mkdtempSync(join(tmpdir(), "topology-swap-"));
    try {
      const path = join(dir, "swap.sql");
      writeFileSync(path, `${swap.join(";\n")};\n`);
      await run([...base, "--file", path]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    submittedWrites += swapWrites;
  }
  return { outcome: "migrated", plannedWrites, submittedWrites };
}
