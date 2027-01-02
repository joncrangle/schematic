/**
 * Station data for every agency with a static feed: the compiled stationIndex,
 * any seed-written manifest indexes, its regional interchange endpoints, and its
 * D1 rows, kept on one feed together.
 * A new feed is applied only once its service has started in the agency's time
 * zone, because realtime trip IDs and alert identities switch on that date.
 * Each run admits D1 writes up to its budget and defers the rest to a later run.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import * as Schema from "effect/Schema";
import type { AgencyProvider, Schematic } from "~/agencies/types";
import { SchematicSchema } from "~/agencies/types";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import {
  InterchangeDatasetSchema,
  type InterchangeDataset,
  type InterchangeHub,
} from "~/domain/map/Interchange";
import {
  localServiceDate,
  serviceExpiry,
  serviceWindow,
} from "~/infrastructure/gtfs/serviceExpiry";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import type { GtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import {
  reconcileSeedTopology,
  type SeedRow,
  type SeedStatement,
  type SeedSyncMeta,
  type SeedSyncStore,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { checkAgencyProvider } from "../check-agency";
import {
  compileRegionalInterchanges,
  compileStaticStationIndex,
  formatInterchangeArtifact,
  interchangeAgencyIds,
  readInterchangeRegions,
  type InterchangeRegion,
} from "../seed";
import {
  getAllAgencySeedConfigs,
  readSeededTables,
  seedAgencySqlite,
  type AgencySeedConfig,
  type SeedTableRows,
  TRANSIT_SEED_SCHEMA_STATEMENTS,
} from "./gtfs-seeder-core";
import { describeInterchangeLoss, keepLostHubs } from "./interchange-losses";
import { measureStage } from "./refresh-timings";
import {
  createRemoteSeedSyncStore,
  runWrangler,
  type RemoteSeedCommandRunner,
} from "./remote-seed-store";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import {
  assertNotCollapsed,
  compileManifestIndexes,
  hasCollapsed,
  writesManifestIndexes,
} from "./manifest-indexes";
import {
  compareLiveTrips,
  droppedStops,
  followCut,
  isLastingCut,
  lostRouteWeekdays,
  readLiveTrips,
  servedDigest,
  type CutEvidence,
  type ServiceCut,
  type Timetable,
} from "./service-cut";

/** True for agencies whose station data and D1 rows follow their static feed nightly. */
export function appliesStationDataOnRefresh(provider: AgencyProvider): boolean {
  return (provider.staticTopology.feeds?.length ?? 0) > 0;
}

export type StationDataDecision =
  | { readonly status: "current" }
  | {
      readonly status: "pending";
      readonly effective: string;
      /** YYYYMMDD end of the committed feed, which stays in use meanwhile. */
      readonly lastServiceDate?: string;
    }
  | {
      /** Over this run's D1 budget; committed assets stay and the next run takes it first. */
      readonly status: "deferred";
      readonly reason: string;
      /** YYYYMMDD end of the committed feed, which stays in use meanwhile. */
      readonly lastServiceDate?: string;
    }
  | {
      readonly status: "apply";
      /** Repository files apply() may rewrite. */
      readonly files: readonly string[];
      /** Resolves true when a repository file changed. */
      readonly apply: () => Promise<boolean>;
      /** Queues the D1 write once the regenerated files are kept. */
      readonly record: () => void;
    };

/** "shrunk" is a held-back smaller feed whose live trips each run compares. */
export type DueKind = "pending" | "waiting" | "behind" | "republished" | "shrunk";

export interface StationDataRefresher {
  readonly owns: (provider: AgencyProvider) => boolean;
  /**
   * Why this agency is due: main holds a pending feed whose first service day
   * has begun, which goes first, or a feed left waiting; or findDue found it.
   */
  readonly due?: (provider: AgencyProvider, now: number) => DueKind | false;
  /** Lets due() also find what main has not queued: a D1 behind main, or a feed republished since the nightly run. */
  readonly findDue?: (providers: readonly AgencyProvider[], now: number) => Promise<void>;
  /** True when main and D1 both already hold this feed. */
  readonly holds?: (agencyId: string, sourceHash: string) => Promise<boolean>;
  /** Reads the day's D1 usage once and logs it, so every run shows whether the read works. */
  readonly start?: () => Promise<void>;
  /** The day (YYYY-MM-DD) a feed read on a cadence is next due, or undefined to read it now. */
  readonly nextRead?: (provider: AgencyProvider, now: number) => Promise<string | undefined>;
  /** Queues an agency a run could not reach, so the next run, morning ones included, takes it. */
  readonly notReached?: (agencyId: string, now: number) => void;
  /** YYYYMMDD end of the committed feed, for the expiry warning of an agency held back. */
  readonly lastServiceDate?: (agencyId: string) => string | undefined;
  /** Records an unreadable publisher feed and returns whole days since the first such run. */
  readonly feedFailed?: (agencyId: string, now: number) => number;
  /** Records a feed that lost most of a station list, and returns whole days since the first such run. */
  feedCollapsed?(agencyId: string, now: number, cut?: ServiceCut): number;
  /** The day (YYYY-MM-DD) a much smaller timetable was accepted, until a person removes the record. */
  readonly cutAccepted?: (agencyId: string) => string | undefined;
  /** Clears the failure record once the publisher's feed reads again. */
  readonly feedRead?: (agencyId: string) => void;
  readonly prepare: (input: {
    readonly provider: AgencyProvider;
    readonly config: AgencySeedConfig;
    readonly archives: readonly Buffer[];
    readonly topology: GtfsTopology;
    readonly sourceHash: string;
    readonly now: number;
    /** A morning re-read: a feed not yet in effect, or that changes no rows, is left for the nightly run. */
    readonly republished?: boolean;
  }) => Promise<StationDataDecision>;
  /** Raises the admitted size of queued writes D1 outgrew during the run, within the same budget. */
  readonly finish?: (now: number) => Promise<void>;
}

/** One regenerated agency waiting for its files to reach main before D1 follows. */
export interface StationDataPlanEntry {
  readonly agencyId: string;
  readonly feedHash: string;
  readonly sqlitePath: string;
  /** Repository-relative files that must match HEAD before D1 is written. */
  readonly files: readonly string[];
  /** D1 writes admitted for this agency; the write refuses anything larger. */
  readonly estimatedWrites: number;
}

export const PLAN_FILE = "plan.jsonl";

/** D1 or its write budget keeps an agency back, not the agency's own data. */
export class RunFaultError extends Error {}

/** Repository record of the feed each agency's committed station data came from. */
export const STATION_DATA_CATALOG = "src/generated/station-data.json";

export interface StationDataCatalogEntry {
  /** Absent until the agency's station data is first regenerated. */
  readonly feedHash?: string;
  /** YYYYMMDD */
  readonly lastServiceDate?: string;
  /**
   * A published feed waiting for its first service day (YYYYMMDD), so a morning
   * run can apply it, with the D1 write the nightly run keeps room for.
   */
  readonly pending?: {
    readonly feedHash: string;
    readonly effective: string;
    readonly estimatedWrites?: number;
  };
  /** A feed in effect that a run deferred (since YYYY-MM-DD); the next run takes it first. */
  readonly waiting?: { readonly feedHash: string; readonly since: string; readonly runs: number };
  /** First run (YYYY-MM-DD) the publisher's feed could not be read, since it last could. */
  readonly failingSince?: string;
  /** First run (YYYY-MM-DD) that held back a feed which lost most of a station list. */
  readonly collapsedSince?: string;
  /** What that feed serves, and the days live trips agreed with it. */
  readonly cut?: ServiceCut;
  /**
   * Day (YYYY-MM-DD) such a feed was accepted without a person. The map may still draw service
   * that ended, so the agency stays listed until someone checks it and removes this.
   */
  readonly cutAccepted?: string;
  /** Day (YYYY-MM-DD) an archive read on a cadence was last applied. */
  readonly readOn?: string;
}

export function readStationDataCatalog(
  root: string,
): Readonly<Record<string, StationDataCatalogEntry>> {
  const path = join(root, STATION_DATA_CATALOG);
  return existsSync(path)
    ? (
        JSON.parse(readFileSync(path, "utf8")) as {
          agencies: Record<string, StationDataCatalogEntry>;
        }
      ).agencies
    : {};
}

function writeStationDataCatalogEntry(
  root: string,
  agencyId: string,
  entry: StationDataCatalogEntry,
) {
  const current = readStationDataCatalog(root);
  if (same(current[agencyId], entry)) return;
  const agencies: Record<string, StationDataCatalogEntry> = { ...current, [agencyId]: entry };
  if (!Object.keys(entry).length) delete agencies[agencyId];
  const sorted = Object.fromEntries(
    Object.entries(agencies).sort(([a], [b]) => a.localeCompare(b)),
  );
  mkdirSync(dirname(join(root, STATION_DATA_CATALOG)), { recursive: true });
  writeFileSync(
    join(root, STATION_DATA_CATALOG),
    `${JSON.stringify({ agencies: sorted }, null, 2)}\n`,
  );
}

/** Overnight trips belong to the previous service day until 03:00 local time. */
const SERVICE_DAY_CUTOFF_MS = 3 * 60 * 60_000;

/** The YYYYMMDD service day now falls in, in the agency's time zone. */
export function currentServiceDay(now: number, timeZone: string): string {
  return localServiceDate(now - SERVICE_DAY_CUTOFF_MS, timeZone);
}

/** One run's default D1 budget, and the largest single agency write; larger ones are manual. */
export const STATION_DATA_MAX_WRITES = 40_000;

/**
 * Workers Free allows the account 100,000 D1 row writes a UTC day across every
 * database. Runs admit writes only while the day's writes, manual seeds included,
 * stay under this cap with room left for notification writes. Workers Paid bills
 * by the month instead, so its workflows pass a higher cap that still bounds a day.
 */
export const STATION_DATA_DAILY_CAP = 80_000;
export const STATION_DATA_DAILY_RESERVE = 10_000;

/** What a run admits when it cannot read how much the account already wrote. */
export const STATION_DATA_FALLBACK_WRITES = 10_000;

/** An unreadable feed stops being tolerated after three weekly refreshes' worth of days. */
export const STATION_DATA_FEED_FAILURE_DAYS = 21;

/**
 * A feed that lost most of a station list is listed for a person from the third night.
 * Publishers often export part of a network for a night and then correct it.
 */
export const STATION_DATA_COLLAPSE_DAYS = 2;

/** A waiting feed is raised at once when the committed calendar ends this soon. */
export const CALENDAR_ENDING_DAYS = 3;

/**
 * Days between reads of an archive built from station boards. Boards list a
 * week, so each read overlaps the next and leaves nights to retry a failed one.
 */
export const BOARD_READ_DAYS = 4;

const readsStationBoards = (provider: AgencyProvider) =>
  (provider.staticTopology.feeds ?? []).some((feed) => feed.stationTimetables);

/** Archives built here from vendor documents, whose bytes can change without their network. */
const buildsArchive = (provider: AgencyProvider) =>
  (provider.staticTopology.feeds ?? []).some(
    (feed) =>
      feed.stationTimetables ||
      feed.zenbus ||
      feed.passio ||
      feed.tripspark ||
      feed.samsaraStations,
  );

/** The nightly run starts at 04:00 UTC, so a feed dated later may have missed it. */
const NIGHTLY_START_MS = 4 * 60 * 60_000;

/** From this UTC hour, runs also read the feeds whose server gives no date. */
const UNDATED_READ_HOUR = 10;

const PROBE_CONCURRENCY = 24;
const PROBE_TIMEOUT_MS = 15_000;

/** When a feed was last published by its Last-Modified header, or undefined when it can't be told. */
export async function readFeedDate(url: string, get: typeof fetch): Promise<number | undefined> {
  try {
    for (const method of ["HEAD", "GET"]) {
      const response = await get(url, { method, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      await response.body?.cancel();
      // Some servers answer only GET, whose headers arrive before the archive does.
      if (response.status === 405 && method === "HEAD") continue;
      const date = Date.parse(response.headers.get("last-modified") ?? "");
      return response.ok && Number.isFinite(date) ? date : undefined;
    }
  } catch {
    // An unreachable server is the nightly run's finding.
  }
  return undefined;
}

const DAY_MS = 86_400_000;
const isoDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const errorReason = (error: unknown) =>
  error instanceof RemoteCommandError
    ? error.reason
    : error instanceof Error
      ? error.message
      : String(error);

/** Agencies regenerated for the first time per run, so adoption spreads over several nights. */
export const STATION_DATA_MAX_FIRST_RUNS = 25;

/** Peers read per D1 query, which keeps each response a few megabytes. */
const PEER_READ_BATCH = 8;

export function readStationDataPlan(directory: string): StationDataPlanEntry[] {
  const path = join(directory, PLAN_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StationDataPlanEntry);
}

const isoDate = (id: string) => `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6)}`;
const same = (first: unknown, second: unknown) => JSON.stringify(first) === JSON.stringify(second);

function threeWay<T>(mine: T | undefined, base: T | undefined, theirs: T | undefined) {
  return same(base, theirs) ? mine : theirs;
}

/** One hub may hold several endpoints of one agency, so position is no identity. */
function keyedEndpoints(hub: InterchangeHub | undefined) {
  return new Map(
    (hub?.endpoints ?? []).map(
      (endpoint) =>
        [
          `${endpoint.agencyId}:${endpoint.stationId ?? endpoint.feedStopIds?.[0] ?? endpoint.stationName}`,
          endpoint,
        ] as const,
    ),
  );
}

function mergeHub(mine: InterchangeHub, base: InterchangeHub, theirs: InterchangeHub) {
  const [own, old, next] = [mine, base, theirs].map(keyedEndpoints);
  const keys = [...new Set([...next.keys(), ...own.keys()])];
  const endpoints = keys.flatMap((key) => {
    const endpoint = threeWay(own.get(key), old.get(key), next.get(key));
    return endpoint ? [endpoint] : [];
  });
  if (endpoints.length < 2) return theirs;
  const agencies = [
    ...new Set([
      ...Object.keys(theirs.badgeOffsets ?? {}),
      ...Object.keys(mine.badgeOffsets ?? {}),
    ]),
  ];
  const badgeOffsets = Object.fromEntries(
    agencies.flatMap((agency) => {
      const offset = threeWay(
        mine.badgeOffsets?.[agency],
        base.badgeOffsets?.[agency],
        theirs.badgeOffsets?.[agency],
      );
      return offset ? [[agency, offset] as const] : [];
    }),
  );
  const excludedPairs = threeWay(mine.excludedPairs, base.excludedPairs, theirs.excludedPairs);
  const badgeLabel = threeWay(mine.badgeLabel, base.badgeLabel, theirs.badgeLabel);
  return {
    id: theirs.id,
    endpoints,
    ...(excludedPairs ? { excludedPairs } : {}),
    ...(Object.keys(badgeOffsets).length ? { badgeOffsets } : {}),
    ...(badgeLabel ? { badgeLabel } : {}),
  } satisfies InterchangeHub;
}

/**
 * Applies to the committed hubs only what differs between two compiles that
 * share every input except one agency's feed, so other agencies' drift stays out.
 */
export function mergeInterchangeChanges(
  committed: InterchangeDataset,
  before: InterchangeDataset,
  after: InterchangeDataset,
): InterchangeDataset {
  const old = new Map(before.map((hub) => [hub.id, hub]));
  const next = new Map(after.map((hub) => [hub.id, hub]));
  const merged = new Map<string, InterchangeHub>();
  for (const hub of committed) {
    const base = old.get(hub.id);
    const theirs = next.get(hub.id);
    if (same(base, theirs)) merged.set(hub.id, hub);
    else if (theirs) merged.set(hub.id, base ? mergeHub(hub, base, theirs) : theirs);
  }
  const result = [...merged.values()];
  after.forEach((hub, index) => {
    if (merged.has(hub.id) || same(old.get(hub.id), hub)) return;
    // Place a new hub after its predecessor in the compiled order.
    const predecessor = after
      .slice(0, index)
      .reverse()
      .find((candidate) => merged.has(candidate.id));
    const at = predecessor ? result.findIndex((item) => item.id === predecessor.id) + 1 : 0;
    result.splice(at, 0, hub);
    merged.set(hub.id, hub);
  });
  return Schema.decodeUnknownSync(InterchangeDatasetSchema)(result);
}

function mentionsAgency(region: InterchangeRegion, agencyId: string) {
  return interchangeAgencyIds(region.previous, region.overrides).includes(agencyId);
}

/** A station whose platforms all left the feed stays listed, so only served ones count. */
const servedStations = (schematic: Schematic) =>
  (schematic.stationIndex ?? []).filter((station) => station.platformIds.length > 0).length;

/** Feed metadata, service days and the hash stamps say nothing about the network. */
const changesNetwork = (statement: SeedStatement) =>
  !/^(?:INSERT INTO|DELETE FROM) (?:feed_metadata|route_service_days|seed_topology_meta|topology_meta) /.test(
    statement.sql,
  );

const hasStationTables = (tables: readonly SeedTableRows[]) =>
  ["stops", "routes"].every((name) =>
    tables.some((table) => table.table === name && table.rows.length > 0),
  );

/** Interchanges read only these tables, so other changes leave them as compiled. */
const touchesStationTables = (statements: readonly SeedStatement[]) =>
  statements.some((statement) =>
    /^(?:INSERT INTO|DELETE FROM) (?:routes|stops) /.test(statement.sql),
  );

export type StationDataStore = SeedSyncStore & {
  readonly readFeedHashes?: () => Promise<ReadonlyMap<string, string>>;
  readonly readServiceDayAgencies?: () => Promise<ReadonlySet<string>>;
  readonly readMetaForAgencies?: (
    agencyIds?: readonly string[],
  ) => Promise<ReadonlyMap<string, SeedSyncMeta>>;
  readonly readTableForAgencies?: (
    table: string,
    agencyIds: readonly string[],
  ) => Promise<SeedRow[]>;
  readonly estimateWrites?: (statements: readonly SeedStatement[]) => number;
};

/** The statements a write would submit now, without submitting them. */
export async function planSeedWrite(input: {
  readonly store: SeedSyncStore;
  readonly agencyId: string;
  readonly tables: readonly SeedTableRows[];
  readonly feedHash: string;
  /** What D1 has applied, when already read. */
  readonly meta?: SeedSyncMeta | null;
}): Promise<readonly SeedStatement[]> {
  let planned: readonly SeedStatement[] = [];
  await reconcileSeedTopology({
    agencyId: input.agencyId,
    topology: seedTopology(input.tables),
    feedHash: input.feedHash,
    meta: input.meta,
    store: { ...input.store, commit: async (statements) => void (planned = statements) },
    recordFeedHash: true,
  });
  return planned;
}

export const seedTopology = (tables: readonly SeedTableRows[]) =>
  Object.fromEntries(tables.map(({ table, rows }) => [table, rows as SeedRow[]])) as Parameters<
    typeof reconcileSeedTopology
  >[0]["topology"];

async function projectToSqlite(
  config: AgencySeedConfig,
  archives: readonly Buffer[],
  sqlitePath: string,
  topology: GtfsTopology,
) {
  await seedAgencySqlite(config, archives, sqlitePath, topology);
  return readSeededTables(sqlitePath, config.id);
}

/** The D1 stations an interchange region needs before it can compile. */
function regionAgencies(region: InterchangeRegion, configs: readonly AgencySeedConfig[]) {
  return [
    ...interchangeAgencyIds(region.previous, region.overrides),
    ...configs
      .filter((config) => dirname(config.scopePath) === region.path)
      .map((config) => config.id),
  ];
}

/**
 * Drops from every hub the stops an agency no longer has. A place left without stops stays only
 * if the map draws it, and a hub left with one agency goes.
 */
function dropRemovedStops(
  hubs: InterchangeDataset,
  agencyId: string,
  stopIds: ReadonlySet<string>,
  onDropped: (hub: InterchangeHub, stopIds: readonly string[]) => void,
): InterchangeDataset {
  return hubs.flatMap((hub) => {
    const gone = hub.endpoints.flatMap((endpoint) =>
      endpoint.agencyId === agencyId
        ? (endpoint.feedStopIds ?? []).filter((id) => !stopIds.has(id))
        : [],
    );
    if (!gone.length) return [hub];
    onDropped(hub, gone);
    const endpoints = hub.endpoints.flatMap((endpoint) => {
      if (endpoint.agencyId !== agencyId || !endpoint.feedStopIds) return [endpoint];
      const { feedStopIds, ...place } = endpoint;
      const kept = feedStopIds.filter((id) => stopIds.has(id));
      if (kept.length) return [{ ...endpoint, feedStopIds: kept }];
      return endpoint.stationId ? [place] : [];
    });
    const agencies = new Set(endpoints.map((endpoint) => endpoint.agencyId));
    return agencies.size < 2 ? [] : [{ ...hub, endpoints }];
  });
}

/**
 * Writes to the committed regional artifacts only what one agency's new
 * stations change. Both compiles see every region, since overrides and
 * exclusions in one region shape hubs another owns. Every region whose
 * compiled hubs change is written, so a hub can move owner. Peers are read
 * only for the home region and regions that name this agency, so a first hub
 * with an agency in any other region waits for a full interchange reseed.
 * Returns the regions written.
 */
export async function updateAgencyInterchanges(input: {
  readonly agencyId: string;
  /** Region directory of the agency, such as ca/on. */
  readonly homeRegion: string;
  /** Every regional artifact, as committed. */
  readonly regions: readonly InterchangeRegion[];
  readonly configs: readonly AgencySeedConfig[];
  /** Stored stations by agency, including this agency's before its new feed. */
  readonly readPeers: (
    agencyIds: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly SeedTableRows[]>>;
  /** This agency's stations from its new feed. */
  readonly tables: readonly SeedTableRows[];
  /** This agency's regenerated schematic. */
  readonly schematic?: Schematic;
  readonly log: Pick<Console, "log" | "warn">;
}): Promise<readonly string[]> {
  const { agencyId, regions, configs, log } = input;
  let involved = regions.filter(
    (region) => region.path === input.homeRegion || mentionsAgency(region, agencyId),
  );
  for (;;) {
    const applied = await input.readPeers(
      [...new Set(involved.flatMap((region) => regionAgencies(region, configs)))].sort(),
    );
    const after = new Map(applied).set(agencyId, input.tables);
    const compile = (
      tablesByAgency: ReadonlyMap<string, readonly SeedTableRows[]>,
      schematic?: Schematic,
    ) =>
      compileRegionalInterchanges({
        regions,
        tablesByAgency,
        configs,
        onSkippedRegion: () => {},
        ...(schematic ? { schematics: new Map([[agencyId, schematic]]) } : {}),
      });
    const old = compile(applied);
    const next = compile(after, input.schematic);
    // Both compiles read the same peers, so a region whose hubs differ differs
    // through this agency, even one that never held it: a hub this agency
    // leaves can pass to a peer whose first endpoint lies in another region.
    const reached = regions.filter(
      (region) =>
        involved.includes(region) ||
        !same(old.hubsByRegion.get(region.path) ?? [], next.hubsByRegion.get(region.path) ?? []),
    );
    // A region reached this way needs its own peers before it is compiled for writing.
    if (reached.length > involved.length) {
      involved = reached;
      continue;
    }
    const complete = new Set(next.completeRegions.map((region) => region.path));
    const incomplete = involved.filter((region) => !complete.has(region.path));
    // Writing only some regions could drop a hub that moved between them.
    if (incomplete.length) {
      log.warn(
        `[station-data:${agencyId}] ${incomplete.map((region) => region.path).join(", ")} lack a peer agency in D1; new connections wait`,
      );
    }
    const committed = new Map(regions.map((region) => [region.path, region.previous]));
    let merged = new Map(
      involved.map((region) => [
        region.path,
        incomplete.length
          ? region.previous
          : mergeInterchangeChanges(
              region.previous,
              old.hubsByRegion.get(region.path) ?? [],
              next.hubsByRegion.get(region.path) ?? [],
            ),
      ]),
    );
    const losses = incomplete.length
      ? []
      : next.findLosses(
          involved.flatMap((region) => region.previous),
          [...new Map([...committed, ...merged]).values()].flat(),
        );
    // A scheduled run has nobody to ask, so it keeps what was committed and says so.
    if (losses.length) {
      for (const loss of losses)
        log.warn(
          `[station-data:${agencyId}] Kept a committed connection the new data drops: ${describeInterchangeLoss(loss)}`,
        );
      merged = new Map(keepLostHubs(merged, committed, losses));
    }
    const stopIds = new Set(
      (input.tables.find(({ table }) => table === "stops")?.rows ?? []).map((row) =>
        String(row.id),
      ),
    );
    const written: string[] = [];
    for (const region of involved) {
      // A hub kept as committed can still list stops this feed removes.
      const kept = merged.get(region.path)!;
      // Without stations the feed says nothing about which stops are gone.
      const hubs = hasStationTables(input.tables)
        ? dropRemovedStops(kept, agencyId, stopIds, (hub, gone) =>
            log.warn(
              `[station-data:${agencyId}] Dropped stops the new feed no longer has from hub ${hub.id}: ${gone.join(", ")}`,
            ),
          )
        : kept;
      if (same(hubs, region.previous)) continue;
      writeFileSync(region.artifactPath, formatInterchangeArtifact(hubs));
      log.log(`[station-data:${agencyId}] Updated interchanges in ${region.path}`);
      written.push(region.path);
    }
    return written;
  }
}

/** The refresher a scheduled run uses: one store, so the schema is read once and must be complete. */
export function createRemoteStationDataRefresher({
  configPath,
  commandRunner = runWrangler,
  ...options
}: Omit<Parameters<typeof createStationDataRefresher>[0], "store"> & {
  readonly configPath: string;
  readonly commandRunner?: RemoteSeedCommandRunner;
}): StationDataRefresher {
  const store = createRemoteSeedSyncStore({
    bindingName: TRANSIT_BINDING_NAME,
    schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
    configPath,
    requiresTopology: true,
    commandRunner: (args) => measureStage("D1 reads", () => commandRunner(args)),
  });
  return createStationDataRefresher({ ...options, store: () => store });
}

/** Station data refreshed against remote D1, which holds every peer agency's stations. */
export function createStationDataRefresher(options: {
  readonly root: string;
  readonly store: () => StationDataStore;
  /** Private directory for the SQLite projections and the D1 plan. */
  readonly workDir: string;
  /** This run's D1 write ceiling across every agency. */
  readonly maxWrites?: number;
  /** Writes the account's D1 databases may reach in a UTC day before runs stop admitting more. */
  readonly dailyCap?: number;
  /** Rows the account's D1 databases have written this UTC day. */
  readonly dailyWrites?: () => Promise<number>;
  readonly maxFirstRuns?: number;
  /** Seeds registered agencies D1 has never stored, within the same write limits. */
  readonly seedMissing?: boolean;
  /** Reads vendor rosters and live trips. */
  readonly fetch?: typeof fetch;
  /** The time a live feed's own is compared with; a run's start can be an hour earlier. */
  readonly clock?: () => number;
  /** Writes the SQLite projection D1 will receive and returns its rows. */
  readonly project?: (
    config: AgencySeedConfig,
    archives: readonly Buffer[],
    sqlitePath: string,
    topology: GtfsTopology,
  ) => Promise<readonly SeedTableRows[]>;
  /** Reads a queued agency's projection back. */
  readonly readTables?: typeof readSeededTables;
  readonly log?: Pick<Console, "log" | "warn">;
}): StationDataRefresher {
  const log = options.log ?? console;
  const maxFirstRuns = options.maxFirstRuns ?? STATION_DATA_MAX_FIRST_RUNS;
  const catalog = () => readStationDataCatalog(options.root);
  const record = (agencyId: string, entry: StationDataCatalogEntry) =>
    writeStationDataCatalogEntry(options.root, agencyId, entry);
  let admittedWrites = 0;
  let firstRuns = 0;
  // Read once per run: D1 is written only after every agency is prepared.
  let appliedHashes: ReadonlyMap<string, string> | null | undefined;
  let serviceDayAgencies: Promise<ReadonlySet<string> | null> | undefined;
  let sharedMetas: Promise<ReadonlyMap<string, SeedSyncMeta> | undefined> | undefined;
  const queuedWrites: { entry: StationDataPlanEntry; meta: SeedSyncMeta | null }[] = [];
  let budget: Promise<number> | undefined;
  const peerTables = new Map<string, readonly SeedTableRows[] | null>();

  const found = new Map<string, "behind" | "republished">();

  const loadHashes = async (store: StationDataStore) => {
    if (appliedHashes === undefined)
      appliedHashes = store.readFeedHashes
        ? await store
            .readFeedHashes()
            // One retry: a single Wrangler failure must not hold back every agency.
            .catch(() => store.readFeedHashes!())
            .catch((error: unknown) => {
              log.warn(
                `[station-data] Applied feed hashes could not be read at once (${errorReason(error)}); reading each agency's`,
              );
              return null;
            })
        : null;
    return appliedHashes;
  };

  /**
   * Every agency's applied hashes, read once; undefined when each agency's must be read.
   * A manual seed can outdate them mid-run, so every decision but a queued write confirms them, and finish() rechecks
   * every queued write. The D1 step reads them afresh before it writes.
   */
  const loadMetas = (store: StationDataStore) =>
    (sharedMetas ??= (async () => {
      if (!store.readMetaForAgencies) return undefined;
      try {
        return await store.readMetaForAgencies().catch(() => store.readMetaForAgencies!());
      } catch (error) {
        log.warn(
          `[station-data] Applied table hashes could not be read at once (${errorReason(error)}); reading each agency's`,
        );
        return undefined;
      }
    })());

  /** D1's feed hash: undefined when unrecorded, null when the agency was never stored. */
  const appliedHash = async (store: StationDataStore, agencyId: string) => {
    const hashes = await loadHashes(store);
    const hash = hashes ? hashes.get(agencyId) : (await store.readMeta(agencyId))?.feedHash;
    if (hash !== undefined || (await store.hasTopology(agencyId))) return hash;
    if (!options.seedMissing)
      throw new RunFaultError("no stored topology; seed this agency manually first");
    return null;
  };

  /** Whether D1 took this agency's feed before it stored service days. */
  const lacksServiceDays = async (store: StationDataStore, agencyId: string) => {
    if (!store.readServiceDayAgencies) return false;
    serviceDayAgencies ??= store.readServiceDayAgencies().catch((error: unknown) => {
      log.warn(
        `[station-data] Stored service days could not be read (${errorReason(error)}); a later run adds the missing ones`,
      );
      return null;
    });
    const stored = await serviceDayAgencies;
    return stored !== null && !stored.has(agencyId);
  };

  /**
   * Estimated writes of other agencies' pending feeds in effect by today's UTC
   * date, kept for them so no run spends what a due feed needs.
   */
  const reservedForPending = (agencyId: string, now: number) => {
    const today = isoDay(now).replaceAll("-", "");
    return Object.entries(catalog()).reduce(
      (total, [id, entry]) =>
        total +
        (id !== agencyId && entry.pending && entry.pending.effective <= today
          ? (entry.pending.estimatedWrites ?? 0)
          : 0),
      0,
    );
  };

  /** Writes this run may make in all, read once from the day's usage. */
  const runLimit = () =>
    (budget ??= (async () => {
      const ceiling = options.maxWrites ?? STATION_DATA_MAX_WRITES;
      if (!options.dailyWrites) return ceiling;
      let used: number;
      try {
        used = await options.dailyWrites();
      } catch (error) {
        const limit = Math.min(ceiling, STATION_DATA_FALLBACK_WRITES);
        log.warn(
          `[station-data] D1 usage read: FAILED (${errorReason(error)}), budget ${limit} (fail-closed fallback)`,
        );
        return limit;
      }
      const limit = Math.max(
        0,
        Math.min(
          ceiling,
          (options.dailyCap ?? STATION_DATA_DAILY_CAP) - STATION_DATA_DAILY_RESERVE - used,
        ),
      );
      log.log(
        `[station-data] D1 usage read: ok, ${used} rows written (today UTC), budget ${limit}`,
      );
      return limit;
    })());

  const readPeers = async (store: StationDataStore, agencyIds: readonly string[]) => {
    const missing = agencyIds.filter((id) => !peerTables.has(id));
    for (let index = 0; index < missing.length; index += PEER_READ_BATCH) {
      const batch = missing.slice(index, index + PEER_READ_BATCH);
      const byTable = await Promise.all(
        (["routes", "stops"] as const).map(async (table) => {
          const rows = store.readTableForAgencies
            ? await store.readTableForAgencies(table, batch)
            : (await Promise.all(batch.map((id) => store.readTable(table, id)))).flat();
          return { table, rows };
        }),
      );
      for (const agencyId of batch) {
        const tables = byTable.map(({ table, rows }) => ({
          table,
          rows: rows.filter((row) => row.agency_id === agencyId),
        }));
        peerTables.set(agencyId, hasStationTables(tables) ? tables : null);
      }
    }
    return new Map(
      agencyIds.flatMap((id) => {
        const tables = peerTables.get(id);
        return tables ? [[id, tables] as const] : [];
      }),
    );
  };

  const removeProjection = (sqlitePath: string) => {
    for (const suffix of ["", "-shm", "-wal"]) rmSync(`${sqlitePath}${suffix}`, { force: true });
  };

  return {
    owns: appliesStationDataOnRefresh,
    nextRead: async (provider, now) => {
      const entry = catalog()[provider.manifest.id];
      if (!readsStationBoards(provider) || !entry?.readOn || entry.waiting || entry.failingSince)
        return undefined;
      const next = isoDay(Date.parse(entry.readOn) + BOARD_READ_DAYS * DAY_MS);
      if (isoDay(now) >= next) return undefined;
      // A failed D1 write is repaired by the next night's read, not the next due one.
      const applied = await appliedHash(options.store(), provider.manifest.id).catch(() => null);
      return applied === entry.feedHash ? next : undefined;
    },
    start: async () => void (await runLimit()),
    due: (provider, now) => {
      const entry = catalog()[provider.manifest.id];
      if (
        entry?.pending &&
        entry.pending.effective <= currentServiceDay(now, provider.manifest.timezone)
      )
        return "pending";
      if (entry?.waiting) return "waiting";
      if (entry?.collapsedSince) return "shrunk";
      return found.get(provider.manifest.id) ?? false;
    },
    findDue: async (providers, now) => {
      const hashes = await loadHashes(options.store());
      const entries = catalog();
      const dayStart = Math.floor((now - NIGHTLY_START_MS) / DAY_MS) * DAY_MS;
      const nightlyStart = dayStart + NIGHTLY_START_MS;
      const readsUndated = new Date(now).getUTCHours() >= UNDATED_READ_HOUR;
      const get = options.fetch ?? fetch;
      const dates = new Map<string, Promise<number | undefined>>();
      const dateOf = (url: string) => {
        if (!dates.has(url)) dates.set(url, readFeedDate(url, get));
        return dates.get(url)!;
      };
      const queue = providers.filter((provider) => {
        const { id } = provider.manifest;
        const committed = entries[id]?.feedHash;
        const applied = hashes?.get(id);
        // As after a skipped deploy or a failed D1 write, which nothing on main records.
        if (committed && applied && applied !== committed) found.set(id, "behind");
        return !found.has(id) && committed && !buildsArchive(provider);
      });
      const check = async (provider: AgencyProvider) => {
        const published = await Promise.all(
          (provider.staticTopology.feeds ?? []).map((feed) =>
            // A key is sent only by the downloader.
            feed.auth ? undefined : dateOf(feed.url),
          ),
        );
        if (published.some((date) => (date === undefined ? readsUndated : date >= nightlyStart)))
          found.set(provider.manifest.id, "republished");
      };
      let next = 0;
      await Promise.all(
        Array.from({ length: PROBE_CONCURRENCY }, async () => {
          while (next < queue.length) await check(queue[next++]!);
        }),
      );
      const count = (kind: string) => [...found.values()].filter((value) => value === kind).length;
      log.log(
        `[station-data] D1 behind main: ${count("behind")} agencies; feeds to re-read since the nightly run: ${count("republished")}`,
      );
    },
    holds: async (agencyId, sourceHash) =>
      catalog()[agencyId]?.feedHash === sourceHash &&
      (await appliedHash(options.store(), agencyId)) === sourceHash,
    notReached: (agencyId, now) => {
      const entry = catalog()[agencyId] ?? {};
      // No feed was read, so the run count waits for one that is.
      record(agencyId, {
        ...entry,
        waiting: entry.waiting ?? { feedHash: "", since: isoDay(now), runs: 0 },
      });
    },
    lastServiceDate: (agencyId) => catalog()[agencyId]?.lastServiceDate,
    feedFailed: (agencyId, now) => {
      const entry = catalog()[agencyId] ?? {};
      const since = entry.failingSince ?? isoDay(now);
      record(agencyId, { ...entry, failingSince: since });
      return Math.floor((Date.parse(isoDay(now)) - Date.parse(since)) / DAY_MS);
    },
    cutAccepted: (agencyId) => catalog()[agencyId]?.cutAccepted,
    feedCollapsed: (agencyId, now, cut) => {
      const { cut: _previous, ...entry } = catalog()[agencyId] ?? {};
      const since = entry.collapsedSince ?? isoDay(now);
      record(agencyId, { ...entry, collapsedSince: since, ...(cut ? { cut } : {}) });
      return Math.floor((Date.parse(isoDay(now)) - Date.parse(since)) / DAY_MS);
    },
    feedRead: (agencyId) => {
      const entry = catalog()[agencyId];
      if (!entry?.failingSince) return;
      const { failingSince: _cleared, ...rest } = entry;
      record(agencyId, rest);
    },
    prepare: async ({ provider, config, archives, topology, sourceHash, now, republished }) => {
      const store = options.store();
      const applied = await appliedHash(store, config.id);
      const committed = catalog()[config.id];
      const { pending, waiting, collapsedSince, cut, ...settled } = committed ?? {};
      // Kept while a feed waits unjudged. Once it is, its digest decides whether the count goes on.
      const unjudged = {
        ...(collapsedSince ? { collapsedSince } : {}),
        ...(cut ? { cut } : {}),
      };
      const agencyDir = resolve(options.root, "src/agencies", config.scopePath);
      const schematicPath = join(agencyDir, "schematic.json");
      const manifestPath = join(agencyDir, "manifest.json");
      const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      /** The manifest with its indexes on this feed, or undefined when it already is. */
      const compileManifest = async () => {
        if (!writesManifestIndexes(provider)) return undefined;
        return measureStage("publishing", readManifestIndexes);
      };
      const readManifestIndexes = async () => {
        const source = readFileSync(manifestPath, "utf8");
        const compiled = await compileManifestIndexes({
          provider,
          config,
          archives,
          source,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        for (const { name, ...size } of compiled.sizes)
          assertNotCollapsed({ name: `manifest index ${name}`, ...size });
        return compiled.source === source ? undefined : compiled.source;
      };
      /** The checks agency:check runs, on the files as regenerated. */
      const validate = () => {
        if (!existsSync(manifestPath)) return;
        const schematic = read(schematicPath);
        const { issues } = checkAgencyProvider(
          createAgencyProvider({
            manifest: JSON.parse(read(manifestPath)),
            ...(schematic ? { schematic: JSON.parse(schematic) } : {}),
          }),
        );
        if (issues.length)
          throw new Error(issues.map(({ check, detail }) => `${check}: ${detail}`).join("; "));
      };
      /** The record of a much smaller network after this run's live trips, and whether it lasts. */
      const followSmallerNetwork = async (before: Schematic, after: Schematic) => {
        const today = localServiceDate(now, provider.manifest.timezone);
        const published = topology as unknown as Timetable;
        const compare = async (): Promise<{ evidence: CutEvidence; stored?: Timetable }> => {
          const none = (reason: Extract<CutEvidence, { verdict: "none" }>["reason"]) => ({
            evidence: { verdict: "none", reason } as const,
          });
          if (!collapsedSince) return none("first-seen");
          // Trips D1 holds from another feed can't show what this one lost.
          if (!applied || applied !== committed?.feedHash) return none("stored-timetable-differs");
          const live = await readLiveTrips(provider, options.clock ?? Date.now, options.fetch);
          if (typeof live === "string") return none(live);
          const [trips, routes, days] = await Promise.all(
            ["route_direction_trips", "routes", "route_service_days"].map((table) =>
              store.readTable(table, config.id),
            ),
          );
          const stored = {
            route_direction_trips: trips!,
            routes: routes!,
            route_service_days: days!,
          };
          const dropped = droppedStops(before, after);
          return { stored, evidence: compareLiveTrips(live, stored, published, dropped, today) };
        };
        const { evidence, stored } = await compare();
        const next = followCut(cut, servedDigest(after, published), evidence, today, now);
        log.log(
          `[station-data:${config.id}] Smaller network since ${isoDate(next.since)}; live trips now: ${evidence.verdict} (${evidence.reason}); days agreed: ${next.agreed.length}`,
        );
        const isLasting =
          stored !== undefined &&
          isLastingCut(next, evidence, lostRouteWeekdays(stored, published, today), today, now);
        return { cut: next, isLasting };
      };
      const isSettled = applied === sourceHash && committed?.feedHash === sourceHash;
      // Only D1 changes, and a few agencies a run keep it short.
      const addsServiceDays =
        isSettled && firstRuns < maxFirstRuns && (await lacksServiceDays(store, config.id));
      if (isSettled && !addsServiceDays) {
        // The publisher went back to the applied feed.
        if (pending || waiting)
          record(config.id, { ...settled, ...(collapsedSince ? { collapsedSince } : {}) });
        // A vendor roster can change while the static feed does not.
        const manifest = await compileManifest();
        // Cleared only now: the roster may be what collapsed.
        if (collapsedSince) record(config.id, settled);
        if (manifest === undefined) return { status: "current" };
        return {
          status: "apply",
          files: [manifestPath],
          apply: async () => {
            writeFileSync(manifestPath, manifest);
            validate();
            return true;
          },
          record: () => {},
        };
      }
      mkdirSync(options.workDir, { recursive: true });
      const sqlitePath = join(options.workDir, `${config.id}.db`);
      const plan = async () => {
        const tables = await (options.project ?? projectToSqlite)(
          config,
          archives,
          sqlitePath,
          topology,
        );
        const shared = await loadMetas(store);
        // An agency missing from the shared read is new to D1, or the reply was short.
        const meta = shared?.get(config.id) ?? (await store.readMeta(config.id));
        return { tables, isShared: shared !== undefined, ...(await planFrom(tables, meta)) };
      };
      const planFrom = async (tables: readonly SeedTableRows[], meta: SeedSyncMeta | null) => {
        const statements = await planSeedWrite({
          store,
          agencyId: config.id,
          tables,
          feedHash: sourceHash,
          meta,
        });
        return {
          meta,
          statements,
          estimatedWrites: store.estimateWrites?.(statements) ?? statements.length,
        };
      };

      /** Plans again when the agency's own hashes differ from the shared read's. */
      const confirm = async (planned: Awaited<ReturnType<typeof plan>>) => {
        if (!planned.isShared) return planned;
        const meta = await store.readMeta(config.id);
        return same(meta, planned.meta)
          ? planned
          : { ...planned, ...(await planFrom(planned.tables, meta)) };
      };

      // A feed without service dates, such as one built from a vendor API, is always in effect.
      const window = await serviceWindow(archives, config);
      // With nothing stored there is no feed in use to wait beside.
      if (
        applied !== null &&
        !addsServiceDays &&
        window &&
        window.from > currentServiceDay(now, provider.manifest.timezone)
      ) {
        // The feed main holds can no longer be downloaded, so a lagging D1 needs a person.
        if (committed?.feedHash && applied !== committed.feedHash)
          throw new RunFaultError(
            `D1 is not on the committed feed and the published feed takes effect ${isoDate(window.from)}; run bun scripts/seed.ts --agency=${config.id} --db=remote`,
          );
        if (republished)
          return {
            status: "pending",
            effective: isoDate(window.from),
            ...(committed?.lastServiceDate ? { lastServiceDate: committed.lastServiceDate } : {}),
          };
        const estimatedWrites =
          pending?.feedHash === sourceHash && pending.estimatedWrites !== undefined
            ? pending.estimatedWrites
            : (await confirm(await plan())).estimatedWrites;
        removeProjection(sqlitePath);
        record(config.id, {
          ...settled,
          // The feed in use is unchanged, and may be the one that collapsed.
          ...unjudged,
          pending: { feedHash: sourceHash, effective: window.from, estimatedWrites },
        });
        return {
          status: "pending",
          effective: isoDate(window.from),
          ...(committed?.lastServiceDate ? { lastServiceDate: committed.lastServiceDate } : {}),
        };
      }
      // D1 already holds this feed; only the committed station data catches up.
      if (!committed?.feedHash && applied === sourceHash && firstRuns >= maxFirstRuns) {
        log.log(
          `[station-data:${config.id}] First regeneration waits; ${maxFirstRuns} agencies take theirs per run`,
        );
        return { status: "current" };
      }

      const manifest = await compileManifest();
      let planned = await plan();
      // Boards list other departures every hour, and publishers re-zip the same
      // timetable daily; only a changed network is worth a deploy.
      const leavesNetwork = () =>
        !addsServiceDays &&
        (buildsArchive(provider) || republished) &&
        committed?.feedHash === applied &&
        manifest === undefined &&
        !planned.statements.some((statement) => changesNetwork(statement));
      const largestWrite = Math.max(STATION_DATA_MAX_WRITES, options.maxWrites ?? 0);
      const reserved = reservedForPending(config.id, now);
      const available = (await runLimit()) - admittedWrites - reserved;
      // finish() rechecks only queued writes, so a skip or refusal confirms the shared hashes.
      if (leavesNetwork() || planned.estimatedWrites > Math.min(largestWrite, available))
        planned = await confirm(planned);
      if (leavesNetwork()) {
        removeProjection(sqlitePath);
        if (waiting || collapsedSince) record(config.id, settled);
        return { status: "current" };
      }
      const { tables, statements, estimatedWrites } = planned;
      if (estimatedWrites > largestWrite)
        throw new RunFaultError(
          `D1 write of ${estimatedWrites} rows and index entries exceeds the per-run ceiling of ${largestWrite}; run bun scripts/seed.ts --agency=${config.id} --db=remote once the feed has taken effect`,
        );
      if (estimatedWrites > available) {
        removeProjection(sqlitePath);
        const reason = `D1 write of ${estimatedWrites} rows and index entries does not fit this run's remaining ${Math.max(0, available)}${reserved ? ` (${reserved} kept for pending feeds due today)` : ""}`;
        // Carried across feed changes: a publisher that re-zips daily must still escalate.
        const since = waiting?.since ?? isoDay(now);
        const runs = (waiting?.runs ?? 0) + 1;
        const days = Math.floor((Date.parse(isoDay(now)) - Date.parse(since)) / DAY_MS);
        record(config.id, {
          ...settled,
          ...unjudged,
          ...(pending ? { pending } : {}),
          waiting: { feedHash: sourceHash, since, runs },
        });
        const expiry = serviceExpiry(committed?.lastServiceDate, now);
        if (runs > 1 || days >= 1 || (expiry && expiry.daysLeft <= CALENDAR_ENDING_DAYS))
          throw new RunFaultError(
            `${reason}, deferred ${runs} runs since ${since}${expiry ? ` while the committed calendar ends ${expiry.lastServiceDate}` : ""}; leave D1 writes for it or run bun scripts/seed.ts --agency=${config.id} --db=remote`,
          );
        return {
          status: "deferred",
          reason,
          ...(committed?.lastServiceDate ? { lastServiceDate: committed.lastServiceDate } : {}),
        };
      }
      admittedWrites += estimatedWrites;
      if (!committed?.feedHash || addsServiceDays) firstRuns++;

      const configs = getAllAgencySeedConfigs();
      const regions = readInterchangeRegions(configs, options.root);
      // A hub can move between any two regions, so each artifact may change.
      const files = [
        join(options.root, STATION_DATA_CATALOG),
        ...(provider.schematic ? [schematicPath] : []),
        ...(manifest === undefined ? [] : [manifestPath]),
        ...regions.map((region) => region.artifactPath),
      ];
      return {
        status: "apply",
        files,
        apply: async () => {
          const before = files.map(read);
          const schematicBefore = read(schematicPath);
          record(config.id, {
            feedHash: sourceHash,
            ...(window ? { lastServiceDate: window.to } : {}),
            ...(readsStationBoards(provider) ? { readOn: isoDay(now) } : {}),
            ...(committed?.cutAccepted ? { cutAccepted: committed.cutAccepted } : {}),
          });
          if (manifest !== undefined) writeFileSync(manifestPath, manifest);
          // Main was regenerated from this very feed, so only D1 has to catch up.
          if (committed?.feedHash === sourceHash && manifest === undefined)
            return files.some((file, index) => read(file) !== before[index]);
          await compileStaticStationIndex(config, archives, {
            topology,
            schematicPath,
            readPreviousStops: async () => {
              // Stops of an older feed can't show what this one renamed.
              if (committed?.feedHash && applied !== committed.feedHash)
                throw new RunFaultError(
                  `a station lost its stop, and D1 is not on the committed feed to tell why; run bun scripts/seed.ts --agency=${config.id} --db=remote`,
                );
              return new Map(
                (await store.readTable("stops", config.id)).map((row) => [
                  String(row.id),
                  {
                    name: String(row.name),
                    lat: Number(row.lat),
                    lon: Number(row.lon),
                    ...(row.parent_station ? { parentStation: String(row.parent_station) } : {}),
                  },
                ]),
              );
            },
          });
          const [drawn, compiled] = [schematicBefore, read(schematicPath)].map(
            (source) => (source ? JSON.parse(source) : {}) as Schematic,
          );
          const stations = {
            name: "stations with platforms",
            before: servedStations(drawn!),
            after: servedStations(compiled!),
          };
          // A feed that serves nothing is never a cut to follow.
          const smaller =
            hasCollapsed(stations) && stations.after > 0
              ? await followSmallerNetwork(drawn!, compiled!)
              : undefined;
          if (smaller?.isLasting)
            record(config.id, { ...catalog()[config.id], cutAccepted: isoDay(now) });
          else assertNotCollapsed(stations, smaller?.cut);
          // Unchanged stations compile the same hubs, so no endpoint can move.
          // An agency D1 never stored has no earlier stations to compare; its
          // interchanges are the ones committed with its registration.
          if (
            applied !== null &&
            (touchesStationTables(statements) || read(schematicPath) !== schematicBefore)
          )
            await updateAgencyInterchanges({
              agencyId: config.id,
              homeRegion: dirname(config.scopePath),
              regions,
              configs,
              readPeers: (agencyIds) => readPeers(store, agencyIds),
              tables,
              ...(existsSync(schematicPath)
                ? {
                    schematic: Schema.decodeUnknownSync(SchematicSchema)(
                      JSON.parse(readFileSync(schematicPath, "utf8")),
                    ),
                  }
                : {}),
              log,
            });
          validate();
          return files.some((file, index) => read(file) !== before[index]);
        },
        record: () => {
          const entry: StationDataPlanEntry = {
            agencyId: config.id,
            feedHash: sourceHash,
            sqlitePath,
            files: files.map((file) => relative(options.root, file)),
            estimatedWrites,
          };
          appendFileSync(join(options.workDir, PLAN_FILE), `${JSON.stringify(entry)}\n`);
          queuedWrites.push({ entry, meta: planned.meta });
        },
      };
    },
    finish: async (now) => {
      const store = options.store();
      // Without the shared read, each write was sized from hashes read for it.
      if (!queuedWrites.length || !store.readMetaForAgencies || !(await sharedMetas)) return;
      const raised = new Map<string, number>();
      try {
        const metas = await store.readMetaForAgencies(
          queuedWrites.map(({ entry }) => entry.agencyId),
        );
        for (const { entry, meta: before } of queuedWrites) {
          const { agencyId, feedHash, sqlitePath } = entry;
          const meta = metas.get(agencyId) ?? (await store.readMeta(agencyId));
          if (same(meta, before)) continue;
          const tables = (options.readTables ?? readSeededTables)(sqlitePath, agencyId);
          const statements = await planSeedWrite({ store, agencyId, tables, feedHash, meta });
          const needed = store.estimateWrites?.(statements) ?? statements.length;
          const extra = needed - entry.estimatedWrites;
          if (extra <= 0) continue;
          if (extra > (await runLimit()) - admittedWrites - reservedForPending(agencyId, now)) {
            log.warn(
              `[station-data:${agencyId}] D1 changed during this run and now needs ${needed} writes, which does not fit the budget; the D1 step will refuse it`,
            );
            continue;
          }
          admittedWrites += extra;
          raised.set(agencyId, needed);
        }
      } catch (error) {
        // The D1 step still compares its own fresh read with the admitted size.
        log.warn(`[station-data] Queued D1 writes could not be rechecked: ${errorReason(error)}`);
      }
      if (!raised.size) return;
      const entries = readStationDataPlan(options.workDir).map((entry) => ({
        ...entry,
        estimatedWrites: raised.get(entry.agencyId) ?? entry.estimatedWrites,
      }));
      writeFileSync(
        join(options.workDir, PLAN_FILE),
        entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      );
    },
  };
}
