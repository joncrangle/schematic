#!/usr/bin/env bun
/**
 * Writes the D1 rows for station data that scripts/refresh-schedule-assets.ts
 * regenerated, once the matching files are committed. It runs after the publish
 * step, so D1 never moves ahead of the station index and alert identities on main.
 *
 * It writes only when the publish step has confirmed production runs HEAD, retries
 * Wrangler failures, and refuses a write larger than the one the run admitted.
 *
 * Every Wrangler command takes seconds and an import blocks the database, so agencies
 * share their reads and small ones share an import. When a shared step fails, its
 * agencies are written one at a time from fresh reads.
 *
 * Usage:
 *   bun scripts/apply-station-data.ts --config=<plain JSON Wrangler config> --station-data=<dir> --live-marker=<path>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import {
  changedSeedTables,
  digestSeedTables,
  reconcileSeedTopology,
  type SeedRow,
  type SeedStatement,
  type SeedSyncMeta,
  type SeedSyncResult,
  type SeedTableDigests,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { readSeededTables, TRANSIT_SEED_SCHEMA_STATEMENTS } from "./lib/gtfs-seeder-core";
import { createRemoteSeedSyncStore, type RemoteSeedSyncStore } from "./lib/remote-seed-store";
import {
  readStationDataPlan,
  seedTopology,
  type StationDataPlanEntry,
} from "./lib/station-data-refresh";

export interface ApplyStationDataOptions {
  readonly root: string;
  readonly workDir: string;
  readonly store: RemoteSeedSyncStore;
  /** True when the files hold no change against HEAD. */
  readonly committed?: (files: readonly string[]) => boolean;
  readonly readTables?: typeof readSeededTables;
  /** True when production runs HEAD. */
  readonly live: () => boolean;
  readonly log?: Pick<Console, "log" | "warn" | "error">;
}

const cleanAgainstHead = (root: string) => (files: readonly string[]) => {
  const status = spawnSync("git", ["status", "--porcelain", "--", ...files], {
    cwd: root,
    encoding: "utf8",
  });
  return status.status === 0 && status.stdout.trim() === "";
};

const ATTEMPTS = 3;
/** A repeated import changes nothing, and one retry costs less than writing the group singly. */
const GROUP_ATTEMPTS = 2;

/** Estimated writes in a shared import; an agency above it gets its own. */
const GROUP_MAX_WRITES = 5_000;
/** Bounds how many agencies one failed import sends back to single writes. */
const GROUP_MAX_AGENCIES = 50;
/** Stored rows read, or new values imported, in one command. */
const BATCH_MAX_BYTES = 4_000_000;

/** An agency whose tables that differ from D1 are known, but not yet read. */
interface PendingRead {
  readonly entry: StationDataPlanEntry;
  readonly meta: SeedSyncMeta | null;
  readonly digests: SeedTableDigests;
  readonly tables: readonly string[];
  readonly bytes: number;
}

/** An agency whose statements are ready to import. */
interface PendingWrite {
  readonly entry: StationDataPlanEntry;
  readonly statements: readonly SeedStatement[];
  readonly result: SeedSyncResult;
  readonly writes: number;
  readonly bytes: number;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** Wrangler output may carry credentials; only the redacted reason is printed. */
const errorReason = (error: unknown) =>
  error instanceof RemoteCommandError ? error.reason : error instanceof Error ? error.message : "";

/** Returns the exit code. A failed agency keeps its old feed hash in D1, and the others go on. */
export async function applyStationData(options: ApplyStationDataOptions): Promise<number> {
  const log = options.log ?? console;
  const { store } = options;
  const committed = options.committed ?? cleanAgainstHead(options.root);
  const entries = readStationDataPlan(options.workDir);
  if (!entries.length) return 0;
  // D1 must not run ahead of the Worker bundle that reads it.
  if (!options.live()) {
    log.error(
      "[station-data] Production does not run HEAD; D1 left as it was. Deploy HEAD with `bun run deploy`; the next run then retries.",
    );
    return 1;
  }
  let status = 0;
  const load = (entry: StationDataPlanEntry) =>
    seedTopology((options.readTables ?? readSeededTables)(entry.sqlitePath, entry.agencyId));
  const reported: StationDataPlanEntry[] = [];
  const report = (entry: StationDataPlanEntry, { outcome, writes }: SeedSyncResult) => {
    log.log(`[station-data:${entry.agencyId}] D1 ${outcome}: ${writes} row mutations`);
    reported.push(entry);
  };
  const retrying = async <T>(what: string, attempts: number, action: () => Promise<T>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await action();
      } catch (error) {
        if (!(error instanceof RemoteCommandError) || attempt >= attempts) throw error;
        log.warn(`${what} failed; retrying. ${error.reason}`);
      }
    }
  };

  /** Reads D1 afresh, since a failed shared import may have written some or all of its rows. */
  const writeAlone = async (entry: StationDataPlanEntry) => {
    const { agencyId, estimatedWrites, feedHash } = entry;
    try {
      const topology = load(entry);
      const result = await retrying(`[station-data:${agencyId}] D1 write`, ATTEMPTS, () =>
        reconcileSeedTopology({
          agencyId,
          topology,
          feedHash,
          // The admission estimate compared against the same table hashes.
          store: {
            ...store,
            // This read counts its rows, so a short reply can't pass for removed ones.
            readTable: (table, id) => store.readTableForAgencies(table, [id]),
            commit: (statements) => store.commit(statements, estimatedWrites),
          },
          recordFeedHash: true,
        }),
      );
      report(entry, result);
    } catch (error) {
      log.error(
        `[station-data:${agencyId}] D1 write failed. ${errorReason(error)} The next run retries it until D1 matches main; a write over the nightly ceiling needs \`bun scripts/seed.ts --agency=${agencyId} --db=remote\`.`,
      );
      status = 1;
    }
  };
  const writeEachAlone = async (
    what: string,
    error: unknown,
    failed: readonly StationDataPlanEntry[],
  ) => {
    log.warn(`${what} failed; writing its agencies one at a time. ${errorReason(error)}`);
    for (const entry of failed) await writeAlone(entry);
  };

  const importTogether = async (group: readonly PendingWrite[]) => {
    const what = `[station-data] D1 import for ${group.length} agencies`;
    try {
      // Each agency's rows precede its feed hash, so a cut-off import records no hash early.
      const statements = group.flatMap((write) => write.statements);
      const admitted = sum(group.map(({ entry }) => entry.estimatedWrites));
      await retrying(what, group.length > 1 ? GROUP_ATTEMPTS : 1, () =>
        store.commit(statements, admitted),
      );
    } catch (error) {
      await writeEachAlone(
        what,
        error,
        group.map(({ entry }) => entry),
      );
      return;
    }
    for (const { entry, result } of group) report(entry, result);
  };

  let group: PendingWrite[] = [];
  const flushGroup = async () => {
    const writes = group;
    group = [];
    if (writes.length) await importTogether(writes);
  };
  const queueWrite = async (write: PendingWrite) => {
    if (write.writes > GROUP_MAX_WRITES || write.bytes > BATCH_MAX_BYTES)
      return importTogether([write]);
    const next = [...group, write];
    if (
      next.length > GROUP_MAX_AGENCIES ||
      sum(next.map(({ writes }) => writes)) > GROUP_MAX_WRITES ||
      sum(next.map(({ bytes }) => bytes)) > BATCH_MAX_BYTES
    )
      await flushGroup();
    group.push(write);
  };

  /** The statements one agency needs, or undefined when it must be written alone. */
  const planWrite = async (
    { entry, meta, digests }: PendingRead,
    stored: ReadonlyMap<string, readonly SeedRow[]>,
  ): Promise<PendingWrite | undefined> => {
    let statements: readonly SeedStatement[] = [];
    try {
      const result = await reconcileSeedTopology({
        agencyId: entry.agencyId,
        topology: load(entry),
        feedHash: entry.feedHash,
        meta,
        digests,
        store: {
          ...store,
          readTable: async (table, agencyId) => {
            const rows = stored.get(table);
            if (!rows) throw new Error(`Stored ${table} was not read`);
            return rows.filter((row) => row.agency_id === agencyId);
          },
          commit: async (planned) => void (statements = planned),
        },
        recordFeedHash: true,
      });
      const writes = store.estimateWrites(statements);
      if (writes > entry.estimatedWrites) return undefined;
      const values = statements.flatMap((statement) => statement.values);
      const bytes = sum(values.map((value) => String(value).length));
      return { entry, statements, result, writes, bytes };
    } catch {
      return undefined;
    }
  };
  const planBatch = async (batch: readonly PendingRead[]) => {
    const stored = new Map<string, readonly SeedRow[]>();
    const what = `[station-data] D1 read for ${batch.length} agencies`;
    try {
      for (const table of new Set(batch.flatMap(({ tables }) => tables))) {
        const agencyIds = batch
          .filter(({ tables }) => tables.includes(table))
          .map(({ entry }) => entry.agencyId);
        stored.set(
          table,
          await retrying(what, ATTEMPTS, () => store.readTableForAgencies(table, agencyIds)),
        );
      }
    } catch (error) {
      await writeEachAlone(
        what,
        error,
        batch.map(({ entry }) => entry),
      );
      return;
    }
    for (const read of batch) {
      const { agencyId } = read.entry;
      const lacksRows = ["routes", "stops"].some(
        (table) =>
          read.tables.includes(table) &&
          !stored.get(table)!.some((row) => row.agency_id === agencyId),
      );
      // A recorded hash without its rows is read again before anything is written.
      const write = read.meta && lacksRows ? undefined : await planWrite(read, stored);
      // Written alone, bad data or an oversized write is refused and reported.
      if (!write) await writeAlone(read.entry);
      else if (write.statements.length) await queueWrite(write);
      else report(read.entry, write.result);
    }
  };

  // One git call when everything is committed, as after any complete publish.
  const allCommitted = committed([...new Set(entries.flatMap(({ files }) => files))]);
  const ready = entries.filter((entry) => {
    if (allCommitted || committed(entry.files)) return true;
    log.warn(
      `[station-data:${entry.agencyId}] Regenerated files are not committed; D1 left as it was. The next run retries.`,
    );
    return false;
  });

  /** An import Wrangler reports as complete is confirmed by the hash it had to store. */
  const confirmHashes = async () => {
    const what = "[station-data] D1 check after the writes";
    let unconfirmed: readonly StationDataPlanEntry[] = reported;
    try {
      // A short reply would name agencies that are fine, so a mismatch is read once more.
      for (let reads = 0; reads < 2 && unconfirmed.length; reads++) {
        const agencyIds = unconfirmed.map(({ agencyId }) => agencyId);
        const metas = await retrying(what, ATTEMPTS, () => store.readMetaForAgencies(agencyIds));
        unconfirmed = unconfirmed.filter(
          ({ agencyId, feedHash }) => metas.get(agencyId)?.feedHash !== feedHash,
        );
      }
      for (const { agencyId } of unconfirmed)
        log.error(
          `[station-data:${agencyId}] D1 does not hold the new feed hash after its write. The next run retries it.`,
        );
    } catch (error) {
      const names = unconfirmed.map(({ agencyId }) => agencyId).join(", ");
      log.error(`${what} failed. ${errorReason(error)} Unconfirmed writes: ${names}`);
    }
    if (unconfirmed.length) status = 1;
    return status;
  };

  let metas: ReadonlyMap<string, SeedSyncMeta>;
  const what = "[station-data] D1 feed hash read";
  try {
    metas = await retrying(what, ATTEMPTS, () =>
      store.readMetaForAgencies(ready.map(({ agencyId }) => agencyId)),
    );
  } catch (error) {
    await writeEachAlone(what, error, ready);
    return confirmHashes();
  }
  let batch: PendingRead[] = [];
  for (const entry of ready) {
    const meta = metas.get(entry.agencyId) ?? null;
    let read: PendingRead;
    try {
      const digests = await digestSeedTables(entry.agencyId, load(entry));
      const tables = changedSeedTables(digests, meta);
      const bytes = sum(tables.map((table) => digests[table]!.bytes));
      read = { entry, meta, digests, tables, bytes };
    } catch {
      await writeAlone(entry);
      continue;
    }
    if (batch.length && sum(batch.map(({ bytes }) => bytes)) + read.bytes > BATCH_MAX_BYTES) {
      await planBatch(batch);
      batch = [];
    }
    batch.push(read);
  }
  await planBatch(batch);
  await flushGroup();
  return confirmHashes();
}

if (import.meta.main) {
  const flags = new Map(
    process.argv.slice(2).map((arg) => {
      const [name, ...value] = arg.split("=");
      return [name, value.join("=")];
    }),
  );
  const configPath = flags.get("--config");
  const workDir = flags.get("--station-data");
  const liveMarker = flags.get("--live-marker");
  if (!configPath || !workDir || !liveMarker || flags.size !== 3) {
    console.error(
      "Usage: bun scripts/apply-station-data.ts --config=<path> --station-data=<dir> --live-marker=<path>",
    );
    process.exitCode = 1;
  } else
    process.exitCode = await applyStationData({
      root: resolve(import.meta.dirname, ".."),
      workDir: resolve(workDir),
      live: () => {
        const marker = resolve(liveMarker);
        const head = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: resolve(import.meta.dirname, ".."),
          encoding: "utf8",
        }).stdout.trim();
        return existsSync(marker) && readFileSync(marker, "utf8").trim() === head && head !== "";
      },
      store: createRemoteSeedSyncStore({
        bindingName: TRANSIT_BINDING_NAME,
        schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
        configPath: resolve(configPath),
        requiresTopology: true,
      }),
    });
}
