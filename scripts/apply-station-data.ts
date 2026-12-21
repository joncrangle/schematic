#!/usr/bin/env bun
/**
 * Writes the D1 rows for station data that scripts/refresh-schedule-assets.ts
 * regenerated, once the matching files are committed. It runs after the publish
 * step, so D1 never moves ahead of the station index and alert identities on main.
 *
 * Usage:
 *   bun scripts/apply-station-data.ts --config=<plain JSON Wrangler config> --station-data=<dir>
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import {
  reconcileSeedTopology,
  type SeedRow,
  type SeedSyncStore,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { readSeededTables, TRANSIT_SEED_SCHEMA_STATEMENTS } from "./lib/gtfs-seeder-core";
import { createRemoteSeedSyncStore } from "./lib/remote-seed-store";
import { readStationDataPlan } from "./lib/station-data-refresh";

export interface ApplyStationDataOptions {
  readonly root: string;
  readonly workDir: string;
  readonly store: () => SeedSyncStore;
  /** True when the files hold no change against HEAD. */
  readonly committed?: (files: readonly string[]) => boolean;
  readonly readTables?: typeof readSeededTables;
  readonly log?: Pick<Console, "log" | "warn" | "error">;
}

const cleanAgainstHead = (root: string) => (files: readonly string[]) => {
  const status = spawnSync("git", ["status", "--porcelain", "--", ...files], {
    cwd: root,
    encoding: "utf8",
  });
  return status.status === 0 && status.stdout.trim() === "";
};

/** Returns the exit code. Each agency is independent; a failure leaves its D1 rows as they were. */
export async function applyStationData(options: ApplyStationDataOptions): Promise<number> {
  const log = options.log ?? console;
  const committed = options.committed ?? cleanAgainstHead(options.root);
  let status = 0;
  for (const entry of readStationDataPlan(options.workDir)) {
    if (!committed(entry.files)) {
      log.warn(
        `[station-data:${entry.agencyId}] Regenerated files are not committed; D1 left as it was. The next run retries.`,
      );
      continue;
    }
    try {
      const topology = Object.fromEntries(
        (options.readTables ?? readSeededTables)(entry.sqlitePath, entry.agencyId).map(
          ({ table, rows }) => [table, rows as SeedRow[]],
        ),
      );
      const result = await reconcileSeedTopology({
        agencyId: entry.agencyId,
        topology,
        feedHash: entry.feedHash,
        store: options.store(),
        verifyDestination: true,
        recordFeedHash: true,
      });
      log.log(
        `[station-data:${entry.agencyId}] D1 ${result.outcome}: ${result.writes} row mutations`,
      );
    } catch (error) {
      // Wrangler output may carry credentials; only the redacted reason is printed.
      log.error(
        `[station-data:${entry.agencyId}] D1 write failed; the next run retries. ${
          error instanceof RemoteCommandError
            ? error.reason
            : error instanceof Error
              ? error.name
              : ""
        }`,
      );
      status = 1;
    }
  }
  return status;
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
  if (!configPath || !workDir || flags.size !== 2) {
    console.error("Usage: bun scripts/apply-station-data.ts --config=<path> --station-data=<dir>");
    process.exitCode = 1;
  } else
    process.exitCode = await applyStationData({
      root: resolve(import.meta.dirname, ".."),
      workDir: resolve(workDir),
      store: () =>
        createRemoteSeedSyncStore({
          bindingName: TRANSIT_BINDING_NAME,
          schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
          configPath: resolve(configPath),
        }),
    });
}
