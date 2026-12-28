import { allProviders, type AgencyProvider } from "~/agencies";
import type { FeedAuth } from "~/agencies/types";
import { getFeedSecret } from "~/infrastructure/env/ServerEnv";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import { SURFACE_SCHEMA_STATEMENTS } from "~/infrastructure/storage/surfaceStore/schema";
import {
  shouldRefreshSeedTopology,
  syncSeedTopology,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import {
  runScheduledTopologyRefresh,
  type TopologyRefreshLog,
} from "~/services/surface/SurfaceTopologyRefresh";
import { logger } from "~/infrastructure/logging/logger";
import { downloadGtfsArchive } from "~/infrastructure/gtfs/archive";
import {
  fetchStaticGtfs,
  GtfsDownloadError,
  rethrowAsDownloadError,
  type StaticGtfsRequestProfile,
} from "~/infrastructure/gtfs/download";
import { feedLoginFetch, remoteFeedLogins, useFeedLogins } from "./feed-logins";
import { deriveAgencySeedConfig } from "./gtfs-seeder-core";
import { createRemoteSeedSyncStore, type RemoteSeedCommandRunner } from "./remote-seed-store";

export interface RemoteTopologyRefreshOptions {
  readonly configPath: string;
  readonly scheduledTime?: number;
  readonly now?: () => number;
  readonly providers?: () => readonly AgencyProvider[];
  readonly fetch?: typeof fetch;
  readonly fetchArchive?: (
    url: string,
    signal: AbortSignal,
    profile?: StaticGtfsRequestProfile,
    auth?: FeedAuth,
    archiveLink?: string,
  ) => Promise<Uint8Array>;
  readonly commandRunner?: RemoteSeedCommandRunner;
  readonly log?: TopologyRefreshLog;
}

/** Bun runner refreshes existing remote topology directly; no SQLite or generated artifact path. */
export async function refreshRemoteScheduledTopologies(options: RemoteTopologyRefreshOptions) {
  if (!options.configPath.trim())
    throw new Error("Topology refresh requires an explicit Wrangler config");
  const scheduledTime = options.scheduledTime ?? (options.now ?? Date.now)();
  const log = options.log ?? logger;
  useFeedLogins(remoteFeedLogins(options.configPath, options.commandRunner));
  const fetchArchive =
    options.fetchArchive ??
    (async (
      url: string,
      signal: AbortSignal,
      profile?: StaticGtfsRequestProfile,
      auth?: FeedAuth,
      archiveLink?: string,
    ) => {
      const { response, bytes } = await downloadGtfsArchive(() =>
        fetchStaticGtfs(url, {
          profile,
          auth,
          archiveLink,
          getSecret: getFeedSecret,
          // Some feed hosts refuse a bare application/zip with 406; the seeder sends */* too.
          accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1",
          signal,
          fetch: feedLoginFetch([{ url, auth }], options.fetch),
        }),
      );
      if (!bytes) throw GtfsDownloadError.http(response.status);
      return bytes;
    });
  // Each agency owns its read cache, so a rejected schema query cannot poison later agencies.
  const createStore = () =>
    createRemoteSeedSyncStore({
      bindingName: TRANSIT_BINDING_NAME,
      schema: SURFACE_SCHEMA_STATEMENTS,
      configPath: options.configPath,
      commandRunner: options.commandRunner,
    });
  return runScheduledTopologyRefresh({
    scheduledTime,
    providers: (options.providers ?? allProviders)(),
    log,
    readLastSync: (provider) => createStore().readLastSync(provider.manifest.id),
    refreshAgency: async (provider) => {
      const store = createStore();
      const config = deriveAgencySeedConfig(provider);
      if (!(await shouldRefreshSeedTopology(store, config.id, scheduledTime))) return "skipped";
      const result = await syncSeedTopology({
        config,
        store,
        now: () => scheduledTime,
        log,
        archives: async () => {
          if (!config.feeds.length) throw new Error("Seed agency has no static GTFS feeds");
          const archives: Uint8Array[] = [];
          for (const feed of config.feeds)
            archives.push(
              await fetchArchive(
                feed.url,
                AbortSignal.timeout(60_000),
                feed.requestProfile,
                feed.auth,
                feed.archiveLink,
              ).catch(rethrowAsDownloadError),
            );
          return archives;
        },
      });
      if (result.outcome !== "needs-seed") await store.recordSync(config.id, scheduledTime);
      log.info("Remote seed topology refresh completed", {
        agencyId: config.id,
        outcome: result.outcome,
        writes: result.writes,
      });
      if (result.movedStops?.length)
        log.warn(
          "Stops moved; manually regenerate stationIndex and regional interchanges, review and commit generated artifacts",
          {
            agencyId: config.id,
            movedStops: result.movedStops,
            commands: [
              `bun scripts/seed.ts --agency=${config.id} --db=sqlite`,
              "bun scripts/seed.ts --interchange-only",
            ],
          },
        );
      return result.outcome;
    },
  });
}
