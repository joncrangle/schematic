import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import {
  SEED_TABLES,
  type SeedRow,
  type SeedStatement,
  type SeedSyncMeta,
  type SeedSyncStore,
  parseSeedSyncMeta,
} from "~/infrastructure/storage/surfaceStore/seedSync";

export type RemoteSeedCommandRunner = (args: readonly string[]) => Promise<string>;

export const runWrangler: RemoteSeedCommandRunner = async (args) => {
  const runtime = globalThis as typeof globalThis & {
    Bun?: {
      spawn(
        args: string[],
        options: { stdout: "pipe"; stderr: "pipe" },
      ): { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number> };
    };
  };
  if (!runtime.Bun) throw new Error("Remote D1 seeding requires Bun");
  const proc = runtime.Bun.spawn([...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw wranglerFailure(exitCode, stdout, stderr);
  return stdout;
};

const WRANGLER_OUTPUT_TAIL = 4_000;

/** Wrangler reports D1 import failures on stdout, so keep both streams' tails. */
export function formatWranglerFailure(exitCode: number, stdout: string, stderr: string): string {
  const streams: readonly (readonly [string, string])[] = [
    ["stderr", stderr],
    ["stdout", stdout],
  ];
  const sections = streams.flatMap(([name, text]) => {
    const trimmed = text.trim();
    return trimmed ? [`${name}:\n${trimmed.slice(-WRANGLER_OUTPUT_TAIL)}`] : [];
  });
  return [`Wrangler exited with code ${exitCode}`, ...sections].join("\n");
}

const REASON_LIMIT = 300;
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|KEY|ACCOUNT_ID|EMAIL|WRANGLER_CONFIG/i;

/** Applied before truncation, so a cut cannot leave part of a secret unmatched. */
function redact(text: string, env: Readonly<Record<string, string | undefined>>): string {
  const known = Object.entries(env)
    .flatMap(([name, value]) =>
      SECRET_ENV_NAME.test(name) && value && value.length >= 8 ? [value] : [],
    )
    .sort((a, b) => b.length - a.length);
  const mixed = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run);
  return known
    .reduce((out, value) => out.replaceAll(value, "[redacted]"), text)
    .replace(/Bearer\s+[^\s"',]+/gi, "Bearer [redacted]")
    .replace(/eyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[redacted]")
    .replace(/\/\/[^/\s@]+@/g, "//[redacted]@")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[redacted]")
    .replace(/[0-9a-f]{16,}/gi, "[redacted]")
    .replace(/[\w=+-]{24,}/g, (run) =>
      /\d/.test(run) || (run.length >= 32 && mixed(run)) ? "[redacted]" : run,
    )
    .replace(/[A-Za-z0-9+/]{32,}={0,2}/g, (run) =>
      /\d/.test(run) && mixed(run) ? "[redacted]" : run,
    );
}

/** `--json` failures carry `error` on stdout; other commands print an `[ERROR]` block. */
function failureDetail(stdout: string, stderr: string): string {
  try {
    const { error } = JSON.parse(stdout) as {
      error?: { text?: string; notes?: { text?: string }[] };
    };
    // The note holds the cause, such as the authentication error code.
    if (error?.text) return [error.text, ...(error.notes ?? []).map((note) => note.text)].join(" ");
  } catch {
    // Not JSON output.
  }
  const lines = (text: string) =>
    stripVTControlCharacters(text)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  for (const stream of [lines(stderr), lines(stdout)]) {
    const at = stream.findIndex((line) => line.includes("[ERROR]"));
    // Wrangler's last stderr line is often only its log file path.
    if (at >= 0) return stream.slice(at, at + 2).join(" ");
  }
  return lines(stderr).at(-1) ?? "";
}

export function wranglerFailure(
  exitCode: number,
  stdout: string,
  stderr: string,
  env: NodeJS.ProcessEnv = process.env,
): RemoteCommandError {
  const detail = redact(failureDetail(stdout, stderr), env).replace(/\s+/g, " ").trim();
  return new RemoteCommandError({
    message: formatWranglerFailure(exitCode, stdout, stderr),
    reason: `Wrangler exit ${exitCode}${detail ? `: ${detail}` : ""}`.slice(0, REASON_LIMIT),
  });
}

export function escapeSqlValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string")
    return value
      .split(/\r\n|\n|\r/)
      .map((part) => `'${part.replace(/'/g, "''")}'`)
      .join(" || char(10) || ");
  throw new TypeError(`escapeSqlValue: unsupported value type ${typeof value}`);
}

export function renderSeedStatement(statement: SeedStatement): string {
  let index = 0;
  const sql = statement.sql.replace(/\?/g, () => escapeSqlValue(statement.values[index++]));
  if (index !== statement.values.length) throw new Error("Seed SQL parameter count mismatch");
  return sql + ";";
}

export interface UsageCredentials {
  readonly apiToken: string | undefined;
  readonly accountId: string | undefined;
  readonly now?: number;
  readonly fetch?: typeof globalThis.fetch;
}

const USAGE_ROW_LIMIT = 10_000;

/**
 * Sums one account-wide field per named filter from the Cloudflare GraphQL
 * analytics API, which needs Account Analytics read on the token. Anything but
 * a clean answer throws, and so does a zero: the crons and notifications use
 * every metric around the clock, so a zero means the token cannot see the data.
 */
export async function readAccountUsage<Window extends string>(
  options: UsageCredentials,
  metric: { readonly label: string; readonly dataset: string; readonly field: string },
  windows: Readonly<Record<Window, Readonly<Record<string, string>>>>,
): Promise<Record<Window, number>> {
  const { label, dataset, field } = metric;
  if (!options.apiToken || !options.accountId)
    throw new Error(
      `CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are needed to read ${label} usage`,
    );
  const names = Object.keys(windows) as Window[];
  const nodes = names.map((name) => {
    const filter = Object.entries<string>(windows[name])
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join(", ");
    return `${name}: ${dataset}(limit: ${USAGE_ROW_LIMIT}, filter: { ${filter} }) { sum { ${field} } }`;
  });
  const response = await (options.fetch ?? globalThis.fetch)(
    "https://api.cloudflare.com/client/v4/graphql",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: `query Usage($accountTag: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) { ${nodes.join(" ")} } }
}`,
        variables: { accountTag: options.accountId },
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw new Error(`${label} usage query returned HTTP ${response.status}`);
  const body = (await response.json()) as {
    data?: {
      viewer?: { accounts?: Record<string, { sum?: Record<string, unknown> }[]>[] };
    } | null;
    errors?: { message?: unknown }[] | null;
  };
  if (body.errors?.length) {
    const secrets = { ACCOUNT_ID: options.accountId, API_TOKEN: options.apiToken };
    const reason = redact(String(body.errors[0]?.message ?? ""), secrets).slice(0, REASON_LIMIT);
    throw new Error(`${label} usage query returned ${body.errors.length} errors: ${reason}`);
  }
  const account = body.data?.viewer?.accounts?.[0];
  const totals = names.map((name) => {
    const groups = account?.[name];
    if (!Array.isArray(groups)) throw new Error(`${label} usage query returned no data`);
    if (groups.length >= USAGE_ROW_LIMIT)
      throw new Error(`${label} usage query returned a truncated answer`);
    let total = 0;
    for (const group of groups) {
      const value = group.sum?.[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        throw new Error(`${label} usage query returned an unreadable count`);
      total += value;
    }
    if (total === 0) throw new Error(`${label} usage query reported no usage at all`);
    return [name, total] as const;
  });
  return Object.fromEntries(totals) as Record<Window, number>;
}

/** Rows every D1 database in the account has written since 00:00 UTC. */
export async function readD1RowsWrittenToday(options: UsageCredentials): Promise<number> {
  const date = new Date(options.now ?? Date.now()).toISOString().slice(0, 10);
  const { today } = await readAccountUsage(
    options,
    { label: "D1", dataset: "d1AnalyticsAdaptiveGroups", field: "rowsWritten" },
    { today: { date_geq: date, date_leq: date } },
  );
  return today;
}

/**
 * D1 bills a write per row and per index entry the statement touches. A primary key is an
 * index of its own unless the table is WITHOUT ROWID.
 */
export function estimateSeedWrites(
  statements: readonly SeedStatement[],
  schema: readonly string[],
): number {
  const indexCounts = new Map<string, number>();
  for (const sql of schema) {
    const table = /^CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)/i.exec(sql)?.[1];
    if (table)
      indexCounts.set(table, /PRIMARY KEY/i.test(sql) && !/WITHOUT ROWID;?\s*$/i.test(sql) ? 1 : 0);
  }
  for (const sql of schema) {
    const table = /^CREATE INDEX (?:IF NOT EXISTS )?\w+ ON "?(\w+)/i.exec(sql)?.[1];
    if (table) indexCounts.set(table, (indexCounts.get(table) ?? 0) + 1);
  }
  return statements.reduce((total, statement) => {
    const table = /^(?:INSERT INTO|UPDATE|DELETE FROM) (\w+)/i.exec(statement.sql)?.[1];
    return total + 1 + (table ? (indexCounts.get(table) ?? 0) : 0);
  }, 0);
}

export interface RemoteSeedSyncStore extends SeedSyncStore {
  /** Refuses an import above maxEstimatedWrites, which defaults to the store's own ceiling. */
  readonly commit: (
    statements: readonly SeedStatement[],
    maxEstimatedWrites?: number,
  ) => Promise<void>;
  /** The given agencies' applied hashes, or every agency's, in one read; one without usable hashes is left out. */
  readonly readMetaForAgencies: (
    agencyIds?: readonly string[],
  ) => Promise<ReadonlyMap<string, SeedSyncMeta>>;
  /** Every agency's applied feed hash, in one read. */
  readonly readFeedHashes: () => Promise<ReadonlyMap<string, string>>;
  /** Every agency whose service days are stored, in one read. */
  readonly readServiceDayAgencies: () => Promise<ReadonlySet<string>>;
  /** One table's rows for several agencies, in one read. */
  readonly readTableForAgencies: (
    table: string,
    agencyIds: readonly string[],
  ) => Promise<SeedRow[]>;
  readonly estimateWrites: (statements: readonly SeedStatement[]) => number;
  /** Those of the given stops D1 lacks, by agency; it reads only these rows, by primary key. */
  readonly findMissingStops: (
    stopIds: ReadonlyMap<string, ReadonlySet<string>>,
  ) => Promise<ReadonlyMap<string, ReadonlySet<string>>>;
}

/** An answer that can't be trusted is retried like a failed command, and never quoted. */
const badReply = (reason: string) => new RemoteCommandError({ message: reason, reason });

/** Stops asked for per statement, which D1 limits to 100 KB. */
const STOP_CHECK_BATCH = 4_000;

/** Remote reads use JSON output; a nonempty delta uses one rollback-capable Wrangler SQL import. */
export function createRemoteSeedSyncStore(options: {
  readonly bindingName: string;
  readonly schema: readonly string[];
  readonly commandRunner?: RemoteSeedCommandRunner;
  readonly configPath?: string;
  /** Per-import ceiling, including declared indexes, rather than SQL statement count. */
  readonly maxEstimatedWrites?: number;
  /** Refuses a schema read that is incomplete or lacks routes and stops; a first seed has neither. */
  readonly requiresTopology?: boolean;
}): RemoteSeedSyncStore {
  const run = options.commandRunner ?? runWrangler;
  const base = [
    "bunx",
    "wrangler",
    "d1",
    "execute",
    options.bindingName,
    "--remote",
    "--yes",
    ...(options.configPath ? ["--config", options.configPath] : []),
  ];
  const query = async (sql: string): Promise<SeedRow[]> => {
    const reply = await run([...base, "--json", "--command", sql]);
    let output: unknown;
    try {
      output = JSON.parse(reply);
    } catch {
      throw badReply("Wrangler returned output that is not JSON");
    }
    // Every query is one statement, so an empty or longer reply is not an answer of no rows.
    const results = Array.isArray(output) ? (output as unknown[]) : [];
    const [result] = results as ({ success?: unknown; results?: unknown } | null)[];
    if (results.length !== 1 || !result?.success || !Array.isArray(result.results))
      throw badReply("Remote seed query failed");
    return result.results as SeedRow[];
  };
  let tables: Promise<Set<string>> | undefined;
  let liveSchema: readonly SeedRow[] = [];
  const hasTable = async (name: string) => {
    tables ??= query(
      "SELECT type, name, sql, COUNT(*) OVER () AS total FROM sqlite_master WHERE (type = 'table' OR type = 'index') AND substr(name, 1, 4) <> '_cf_'",
    )
      .then((rows) => {
        const names = new Set(
          rows.filter((row) => row.type !== "index").map((row) => String(row.name)),
        );
        if (
          options.requiresTopology &&
          (!names.has("routes") || !names.has("stops") || rows[0]?.total !== rows.length)
        )
          throw badReply("Remote schema read is incomplete");
        liveSchema = rows;
        return names;
      })
      .catch((error: unknown) => {
        // A retry must read again, not get this failure back.
        tables = undefined;
        throw error;
      });
    return (await tables).has(name);
  };
  // A database not yet migrated is billed for the tables it has, not the declared ones.
  const billedSchema = () => {
    const live = liveSchema.filter((row) => typeof row.sql === "string");
    const names = new Set(live.map((row) => String(row.name)));
    return [
      ...live.map((row) => String(row.sql)),
      ...options.schema.filter((sql) => !names.has(/ IF NOT EXISTS (\w+)/i.exec(sql)?.[1] ?? "")),
    ];
  };
  return {
    hasTopology: async (id) =>
      (await hasTable("routes")) &&
      (await query(`SELECT id FROM routes WHERE agency_id = ${escapeSqlValue(id)} LIMIT 1`))
        .length > 0,
    readLastSync: async (id) => {
      if (!(await hasTable("topology_meta"))) return null;
      const [row] = await query(
        `SELECT last_sync FROM topology_meta WHERE agency_id = ${escapeSqlValue(id)}`,
      );
      return row ? Number(row.last_sync) : null;
    },
    recordSync: async (id, syncedAt) => {
      if (!(await hasTable("topology_meta"))) return;
      // A single command, not an import: imports block the database.
      await query(
        `INSERT INTO topology_meta (agency_id, last_sync) VALUES (${escapeSqlValue(id)}, ${escapeSqlValue(syncedAt)}) ON CONFLICT (agency_id) DO UPDATE SET last_sync = excluded.last_sync`,
      );
    },
    readMeta: async (id) => {
      if (!(await hasTable("seed_topology_meta"))) return null;
      const [row] = await query(
        `SELECT feed_hash, table_hashes_json FROM seed_topology_meta WHERE agency_id = ${escapeSqlValue(id)}`,
      );
      return row ? parseSeedSyncMeta(row.feed_hash, row.table_hashes_json) : null;
    },
    readTable: async (table, id) => {
      if (!Object.hasOwn(SEED_TABLES, table)) throw new Error(`Unknown seed table ${table}`);
      return (await hasTable(table))
        ? query(`SELECT * FROM ${table} WHERE agency_id = ${escapeSqlValue(id)}`)
        : [];
    },
    readFeedHashes: async () =>
      new Map(
        (await hasTable("seed_topology_meta"))
          ? (await query("SELECT agency_id, feed_hash FROM seed_topology_meta")).map(
              (row) => [String(row.agency_id), String(row.feed_hash)] as const,
            )
          : [],
      ),
    readServiceDayAgencies: async () =>
      new Set(
        (await hasTable("route_service_days"))
          ? (await query("SELECT agency_id FROM route_service_days")).map((row) =>
              String(row.agency_id),
            )
          : [],
      ),
    readMetaForAgencies: async (ids) => {
      if (ids?.length === 0 || !(await hasTable("seed_topology_meta"))) return new Map();
      const wanted = ids ? ` WHERE agency_id IN (${ids.map(escapeSqlValue).join(", ")})` : "";
      const rows = await query(
        `SELECT agency_id, feed_hash, table_hashes_json FROM seed_topology_meta${wanted}`,
      );
      return new Map(
        rows.flatMap((row) => {
          const meta = parseSeedSyncMeta(row.feed_hash, row.table_hashes_json);
          return meta ? [[String(row.agency_id), meta] as const] : [];
        }),
      );
    },
    readTableForAgencies: async (table, ids) => {
      if (!Object.hasOwn(SEED_TABLES, table)) throw new Error(`Unknown seed table ${table}`);
      if (!ids.length || !(await hasTable(table))) return [];
      // Every agency gets a row holding its count, even without data, so a short reply shows.
      const rows = await query(
        `WITH batch AS MATERIALIZED (SELECT wanted.value AS batch_agency, (SELECT COUNT(*) FROM ${table} WHERE agency_id = wanted.value) AS batch_rows FROM json_each(${escapeSqlValue(JSON.stringify(ids))}) wanted) SELECT * FROM batch LEFT JOIN ${table} ON agency_id = batch_agency`,
      );
      const expected = new Map(rows.map((row) => [row.batch_agency, Number(row.batch_rows)]));
      const stored = rows.flatMap(({ batch_agency: _agency, batch_rows: _count, ...row }) =>
        row.agency_id === null ? [] : [row],
      );
      const received = new Map<unknown, number>();
      for (const { agency_id } of stored)
        received.set(agency_id, (received.get(agency_id) ?? 0) + 1);
      if (ids.some((id) => expected.get(id) !== (received.get(id) ?? 0)))
        throw badReply(`Remote read of ${table} is incomplete`);
      return stored;
    },
    findMissingStops: async (stopIds) => {
      const wanted = [...stopIds].flatMap(([agencyId, ids]) =>
        [...ids].map((id) => [agencyId, id]),
      );
      const missing = new Map<string, Set<string>>();
      for (let index = 0; index < wanted.length; index += STOP_CHECK_BATCH) {
        const batch: Record<string, string[]> = {};
        for (const [agencyId, id] of wanted.slice(index, index + STOP_CHECK_BATCH))
          (batch[agencyId!] ??= []).push(id!);
        const rows = await query(
          `SELECT a.key AS agency_id, s.value AS id FROM json_each(${escapeSqlValue(JSON.stringify(batch))}) a, json_each(a.value) s WHERE NOT EXISTS (SELECT 1 FROM stops WHERE stops.agency_id = a.key AND stops.id = s.value)`,
        );
        for (const row of rows) {
          const agencyId = String(row.agency_id);
          missing.set(agencyId, (missing.get(agencyId) ?? new Set()).add(String(row.id)));
        }
      }
      return missing;
    },
    estimateWrites: (statements) => estimateSeedWrites(statements, billedSchema()),
    commit: async (statements, maxEstimatedWrites) => {
      if (!statements.length) return;
      const estimatedWrites = estimateSeedWrites(statements, billedSchema());
      const budget = maxEstimatedWrites ?? options.maxEstimatedWrites ?? 100_000;
      if (estimatedWrites > budget) {
        throw new Error(
          `Remote seed estimated ${estimatedWrites} table/index writes exceeds import budget ${budget}. No writes submitted. This ceiling does not account for other daily usage.`,
        );
      }
      const indexDefinitions = options.schema.flatMap((sql) => {
        const match = /^CREATE INDEX IF NOT EXISTS (\w+) ON (\w+)/i.exec(sql);
        return match ? [{ name: match[1]!, table: match[2]! }] : [];
      });
      if (indexDefinitions.length) {
        for (const index of indexDefinitions) {
          const hasIndexedTable = await hasTable(index.table);
          const hasIndex = liveSchema.some((row) => row.name === index.name);
          if (hasIndexedTable && !hasIndex) {
            throw new Error(
              `Remote seed would build ${index.name} on existing ${index.table}. Budget this index migration separately; no writes submitted.`,
            );
          }
        }
      }
      const dir = mkdtempSync(join(tmpdir(), "seed-delta-"));
      const path = join(dir, "delta.sql");
      try {
        writeFileSync(
          path,
          [
            // Wrangler skips the upload of a file D1 has seen, and may report that import's result.
            `-- import ${randomUUID()}`,
            ...options.schema.map((sql) => sql.replace(/;$/, "") + ";"),
            ...statements.map(renderSeedStatement),
          ].join("\n") + "\n",
        );
        await run([...base, "--file", path]);
        // The import created whatever the declared schema lacked, so later imports need no new read.
        const known = await tables;
        const names = new Set(liveSchema.map((row) => row.name));
        const created = options.schema.flatMap((sql): SeedRow[] => {
          const match = /^CREATE (TABLE|INDEX) IF NOT EXISTS (\w+)/i.exec(sql);
          return match && !names.has(match[2]!)
            ? [{ type: match[1]!.toLowerCase(), name: match[2]!, sql }]
            : [];
        });
        liveSchema = [...liveSchema, ...created];
        for (const row of created) if (row.type === "table") known?.add(String(row.name));
      } catch (error) {
        // How far a failed import got is unknown.
        tables = undefined;
        throw error;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
