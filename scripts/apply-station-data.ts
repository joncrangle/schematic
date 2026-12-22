#!/usr/bin/env bun
/**
 * Writes the D1 rows for station data that scripts/refresh-schedule-assets.ts
 * regenerated, once the matching files are committed. It runs after the publish
 * step, so D1 never moves ahead of the station index and alert identities on main.
 *
 * It writes only when the publish step has confirmed production runs HEAD, retries
 * Wrangler failures, and refuses a write larger than the one the run admitted.
 *
 * Usage:
 *   bun scripts/apply-station-data.ts --config=<plain JSON Wrangler config> --station-data=<dir> --live-marker=<path>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import {
  reconcileSeedTopology,
  type SeedSyncStore,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { readSeededTables, TRANSIT_SEED_SCHEMA_STATEMENTS } from "./lib/gtfs-seeder-core";
import { createRemoteSeedSyncStore } from "./lib/remote-seed-store";
import { readStationDataPlan, seedTopology } from "./lib/station-data-refresh";

export interface ApplyStationDataOptions {
  readonly root: string;
  readonly workDir: string;
  /** A store that refuses an import above maxWrites. */
  readonly store: (maxWrites: number) => SeedSyncStore;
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

/** Returns the exit code. Each agency is independent; a failure leaves its D1 rows as they were. */
export async function applyStationData(options: ApplyStationDataOptions): Promise<number> {
  const log = options.log ?? console;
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
  for (const entry of entries) {
    if (!committed(entry.files)) {
      log.warn(
        `[station-data:${entry.agencyId}] Regenerated files are not committed; D1 left as it was. The next run retries.`,
      );
      continue;
    }
    const topology = seedTopology(
      (options.readTables ?? readSeededTables)(entry.sqlitePath, entry.agencyId),
    );
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await reconcileSeedTopology({
          agencyId: entry.agencyId,
          topology,
          feedHash: entry.feedHash,
          // The admission estimate compared against the same table hashes.
          store: options.store(entry.estimatedWrites),
          recordFeedHash: true,
        });
        log.log(
          `[station-data:${entry.agencyId}] D1 ${result.outcome}: ${result.writes} row mutations`,
        );
        break;
      } catch (error) {
        // Wrangler output may carry credentials; only the redacted reason is printed.
        const transient = error instanceof RemoteCommandError;
        if (transient && attempt < ATTEMPTS) {
          log.warn(`[station-data:${entry.agencyId}] D1 write failed; retrying. ${error.reason}`);
          continue;
        }
        log.error(
          `[station-data:${entry.agencyId}] D1 write failed. ${
            transient ? error.reason : error instanceof Error ? error.message : ""
          } The next run retries it until D1 matches main; a write over the nightly ceiling needs \`bun scripts/seed.ts --agency=${entry.agencyId} --db=remote\`.`,
        );
        status = 1;
        break;
      }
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
      store: (maxWrites) =>
        createRemoteSeedSyncStore({
          bindingName: TRANSIT_BINDING_NAME,
          schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
          configPath: resolve(configPath),
          maxEstimatedWrites: maxWrites,
        }),
    });
}
