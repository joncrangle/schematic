import { upstreamFetch } from "~/infrastructure/http/upstreamFetch";
import * as Effect from "effect/Effect";
import { allProviders, type AgencyProvider } from "~/agencies";
import {
  resolveRuntimeBinding,
  TRANSIT_BINDING_NAME,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import { logger } from "~/infrastructure/logging/logger";
import { findFeedSourceError, GtfsDownloadError } from "~/infrastructure/gtfs/download";
import { assignTopologyWeekdays } from "~/domain/surface/topologySchedule";
import { createD1SeedSyncStore } from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";

export type TopologyRefreshOutcome =
  | "skipped"
  | "needs-seed"
  | "updated"
  | "unchanged"
  | "refreshed";
export type TopologyRefreshLog = Pick<typeof logger, "info" | "warn" | "error">;
/** Three missed weekly refreshes: a publisher failure past this stops being tolerated. */
const SOURCE_STALE_AFTER_MS = 21 * 24 * 60 * 60_000;

export interface TopologyRefreshResult {
  /** Failures that need action. */
  failedAgencyIds: string[];
  /** Publisher failures tolerated while the stored topology is recent. */
  sourceFailedAgencyIds: string[];
  refreshedAgencyIds: string[];
  skippedAgencyIds: string[];
  needsSeedAgencyIds: string[];
  updatedAgencyIds: string[];
  unchangedAgencyIds: string[];
}

/** True when the run needs attention: an actionable failure, or no publisher reachable at all. */
export function topologyRefreshFailed(result: TopologyRefreshResult): boolean {
  return (
    result.failedAgencyIds.length > 0 ||
    (result.sourceFailedAgencyIds.length > 0 && result.refreshedAgencyIds.length === 0)
  );
}

/** Assign the complete seed registry before any destination-dependent eligibility checks. */
export async function runScheduledTopologyRefresh(input: {
  readonly scheduledTime: number;
  readonly providers: readonly AgencyProvider[];
  readonly refreshAgency: (provider: AgencyProvider) => Promise<TopologyRefreshOutcome | undefined>;
  readonly readLastSync: (provider: AgencyProvider) => Promise<number | null>;
  readonly isCurrent?: () => boolean;
  readonly log?: TopologyRefreshLog;
}): Promise<TopologyRefreshResult> {
  if (
    !Number.isFinite(input.scheduledTime) ||
    !Number.isFinite(new Date(input.scheduledTime).getTime())
  )
    throw new Error("Invalid topology scheduled time");
  const providers = input.providers.filter(
    (provider) => provider.staticTopology.source === "seed" && provider.createTopologySource,
  );
  const schedule = assignTopologyWeekdays(providers.map((provider) => provider.manifest.id));
  const weekday = new Date(input.scheduledTime).getUTCDay();
  const log = input.log ?? logger;
  const result: TopologyRefreshResult = {
    failedAgencyIds: [],
    sourceFailedAgencyIds: [],
    refreshedAgencyIds: [],
    skippedAgencyIds: [],
    needsSeedAgencyIds: [],
    updatedAgencyIds: [],
    unchangedAgencyIds: [],
  };
  for (const provider of providers) {
    if (input.isCurrent && !input.isCurrent()) break;
    const agencyId = provider.manifest.id;
    if (schedule.get(agencyId) !== weekday) continue;
    try {
      const outcome = await input.refreshAgency(provider);
      if (!outcome) break;
      if (outcome === "skipped") result.skippedAgencyIds.push(agencyId);
      else if (outcome === "needs-seed") {
        result.needsSeedAgencyIds.push(agencyId);
        log.warn("Surface topology needs-seed", {
          agencyId,
          command: `bun scripts/seed.ts --agency=${agencyId}`,
        });
      } else {
        result.refreshedAgencyIds.push(agencyId);
        if (outcome === "updated") result.updatedAgencyIds.push(agencyId);
        if (outcome === "unchanged") result.unchangedAgencyIds.push(agencyId);
      }
      log.info("SurfaceTopologyRefresh: agency completed", { agencyId, outcome });
    } catch (error) {
      const source = findFeedSourceError(error);
      let lastSync: number | null = null;
      let lastSyncError: unknown;
      if (source) {
        try {
          lastSync = await input.readLastSync(provider);
        } catch (readError) {
          lastSyncError = readError;
        }
      }
      const commandError = [error, lastSyncError].find(
        (item) => item instanceof RemoteCommandError,
      );
      // Vendor/transport messages may contain credentials. Never emit raw errors from this boundary.
      const details = {
        agencyId,
        errorType: error instanceof Error ? error.name : "Error",
        ...(source ? { reason: "reason" in source ? source.reason : source.message } : {}),
        ...(source instanceof GtfsDownloadError && source.status ? { status: source.status } : {}),
        ...(commandError instanceof RemoteCommandError ? { reason: commandError.reason } : {}),
      };
      // No recorded sync counts as stale, so a broken feed cannot stay quiet forever.
      const recent = lastSync !== null && input.scheduledTime - lastSync <= SOURCE_STALE_AFTER_MS;
      if (source && recent) {
        result.sourceFailedAgencyIds.push(agencyId);
        log.warn("SurfaceTopologyRefresh: publisher feed failed; keeping stored topology", details);
        continue;
      }
      result.failedAgencyIds.push(agencyId);
      log.error(
        source && !lastSyncError
          ? "SurfaceTopologyRefresh: publisher feed failed and stored topology is stale"
          : "SurfaceTopologyRefresh: agency refresh failed; retry at its next weekly opportunity",
        details,
      );
    }
  }
  if (result.sourceFailedAgencyIds.length && !result.refreshedAgencyIds.length)
    log.error("SurfaceTopologyRefresh: no attempted feed could be read; check this host's network");
  return result;
}

export interface TopologyRefreshDependencies {
  readonly providers?: () => readonly AgencyProvider[];
  readonly resolveBinding?: () => Promise<D1DatabaseBinding>;
  readonly fetch?: typeof fetch;
}

/** Seed agencies only. NextBus crawling and alert evaluation retain their existing policies. */
export async function refreshScheduledTopologies(
  scheduledTime: number,
  dependencies: TopologyRefreshDependencies = {},
  isCurrent: () => boolean = () => true,
): Promise<TopologyRefreshResult> {
  const resolveBinding =
    dependencies.resolveBinding ?? (() => resolveRuntimeBinding(TRANSIT_BINDING_NAME));
  return runScheduledTopologyRefresh({
    scheduledTime,
    providers: (dependencies.providers ?? allProviders)(),
    isCurrent,
    readLastSync: async (provider) =>
      createD1SeedSyncStore(await resolveBinding()).readLastSync(provider.manifest.id),
    refreshAgency: async (provider) => {
      const agencyId = provider.manifest.id;
      const d1 = await resolveBinding();
      if (!isCurrent()) return;
      if (!(await createD1SeedSyncStore(d1).hasTopology(agencyId))) return "needs-seed";
      if (!isCurrent()) return;
      // Loaded here because the portable CLI imports this module and cannot resolve `server-only`.
      const { createServerAgencyRuntime } = await import("~/services/AgencyRuntimeServer");
      if (!isCurrent()) return;
      const source = createServerAgencyRuntime(provider, {
        d1,
        fetch: dependencies.fetch ?? upstreamFetch,
        now: () => scheduledTime,
      }).getTopologySource();
      if (!(await Effect.runPromise(source.shouldRefreshTopology()))) return "skipped";
      if (!isCurrent()) return;
      await Effect.runPromise(source.syncTopology());
      return "refreshed";
    },
  });
}
