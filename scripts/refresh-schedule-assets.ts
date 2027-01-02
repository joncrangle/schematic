#!/usr/bin/env bun
/**
 * Regenerates the deploy-bundled assets that follow operator GTFS: static
 * schedule packs and alert identities. It uses the seeder's downloader and
 * publishers, and writes no remote database. An agency that cannot
 * be refreshed keeps its committed assets and is reported as held back. Once that
 * needs attention it is listed in the --attention file; a publisher's failed or
 * invalid feed only warns until a week after its calendar ended. It exits with
 * HELD_BACK_EXIT only when the fault looks like ours.
 *
 * With --d1-config, every agency with a static feed also gets its station index,
 * manifest indexes and interchange endpoints regenerated once a new feed takes effect, within the
 * run's D1 write budget, and a SQLite projection is left in --station-data for
 * scripts/apply-station-data.ts to write to D1 after the commit reaches main.
 * --station-data-only refreshes only agencies whose recorded pending feed has
 * taken effect, that D1 holds behind main, or whose feed was republished since
 * the nightly run, or whose much smaller feed is held back. Live trips that bear
 * that one out for days get it accepted.
 * --seed-missing also seeds registered agencies D1 has never stored.
 *
 * Usage:
 *   bun scripts/refresh-schedule-assets.ts [--agency=<id>[,<id>]] [--d1-config=<path> --station-data=<dir> [--station-data-only] [--seed-missing] [--d1-budget=<writes>] [--d1-daily-cap=<writes>]] [--attention=<file>]
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { allProviders } from "~/agencies";
import type { AgencyProvider } from "~/agencies/types";
import { GtfsArchiveError } from "~/infrastructure/gtfs/archive";
import { findFeedSourceError } from "~/infrastructure/gtfs/download";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import {
  MAX_REFRESH_ASSET_READS,
  publishedServiceDates,
  readsStaticSchedules,
  scheduleScope,
  ScheduleCatalogSchema,
  type ScheduleCatalog,
} from "~/infrastructure/gtfs/schedules/artifacts";
import {
  compileGtfsSchedules,
  compileRouteAliases,
  pruneEndedService,
} from "~/infrastructure/gtfs/schedules/compile";
import { recordRouteIds } from "./lib/route-id-claims";
import { lastServiceDate, serviceExpiry } from "~/infrastructure/gtfs/serviceExpiry";
import { alertIdentityNeeds, verifyAlertIdentityAgency } from "./generate-alert-identities";
import { minAlertTripBuckets } from "./lib/alert-identity-artifacts";
import { createAlertIdentityPublisher } from "./lib/alert-identity-publication";
import {
  deriveAgencySeedConfig,
  FeedFetchError,
  fetchAllAgencyArchives,
} from "./lib/gtfs-seeder-core";
import { verifyScheduleAgency } from "./lib/schedule-asset-check";
import { publishCompiledSchedules, pruneObsoleteSchedules } from "./lib/schedule-publication";
import { remoteFeedLogins, useFeedLogins } from "./lib/feed-logins";
import { createRefreshTimings, measureStage, type RefreshTimings } from "./lib/refresh-timings";
import { readD1RowsWrittenToday } from "./lib/remote-seed-store";
import {
  appliesStationDataOnRefresh,
  createRemoteStationDataRefresher,
  CALENDAR_ENDING_DAYS,
  STATION_DATA_COLLAPSE_DAYS,
  RunFaultError,
  STATION_DATA_FEED_FAILURE_DAYS,
  type StationDataDecision,
  type StationDataRefresher,
} from "./lib/station-data-refresh";
import type { AgencyProblem, AttentionReport } from "./lib/agency-attention";
import { CollapsedListError, VendorLookupError } from "./lib/manifest-indexes";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";

/**
 * Publishers often empty a feed when its calendar ends and fill it days later,
 * so only a longer gap needs someone to look for a new address.
 */
export const ENDED_CALENDAR_GRACE_DAYS = 7;

const DOWNLOAD_CONCURRENCY = 4;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
export const HELD_BACK_EXIT = 3;
/**
 * This many refused feeds point at our code rather than at their operators. A few agencies can be
 * refused for months, and a fault that hits fewer shows as new rows in the issue.
 */
export const REFUSED_FEEDS_LIMIT = 20;
/** Node's file system and process errors name the system call that failed. */
const isRunFault = (error: unknown) =>
  error instanceof RemoteCommandError ||
  error instanceof RunFaultError ||
  (error instanceof Error && "syscall" in error);
const ASSET_KINDS = [
  { catalog: "src/generated/gtfs-schedules.json", assets: "public/generated/gtfs-schedules" },
  { catalog: "src/generated/alert-identities.json", assets: "public/generated/alert-identities" },
];

export interface AgencyRefresh {
  readonly agencyId: string;
  readonly readsSchedules: boolean;
  readonly changed: readonly ("schedule packs" | "alert identities" | "station data")[];
  /** YYYY-MM-DD */
  readonly lastServiceDate?: string;
  /** Set when that date has passed or is at most two weeks away. */
  readonly expiry?: string;
  /** Why this agency's committed assets were kept as they were. */
  readonly heldBack?: string;
  /** The hold-back is the publisher's and the committed calendar is not long ended. */
  readonly tolerated?: boolean;
  /** What is wrong with its data, or "ours" when the run itself failed it. */
  readonly problem?: AgencyProblem | "ours";
  /** YYYY-MM-DD its much smaller timetable was accepted; its map needs a person's look. */
  readonly cutAccepted?: string;
  /** The run reached its deadline first; the agency is queued for the next run. */
  readonly notReached?: boolean;
  /** YYYY-MM-DD a published feed takes effect; committed assets wait for it. */
  readonly pending?: string;
  /** YYYY-MM-DD a feed read on a cadence is next due; this run did not read it. */
  readonly nextRead?: string;
  /** Why a feed in effect waits for a later run; committed assets wait with it. */
  readonly deferred?: string;
}

export interface ScheduleAssetRefresh {
  readonly agencies: readonly AgencyRefresh[];
  /** Agencies left out without D1 access, which confirms a feed's date and counts feed logins. */
  readonly needsD1?: readonly string[];
  /** No attempted agency's feed arrived, which points at this runner. */
  readonly noFeedRead: boolean;
}

export interface RefreshScheduleAssetsOptions {
  readonly root: string;
  readonly providers: readonly AgencyProvider[];
  readonly agencyIds?: readonly string[];
  readonly now?: number;
  readonly fetchArchives?: typeof fetchAllAgencyArchives;
  /** Gates and regenerates station data; without one, agencies that need it are skipped. */
  readonly stationData?: StationDataRefresher;
  /** Logins are counted in the deployed database. Otherwise feeds that need one are skipped. */
  readonly sharesFeedLogins?: boolean;
  /** Refreshes only agencies whose pending or deferred feed the station data refresher finds due. */
  readonly stationDataOnly?: boolean;
  /** Epoch ms after which no further agency starts, so publishing keeps its time. */
  readonly deadline?: number;
  /** Collects where the run's time went. */
  readonly timings?: RefreshTimings;
}

// A Wrangler failure's message holds raw command output; only its reason is redacted.
const reason = (error: unknown) =>
  error instanceof FeedFetchError || error instanceof RemoteCommandError
    ? error.reason
    : error instanceof Error
      ? error.message
      : String(error);

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("download timed out")), DOWNLOAD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Records one agency's catalog entries, asset files and extra files, and returns how to put them back. */
function snapshotAgency(root: string, agencyId: string, files: readonly string[] = []): () => void {
  const fileRestores = files.map((file) => {
    const bytes = existsSync(file) ? readFileSync(file) : undefined;
    return () => (bytes ? writeFileSync(file, bytes) : rmSync(file, { force: true }));
  });
  const restores = ASSET_KINDS.map(({ catalog, assets }) => {
    const catalogFile = join(root, catalog);
    const read = () =>
      existsSync(catalogFile) ? JSON.parse(readFileSync(catalogFile, "utf8")) : undefined;
    const entry = read()?.agencies[agencyId];
    const directory = join(root, assets, agencyId);
    const files = existsSync(directory)
      ? readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))] as const)
      : undefined;
    return () => {
      rmSync(directory, { recursive: true, force: true });
      if (files) {
        mkdirSync(directory, { recursive: true });
        for (const [name, bytes] of files) writeFileSync(join(directory, name), bytes);
      }
      const current = read();
      if (!current) return;
      const agencies = { ...current.agencies, [agencyId]: entry };
      if (!entry) delete agencies[agencyId];
      const sorted = Object.entries(agencies).sort(([a], [b]) => a.localeCompare(b));
      const restored = { ...current, agencies: Object.fromEntries(sorted) };
      writeFileSync(catalogFile, JSON.stringify(restored, null, 2) + "\n");
    };
  });
  return () => [...restores, ...fileRestores].forEach((restore) => restore());
}

export async function refreshScheduleAssets(
  options: RefreshScheduleAssetsOptions,
): Promise<ScheduleAssetRefresh> {
  const now = options.now ?? Date.now();
  const timings = options.timings ?? createRefreshTimings();
  const catalogFile = join(options.root, "src/generated/gtfs-schedules.json");
  const publicDir = join(options.root, "public");
  const providers = new Map(options.providers.map((p) => [p.manifest.id, p]));
  const readsSchedules = (id: string) =>
    providers.get(id)?.realtime?.feeds.some(readsStaticSchedules) ?? false;
  const identities = createAlertIdentityPublisher({
    catalogFile: join(options.root, "src/generated/alert-identities.json"),
    publicDir,
    needsForAgency: (id) => {
      const provider = providers.get(id);
      return provider ? alertIdentityNeeds(provider) : undefined;
    },
  });
  const readSchedules = (): ScheduleCatalog =>
    existsSync(catalogFile)
      ? Schema.decodeUnknownSync(ScheduleCatalogSchema)(
          JSON.parse(readFileSync(catalogFile, "utf8")),
        )
      : { version: 2, agencies: {} };
  const before = { schedules: readSchedules(), identities: identities.readCatalog() };
  const owned = (provider: AgencyProvider) => options.stationData?.owns(provider) ?? false;
  // Without D1, a published feed's alert identities could ship before it takes effect.
  const needsD1 = options.providers
    .filter(
      (provider) =>
        (!options.stationData && appliesStationDataOnRefresh(provider)) ||
        // A private database would start the operator's daily login limit anew on every run.
        (!options.sharesFeedLogins &&
          provider.staticTopology.feeds?.some(({ auth }) => auth?.type === "token_login")),
    )
    .map((p) => p.manifest.id);

  await timings.shared(async () => {
    await options.stationData?.start?.();
    if (options.stationDataOnly)
      await options.stationData?.findDue?.(
        options.providers.filter(
          (provider) =>
            owned(provider) &&
            (!options.agencyIds || options.agencyIds.includes(provider.manifest.id)),
        ),
        now,
      );
  });
  const selected = options.providers.filter((provider) => {
    const { id } = provider.manifest;
    if (options.agencyIds && !options.agencyIds.includes(id)) return false;
    if (needsD1.includes(id)) return false;
    if (
      options.stationDataOnly &&
      !(owned(provider) && (options.stationData?.due?.(provider, now) ?? true))
    )
      return false;
    const needs = alertIdentityNeeds(provider);
    return needs.scope || needs.trips || readsSchedules(id) || owned(provider);
  });
  const lastDates = new Map<string, string>();
  const pending = new Map<string, string>();
  const deferred = new Map<string, string>();
  const nextReads = new Map<string, string>();
  const stationChanged = new Set<string>();
  const heldBack = new Map<
    string,
    {
      why: string;
      publisher: boolean;
      problem: AgencyProblem | "ours";
      late?: { readonly urgent: boolean };
    }
  >();
  /** A feed that arrived, even broken, shows this host's network works. */
  let hasFeedArrived = false;
  const holdBack = (id: string, why: string, problem: AgencyProblem | "ours", publisher = false) =>
    heldBack.set(id, { why, publisher, problem });
  const holdBackError = (id: string, why: string, error: unknown) =>
    holdBack(id, why, isRunFault(error) ? "ours" : "rejected");
  /** Read again only to look, so a failure is the nightly run's to record. */
  const isReread = (id: string) =>
    due.get(id) === "republished" || (due.get(id) === "shrunk" && !!options.stationDataOnly);
  // Tolerated only for a while: a feed with no calendar would otherwise warn forever.
  const holdBackPublisher = (provider: AgencyProvider, why: string) => {
    const { id } = provider.manifest;
    // The nightly run keeps the count; a re-read must not commit one.
    if (isReread(id)) return holdBack(id, why, "unreadable", true);
    const days = owned(provider) ? (options.stationData?.feedFailed?.(id, now) ?? 0) : 0;
    if (days < STATION_DATA_FEED_FAILURE_DAYS) return holdBack(id, why, "unreadable", true);
    holdBack(id, `${why}; unreadable for ${days} days`, "unreadable");
  };
  // Call after any restore, which would undo the record.
  const holdBackCollapse = (provider: AgencyProvider, why: string, error: CollapsedListError) => {
    const { id } = provider.manifest;
    if (due.get(id) === "republished") return holdBack(id, why, "shrunk", true);
    const days =
      options.stationData?.feedCollapsed?.(id, now, error.cut) ?? STATION_DATA_COLLAPSE_DAYS;
    if (days < STATION_DATA_COLLAPSE_DAYS) return holdBack(id, why, "shrunk", true);
    holdBack(id, `${why}; held back for ${days} days`, "shrunk");
  };
  // The checks deploy:check runs, so one agency's failure cannot stop the others.
  const verifyAgency = (id: string) => {
    const identity = identities.readCatalog().agencies[id];
    if (identity) verifyAlertIdentityAgency(publicDir, id, identity);
    if (readsSchedules(id))
      verifyScheduleAgency(publicDir, id, readSchedules().agencies[id], identity);
  };

  // Pending feeds now in effect go first, then waiting ones, so the D1 budget
  // reaches them; the rest rotate daily so a run that hits its deadline does
  // not always miss the same ones.
  const due = new Map(
    selected.map((provider) => [
      provider.manifest.id,
      (owned(provider) && options.stationData?.due?.(provider, now)) || false,
    ]),
  );
  const queued = (kind: string) => selected.filter((p) => due.get(p.manifest.id) === kind);
  const rest = selected.filter((provider) => !due.get(provider.manifest.id));
  const offset = rest.length ? (Math.floor(now / 86_400_000) * 37) % rest.length : 0;
  const ordered = [
    ...queued("pending"),
    ...queued("waiting"),
    ...queued("behind"),
    ...queued("shrunk"),
    ...queued("republished"),
    ...rest.slice(offset),
    ...rest.slice(0, offset),
  ];
  // Downloads overlap; projection holds a whole feed in memory, so agencies take
  // turns in queue order, which is also the order they are admitted to D1.
  const turns = ordered.map(() => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  });
  const refresh = async (provider: AgencyProvider, index: number) => {
    const previous = index ? turns[index - 1]!.promise : Promise.resolve();
    try {
      await timings.agency(provider.manifest.id, () => refreshAgency(provider, previous));
    } finally {
      await previous;
      turns[index]!.resolve();
    }
  };
  const refreshAgency = async (provider: AgencyProvider, previous: Promise<void>) => {
    const config = deriveAgencySeedConfig(provider);
    const needs = alertIdentityNeeds(provider);
    const republished = due.get(config.id) === "republished";
    const late = () => options.deadline !== undefined && Date.now() > options.deadline;
    // Runs in this agency's turn, since it records into the station data catalog.
    const pastDeadline = () => {
      heldBack.set(config.id, {
        why: "the run reached its deadline before this agency; the next run takes it first",
        publisher: false,
        problem: "ours",
        late: { urgent: !!due.get(config.id) && !isReread(config.id) },
      });
      if (owned(provider) && !isReread(config.id))
        options.stationData?.notReached?.(config.id, now);
    };
    // An agency named on the command line is read whatever its cadence.
    const nextRead =
      options.agencyIds || !owned(provider)
        ? undefined
        : await options.stationData?.nextRead?.(provider, now);
    if (nextRead) return void nextReads.set(config.id, nextRead);
    if (late()) {
      await previous;
      return pastDeadline();
    }
    let buffers: readonly Buffer[];
    try {
      const archives = await measureStage("download", () =>
        withTimeout((options.fetchArchives ?? fetchAllAgencyArchives)(config)),
      );
      if (archives.failures.length) throw archives.failures[0];
      buffers = archives.buffers;
      if (!buffers.length || buffers.length !== config.feeds.length)
        throw new Error("incomplete feed set");
      hasFeedArrived = true;
    } catch (error) {
      if (findFeedSourceError(error) instanceof GtfsArchiveError) hasFeedArrived = true;
      // Everything up to here is reading the publisher's feed. Its failure is
      // recorded in this agency's turn, so no other agency's restore undoes it.
      await previous;
      holdBackPublisher(provider, reason(error));
      return;
    }
    // Projection is the default stage; D1 reads and publishing are measured inside it.
    const publish = async () => {
      if (late()) return pastDeadline();
      let parsed;
      try {
        const sourceHash = await hashGtfsArchives(buffers, config);
        if (republished && (await options.stationData?.holds?.(config.id, sourceHash))) return;
        const topology =
          needs.scope || needs.trips || owned(provider)
            ? await projectGtfsTopology(buffers, config)
            : undefined;
        let schedules;
        let last: string | undefined;
        if (readsSchedules(config.id)) {
          const compiled = await compileGtfsSchedules(
            buffers,
            config.feedIdentities,
            scheduleScope(config, provider.realtime?.feeds ?? []),
          );
          const services = [...compiled.values()].flatMap((route) => Object.values(route.services));
          last = publishedServiceDates(services)?.to;
          if (!last) throw new GtfsArchiveError({ reason: "feed publishes no service dates" });
          const current = pruneEndedService(compiled, now);
          const routeAliases = await compileRouteAliases(
            buffers,
            config.feedIdentities,
            config.routeIdField,
            new Set(current.keys()),
          );
          schedules = { compiled: current, routeAliases };
        }
        last ??= await lastServiceDate(buffers, config);
        // Some publishers export a single day by mistake, which would drop every later trip.
        const committed =
          before.schedules.agencies[config.id]?.serviceDates.to ??
          options.stationData?.lastServiceDate?.(config.id);
        const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
        if (last && committed && last <= tomorrow && last < committed)
          throw new GtfsArchiveError({
            reason: `feed ends ${last}, before the committed calendar`,
          });
        parsed = { sourceHash, topology, schedules, last: schedules ? undefined : last };
      } catch (error) {
        const why = `unusable feed: ${reason(error)}`;
        if (findFeedSourceError(error)) holdBackPublisher(provider, why);
        else holdBackError(config.id, why, error);
        return;
      }
      // Recorded before a pending feed is set aside: the live feed may switch first.
      try {
        await measureStage("publishing", () =>
          recordRouteIds(options.root, provider, buffers, config, now),
        );
      } catch (error) {
        return holdBackError(config.id, `route IDs: ${reason(error)}`, error);
      }
      const feedRead = () => {
        if (owned(provider) && !republished) options.stationData?.feedRead?.(config.id);
      };
      let station: StationDataDecision | undefined;
      if (options.stationData?.owns(provider) && parsed.topology) {
        try {
          station = await options.stationData.prepare({
            provider,
            config,
            archives: buffers,
            topology: parsed.topology,
            sourceHash: parsed.sourceHash,
            now,
            // Schedule packs hold times, which can change while no D1 row does.
            republished: republished && !parsed.schedules,
          });
        } catch (error) {
          const why = `station data: ${reason(error)}`;
          // A vendor roster read beside the feed fails on the same terms as the feed.
          if (findFeedSourceError(error) || error instanceof VendorLookupError)
            holdBackPublisher(provider, why);
          else {
            feedRead();
            if (error instanceof CollapsedListError) holdBackCollapse(provider, why, error);
            else holdBackError(config.id, why, error);
          }
          return;
        }
        feedRead();
        // Trip IDs switch when the feed takes effect; until then keep everything as committed.
        if (station.status === "pending") {
          pending.set(config.id, station.effective);
          if (station.lastServiceDate) lastDates.set(config.id, station.lastServiceDate);
          return;
        }
        if (station.status === "deferred") {
          deferred.set(config.id, station.reason);
          if (station.lastServiceDate) lastDates.set(config.id, station.lastServiceDate);
          return;
        }
      } else feedRead();
      const restore = snapshotAgency(
        options.root,
        config.id,
        station?.status === "apply" ? station.files : [],
      );
      const publishAssets = async () => {
        const stationFilesChanged = station?.status === "apply" && (await station.apply());
        // Packs go first: the alert trip partitions take whatever reads they leave.
        const packs = parsed.schedules
          ? await publishCompiledSchedules({
              agencyId: config.id,
              sourceHash: parsed.sourceHash,
              ...parsed.schedules,
              catalogFile,
              publicDir,
              eligible: readsSchedules,
              minTripReads:
                needs.trips && parsed.topology
                  ? minAlertTripBuckets(config.id, parsed.topology)
                  : 0,
            })
          : undefined;
        if (parsed.topology)
          identities.generate(
            config.id,
            parsed.topology,
            parsed.sourceHash,
            packs === undefined ? undefined : MAX_REFRESH_ASSET_READS - packs,
          );
        verifyAgency(config.id);
        if (parsed.last) lastDates.set(config.id, parsed.last);
        if (station?.status === "apply") station.record();
        if (stationFilesChanged) stationChanged.add(config.id);
      };
      try {
        await measureStage("publishing", publishAssets);
      } catch (error) {
        restore();
        if (error instanceof CollapsedListError) holdBackCollapse(provider, reason(error), error);
        else holdBackError(config.id, reason(error), error);
      }
    };
    await previous;
    await measureStage("projection", publish);
  };
  let next = 0;
  await Promise.all(
    Array.from({ length: DOWNLOAD_CONCURRENCY }, async () => {
      for (let index = next++; index < ordered.length; index = next++)
        await refresh(ordered[index]!, index);
    }),
  );

  await timings.shared(async () => options.stationData?.finish?.(now));

  pruneObsoleteSchedules({ catalogFile, publicDir, eligible: readsSchedules });
  identities.prune();

  const after = { schedules: readSchedules(), identities: identities.readCatalog() };
  const ids = new Set([
    ...selected.map((provider) => provider.manifest.id),
    ...Object.keys(before.schedules.agencies),
    ...Object.keys(before.identities.agencies),
  ]);
  for (const id of needsD1) ids.delete(id);
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const agencies = [...ids].sort().flatMap((agencyId): AgencyRefresh[] => {
    const changed: AgencyRefresh["changed"][number][] = [];
    if (differs(before.schedules.agencies[agencyId], after.schedules.agencies[agencyId]))
      changed.push("schedule packs");
    if (differs(before.identities.agencies[agencyId], after.identities.agencies[agencyId]))
      changed.push("alert identities");
    if (stationChanged.has(agencyId)) changed.push("station data");
    if (!changed.length && !selected.some((p) => p.manifest.id === agencyId)) return [];
    const last =
      after.schedules.agencies[agencyId]?.serviceDates.to ??
      lastDates.get(agencyId) ??
      options.stationData?.lastServiceDate?.(agencyId);
    const expiry = serviceExpiry(last, now);
    const held = heldBack.get(agencyId);
    const cutAccepted = options.stationData?.cutAccepted?.(agencyId);
    return [
      {
        agencyId,
        readsSchedules: readsSchedules(agencyId),
        changed,
        ...(last
          ? { lastServiceDate: `${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6)}` }
          : {}),
        ...(expiry ? { expiry: `${expiry.message}, ${expiry.daysLeft} days left` } : {}),
        ...(held ? { heldBack: held.why, problem: held.problem } : {}),
        ...(held?.publisher && !(expiry && expiry.daysLeft < -ENDED_CALENDAR_GRACE_DAYS)
          ? { tolerated: true }
          : {}),
        // Unreached agencies wait for the next run unless they cannot afford to.
        ...(held?.late
          ? {
              notReached: true,
              ...(!held.late.urgent && !(expiry && expiry.daysLeft <= CALENDAR_ENDING_DAYS)
                ? { tolerated: true }
                : {}),
            }
          : {}),
        ...(cutAccepted ? { cutAccepted } : {}),
        ...(pending.has(agencyId) ? { pending: pending.get(agencyId) } : {}),
        ...(nextReads.has(agencyId) ? { nextRead: nextReads.get(agencyId) } : {}),
        ...(deferred.has(agencyId) ? { deferred: deferred.get(agencyId) } : {}),
      },
    ];
  });
  const attempted = selected.filter((p) => !nextReads.has(p.manifest.id));
  const noFeedRead =
    !hasFeedArrived &&
    attempted.length > 0 &&
    attempted.every((p) => heldBack.get(p.manifest.id)?.publisher);
  return { agencies, noFeedRead, ...(needsD1.length ? { needsD1 } : {}) };
}

export function formatRefreshSummary({
  agencies,
  noFeedRead,
  needsD1,
}: ScheduleAssetRefresh): string[] {
  const lines: string[] = [];
  const section = (title: string, rows: readonly string[]) => {
    if (rows.length) lines.push(`${title} (${rows.length}):`, ...rows.map((row) => `  ${row}`));
  };
  const date = (agency: AgencyRefresh) =>
    agency.lastServiceDate ? `last service date ${agency.lastServiceDate}` : "no calendar read";
  const changed = agencies.filter((agency) => agency.changed.length);
  section(
    "Changed",
    changed.map((a) => `${a.agencyId}: ${a.changed.join(", ")}; ${date(a)}`),
  );
  section(
    "Schedule pack calendars",
    agencies.filter((a) => a.readsSchedules).map((a) => `${a.agencyId}: ${date(a)}`),
  );
  const expiring = agencies.filter((a) => a.expiry && !a.heldBack);
  const expiryRow = (a: AgencyRefresh) =>
    `${a.agencyId}: ${a.expiry}; ${date(a)}${a.readsSchedules ? " (schedule packs)" : ""}`;
  section(
    "Operator has not published a newer calendar",
    expiring.filter((a) => !a.changed.length && !a.pending).map(expiryRow),
  );
  section(
    "Feed changed, but its calendar still runs out",
    expiring.filter((a) => a.changed.length).map(expiryRow),
  );
  section(
    "Published feed not yet in effect, committed assets kept",
    agencies
      .filter((a) => a.pending)
      .map(
        (a) =>
          `${a.agencyId}: takes effect ${a.pending}; current ${date(a)}${a.expiry ? ` (${a.expiry})` : ""}`,
      ),
  );
  section(
    "Feed in effect, deferred to a later run, committed assets kept",
    agencies.filter((a) => a.deferred).map((a) => `${a.agencyId}: ${a.deferred}`),
  );
  section(
    "Read every few days, not due",
    agencies.filter((a) => a.nextRead).map((a) => `${a.agencyId}: next read ${a.nextRead}`),
  );
  section("Skipped; station data or a feed login needs --d1-config", needsD1 ?? []);
  section(
    "Smaller timetable accepted, map to check",
    agencies.filter((a) => a.cutAccepted).map((a) => `${a.agencyId}: accepted ${a.cutAccepted}`),
  );
  if (!changed.length) lines.push("No generated schedule asset changed.");
  const heldRow = (a: AgencyRefresh) => {
    const end = a.lastServiceDate
      ? `calendar ends ${a.lastServiceDate}`
      : "calendar end date unknown";
    return `${a.agencyId}: ${a.heldBack}; ${end}${a.expiry ? ` (${a.expiry})` : ""}`;
  };
  const held = agencies.filter((a) => a.heldBack);
  section(
    "ERROR: held back, needs action, committed assets unchanged",
    held.filter((a) => !a.tolerated).map(heldRow),
  );
  section(
    "WARNING: held back by the publisher's feed, committed assets unchanged",
    held.filter((a) => a.tolerated && !a.notReached).map(heldRow),
  );
  section(
    "WARNING: not reached before the run's deadline, queued for the next run",
    held.filter((a) => a.tolerated && a.notReached).map(heldRow),
  );
  if (noFeedRead) lines.push("ERROR: no attempted feed could be read; check this host's network.");
  return lines;
}

/** Nonzero when the run itself is at fault; the other agencies are still fit to publish. */
export function refreshExitCode({ agencies, noFeedRead }: ScheduleAssetRefresh): number {
  const problems = agencies.filter((a) => a.heldBack && !a.tolerated).map((a) => a.problem);
  return noFeedRead ||
    problems.includes("ours") ||
    problems.filter((problem) => problem === "rejected" || problem === "shrunk").length >=
      REFUSED_FEEDS_LIMIT
    ? HELD_BACK_EXIT
    : 0;
}

/** The agencies to list for a person: their own data stops an update, or their map needs a look. */
export function refreshAttention(
  { agencies, noFeedRead, needsD1 = [] }: ScheduleAssetRefresh,
  complete: boolean,
): AttentionReport {
  const listed = agencies.flatMap(({ agencyId, heldBack, tolerated, problem, cutAccepted }) =>
    heldBack && !tolerated && problem && problem !== "ours"
      ? [{ agencyId, problem }]
      : cutAccepted
        ? [{ agencyId, problem: "cut-accepted" as const }]
        : [],
  );
  return {
    section: "timetables",
    complete: complete && !noFeedRead,
    agencies: listed,
    unchecked: [
      ...needsD1,
      ...agencies
        .filter((a) => a.heldBack || a.nextRead || a.deferred || a.pending)
        .map((a) => a.agencyId)
        .filter((id) => !listed.some(({ agencyId }) => agencyId === id)),
    ],
  };
}

const USAGE =
  "Usage: bun scripts/refresh-schedule-assets.ts [--agency=<id>[,<id>]] [--deadline-minutes=<n>] [--d1-config=<path> --station-data=<dir> [--station-data-only] [--seed-missing] [--d1-budget=<writes>] [--d1-daily-cap=<writes>]] [--attention=<file>]";

async function main(args: readonly string[]): Promise<number> {
  let agencyIds: string[] | undefined;
  let configPath: string | undefined;
  let workDir: string | undefined;
  let stationDataOnly = false;
  let seedMissing = false;
  let maxWrites: number | undefined;
  let dailyCap: number | undefined;
  let deadlineMinutes: number | undefined;
  let attentionFile: string | undefined;
  for (const arg of args) {
    if (arg.startsWith("--agency=")) agencyIds = arg.slice(9).split(",");
    else if (arg.startsWith("--d1-config=")) configPath = resolve(arg.slice(12));
    else if (arg.startsWith("--station-data=")) workDir = resolve(arg.slice(15));
    else if (arg.startsWith("--attention=")) attentionFile = resolve(arg.slice(12));
    else if (arg === "--station-data-only") stationDataOnly = true;
    else if (arg === "--seed-missing") seedMissing = true;
    else if (/^--d1-budget=\d+$/.test(arg)) maxWrites = Number(arg.slice(12));
    else if (/^--d1-daily-cap=\d+$/.test(arg)) dailyCap = Number(arg.slice(15));
    else if (/^--deadline-minutes=\d+$/.test(arg)) deadlineMinutes = Number(arg.slice(19));
    else throw new Error(USAGE);
  }
  if (
    !configPath !== !workDir ||
    ((stationDataOnly || seedMissing || maxWrites !== undefined || dailyCap !== undefined) &&
      !workDir)
  )
    throw new Error(USAGE);
  const root = resolve(import.meta.dirname, "..");
  // A private cache, so a failed download can never fall back to an older archive.
  const cache = mkdtempSync(join(tmpdir(), "schedule-refresh-"));
  process.env.DATA_DIR = cache;
  if (configPath) useFeedLogins(remoteFeedLogins(configPath));
  const timings = createRefreshTimings();
  try {
    const result = await refreshScheduleAssets({
      root,
      timings,
      providers: allProviders(),
      agencyIds,
      stationDataOnly,
      sharesFeedLogins: configPath !== undefined,
      // Each workflow sets this below its timeout, leaving publishing its time.
      ...(deadlineMinutes === undefined ? {} : { deadline: Date.now() + deadlineMinutes * 60_000 }),
      ...(configPath && workDir
        ? {
            stationData: createRemoteStationDataRefresher({
              root,
              configPath,
              workDir,
              seedMissing,
              maxWrites,
              dailyCap,
              dailyWrites: () =>
                readD1RowsWrittenToday({
                  apiToken: process.env.CLOUDFLARE_API_TOKEN,
                  accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
                }),
            }),
          }
        : {}),
    });
    console.log([...formatRefreshSummary(result), ...timings.summary()].join("\n"));
    if (attentionFile)
      writeFileSync(
        attentionFile,
        JSON.stringify(refreshAttention(result, !stationDataOnly && !agencyIds)),
      );
    return refreshExitCode(result);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

// Exits explicitly: an abandoned download would otherwise hold the process open.
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
