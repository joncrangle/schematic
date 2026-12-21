/**
 * Station data for every agency with a static feed: the compiled stationIndex,
 * its regional interchange endpoints, and its D1 rows, kept on one feed together.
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
import type { AgencyProvider } from "~/agencies/types";
import { SchematicSchema } from "~/agencies/types";
import {
  InterchangeDatasetSchema,
  type InterchangeDataset,
  type InterchangeHub,
} from "~/domain/map/Interchange";
import { localServiceDate, serviceWindow } from "~/infrastructure/gtfs/serviceExpiry";
import type { GtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import {
  reconcileSeedTopology,
  type SeedRow,
  type SeedStatement,
  type SeedSyncStore,
} from "~/infrastructure/storage/surfaceStore/seedSync";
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
} from "./gtfs-seeder-core";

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
      /** Over this run's D1 budget; committed assets stay until a later run admits it. */
      readonly status: "deferred";
      readonly reason: string;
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

export interface StationDataRefresher {
  readonly owns: (provider: AgencyProvider) => boolean;
  /** True when main records a pending feed whose first service day has begun. */
  readonly due?: (provider: AgencyProvider, now: number) => boolean;
  readonly prepare: (input: {
    readonly provider: AgencyProvider;
    readonly config: AgencySeedConfig;
    readonly archives: readonly Buffer[];
    readonly topology: GtfsTopology;
    readonly sourceHash: string;
    readonly now: number;
  }) => Promise<StationDataDecision>;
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

/** Repository record of the feed each agency's committed station data came from. */
export const STATION_DATA_CATALOG = "src/generated/station-data.json";

export interface StationDataCatalogEntry {
  /** Absent until the agency's station data is first regenerated. */
  readonly feedHash?: string;
  /** YYYYMMDD */
  readonly lastServiceDate?: string;
  /** A published feed waiting for its first service day (YYYYMMDD), so a morning run can apply it. */
  readonly pending?: { readonly feedHash: string; readonly effective: string };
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
  const agencies = { ...current, [agencyId]: entry };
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

/** The nightly run's D1 budget, and the largest single agency write; larger ones are manual. */
export const STATION_DATA_MAX_WRITES = 40_000;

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
}): Promise<readonly SeedStatement[]> {
  let planned: readonly SeedStatement[] = [];
  await reconcileSeedTopology({
    agencyId: input.agencyId,
    topology: seedTopology(input.tables),
    feedHash: input.feedHash,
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

/** Station data refreshed against remote D1, which holds every peer agency's stations. */
export function createStationDataRefresher(options: {
  readonly root: string;
  readonly store: () => StationDataStore;
  /** Private directory for the SQLite projections and the D1 plan. */
  readonly workDir: string;
  /** This run's D1 write budget across every agency. */
  readonly maxWrites?: number;
  readonly maxFirstRuns?: number;
  /** Writes the SQLite projection D1 will receive and returns its rows. */
  readonly project?: (
    config: AgencySeedConfig,
    archives: readonly Buffer[],
    sqlitePath: string,
    topology: GtfsTopology,
  ) => Promise<readonly SeedTableRows[]>;
  readonly log?: Pick<Console, "log" | "warn">;
}): StationDataRefresher {
  const log = options.log ?? console;
  const budget = options.maxWrites ?? STATION_DATA_MAX_WRITES;
  const maxFirstRuns = options.maxFirstRuns ?? STATION_DATA_MAX_FIRST_RUNS;
  let admittedWrites = 0;
  let firstRuns = 0;
  // One read per run: the job applies nothing to D1 until every agency is prepared.
  let appliedHashes: Promise<ReadonlyMap<string, string> | undefined> | undefined;
  const peerTables = new Map<string, readonly SeedTableRows[] | null>();

  const appliedHash = async (store: StationDataStore, agencyId: string) => {
    appliedHashes ??= store.readFeedHashes?.() ?? Promise.resolve(undefined);
    const hashes = await appliedHashes;
    const hash = hashes ? hashes.get(agencyId) : (await store.readMeta(agencyId))?.feedHash;
    if (hash === undefined && !(await store.hasTopology(agencyId)))
      throw new Error("no stored topology; seed this agency manually first");
    return hash;
  };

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

  return {
    owns: appliesStationDataOnRefresh,
    due: (provider, now) => {
      const pending = readStationDataCatalog(options.root)[provider.manifest.id]?.pending;
      return !!pending && pending.effective <= currentServiceDay(now, provider.manifest.timezone);
    },
    prepare: async ({ provider, config, archives, topology, sourceHash, now }) => {
      const store = options.store();
      const applied = await appliedHash(store, config.id);
      const committed = readStationDataCatalog(options.root)[config.id];
      const { pending: _pending, ...settled } = committed ?? {};
      if (applied === sourceHash && committed?.feedHash === sourceHash) {
        // The publisher went back to the applied feed.
        if (committed.pending) writeStationDataCatalogEntry(options.root, config.id, settled);
        return { status: "current" };
      }
      // A feed without service dates, such as one built from a vendor API, is always in effect.
      const window = await serviceWindow(archives, config);
      if (window && window.from > currentServiceDay(now, provider.manifest.timezone)) {
        // The feed main holds can no longer be downloaded, so a lagging D1 needs a person.
        if (committed?.feedHash && applied !== committed.feedHash)
          throw new Error(
            `D1 is not on the committed feed and the published feed takes effect ${isoDate(window.from)}; run bun scripts/seed.ts --agency=${config.id} --db=remote`,
          );
        writeStationDataCatalogEntry(options.root, config.id, {
          ...settled,
          pending: { feedHash: sourceHash, effective: window.from },
        });
        return {
          status: "pending",
          effective: isoDate(window.from),
          ...(committed?.lastServiceDate ? { lastServiceDate: committed.lastServiceDate } : {}),
        };
      }
      const firstRun = !committed?.feedHash;
      if (firstRun && firstRuns >= maxFirstRuns)
        return {
          status: "deferred",
          reason: `first regeneration; ${maxFirstRuns} agencies take theirs per run`,
        };

      mkdirSync(options.workDir, { recursive: true });
      const sqlitePath = join(options.workDir, `${config.id}.db`);
      const tables = await (options.project ?? projectToSqlite)(
        config,
        archives,
        sqlitePath,
        topology,
      );
      const statements = await planSeedWrite({
        store,
        agencyId: config.id,
        tables,
        feedHash: sourceHash,
      });
      const estimatedWrites = store.estimateWrites?.(statements) ?? statements.length;
      if (estimatedWrites > STATION_DATA_MAX_WRITES)
        throw new Error(
          `D1 write of ${estimatedWrites} rows and index entries exceeds the nightly ceiling of ${STATION_DATA_MAX_WRITES}; run bun scripts/seed.ts --agency=${config.id} --db=remote once the feed has taken effect`,
        );
      if (admittedWrites + estimatedWrites > budget) {
        for (const suffix of ["", "-shm", "-wal"])
          rmSync(`${sqlitePath}${suffix}`, { force: true });
        return {
          status: "deferred",
          reason: `D1 write of ${estimatedWrites} rows and index entries does not fit this run's remaining ${budget - admittedWrites}`,
        };
      }
      admittedWrites += estimatedWrites;
      if (firstRun) firstRuns++;

      const configs = getAllAgencySeedConfigs();
      const allRegions = readInterchangeRegions(configs, options.root);
      const regions = allRegions.filter(
        (region) => region.path === dirname(config.scopePath) || mentionsAgency(region, config.id),
      );
      const schematicPath = resolve(
        options.root,
        "src/agencies",
        config.scopePath,
        "schematic.json",
      );
      const files = [
        join(options.root, STATION_DATA_CATALOG),
        ...(provider.schematic ? [schematicPath] : []),
        ...regions.map((region) => region.artifactPath),
      ];
      return {
        status: "apply",
        files,
        apply: async () => {
          const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
          const before = files.map(read);
          const schematicBefore = read(schematicPath);
          writeStationDataCatalogEntry(options.root, config.id, {
            feedHash: sourceHash,
            ...(window ? { lastServiceDate: window.to } : {}),
          });
          await compileStaticStationIndex(config, archives, { topology, schematicPath });
          const changed = () => files.some((file, index) => read(file) !== before[index]);
          // Both compiles would read the same stations, so no endpoint can move.
          if (
            !regions.length ||
            (!touchesStationTables(statements) && read(schematicPath) === schematicBefore)
          )
            return changed();
          // Peers come from D1, read once per run; both compiles share them.
          const regionPaths = new Set(regions.map((region) => region.path));
          const peers = [
            ...new Set([
              ...regions.flatMap((region) =>
                interchangeAgencyIds(region.previous, region.overrides),
              ),
              ...configs
                .filter((candidate) => regionPaths.has(dirname(candidate.scopePath)))
                .map((candidate) => candidate.id),
            ]),
          ].sort();
          const applied = await readPeers(store, peers);
          const after = new Map(applied).set(config.id, tables);
          const schematic = existsSync(schematicPath)
            ? Schema.decodeUnknownSync(SchematicSchema)(
                JSON.parse(readFileSync(schematicPath, "utf8")),
              )
            : undefined;
          // Every region's exclusions shape hub detection, though only these regions are written.
          const compile = (tablesByAgency: ReadonlyMap<string, readonly SeedTableRows[]>) =>
            compileRegionalInterchanges({
              regions: allRegions,
              tablesByAgency,
              configs,
              onSkippedRegion: () => {},
              ...(schematic && tablesByAgency === after
                ? { schematics: new Map([[config.id, schematic]]) }
                : {}),
            });
          const old = compile(applied);
          const next = compile(after);
          // A peer not yet in D1 holds back only its region, as a manual seed does.
          const complete = new Set(next.completeRegions.map((region) => region.path));
          for (const region of regions) {
            if (!complete.has(region.path)) {
              log.warn(`[station-data:${config.id}] ${region.path} interchanges left as committed`);
              continue;
            }
            const merged = mergeInterchangeChanges(
              region.previous,
              old.hubsByRegion.get(region.path) ?? [],
              next.hubsByRegion.get(region.path) ?? [],
            );
            if (same(merged, region.previous)) continue;
            writeFileSync(region.artifactPath, formatInterchangeArtifact(merged));
            log.log(`[station-data:${config.id}] Updated interchanges in ${region.path}`);
          }
          return changed();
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
        },
      };
    },
  };
}
