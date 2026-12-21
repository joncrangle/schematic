/**
 * Station data for agencies the weekly topology refresh does not maintain: the
 * compiled stationIndex, their regional interchange endpoints, and their D1 rows.
 * A new feed is applied only once its service has started in the agency's time
 * zone, because realtime trip IDs and alert identities switch on that date.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import * as Schema from "effect/Schema";
import type { AgencyProvider } from "~/agencies/types";
import { SchematicSchema } from "~/agencies/types";
import {
  InterchangeDatasetSchema,
  type InterchangeDataset,
  type InterchangeHub,
} from "~/domain/map/Interchange";
import { GtfsArchiveError } from "~/infrastructure/gtfs/archive";
import { localServiceDate, serviceWindow } from "~/infrastructure/gtfs/serviceExpiry";
import type { GtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import type { SeedSyncStore } from "~/infrastructure/storage/surfaceStore/seedSync";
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

/** True for agencies with a static feed that the weekly topology refresh skips. */
export function appliesStationDataOnRefresh(provider: AgencyProvider): boolean {
  return (
    (provider.staticTopology.feeds?.length ?? 0) > 0 &&
    !(provider.staticTopology.source === "seed" && provider.createTopologySource)
  );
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
}

export const PLAN_FILE = "plan.jsonl";

/** Repository record of the feed each agency's committed station data came from. */
export const STATION_DATA_CATALOG = "src/generated/station-data.json";

export interface StationDataCatalogEntry {
  readonly feedHash: string;
  /** YYYYMMDD */
  readonly lastServiceDate?: string;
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
  const agencies = { ...readStationDataCatalog(root), [agencyId]: entry };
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

/** Nightly writes share D1's daily allowance with the topology refresh; larger ones are manual. */
export const STATION_DATA_MAX_WRITES = 55_000;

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

/** Station data refreshed against remote D1, which holds every peer agency's stations. */
export function createStationDataRefresher(options: {
  readonly root: string;
  readonly store: () => SeedSyncStore;
  /** Private directory for the SQLite projections and the D1 plan. */
  readonly workDir: string;
  readonly log?: Pick<Console, "log" | "warn">;
}): StationDataRefresher {
  const log = options.log ?? console;
  return {
    owns: appliesStationDataOnRefresh,
    prepare: async ({ provider, config, archives, topology, sourceHash, now }) => {
      const store = options.store();
      if (!(await store.hasTopology(config.id)))
        throw new Error("no stored topology; seed this agency manually first");
      const applied = (await store.readMeta(config.id))?.feedHash;
      const committed = readStationDataCatalog(options.root)[config.id];
      if (applied === sourceHash && committed?.feedHash === sourceHash)
        return { status: "current" };
      const window = await serviceWindow(archives, config);
      if (!window) throw new GtfsArchiveError({ reason: "feed publishes no service dates" });
      if (window.from > currentServiceDay(now, provider.manifest.timezone)) {
        // The feed main holds can no longer be downloaded, so a lagging D1 needs a person.
        if (committed && applied !== committed.feedHash)
          throw new Error(
            `D1 is not on the committed feed and the published feed takes effect ${isoDate(window.from)}; run bun scripts/seed.ts --agency=${config.id} --db=remote`,
          );
        return {
          status: "pending",
          effective: isoDate(window.from),
          ...(committed?.lastServiceDate ? { lastServiceDate: committed.lastServiceDate } : {}),
        };
      }

      const configs = getAllAgencySeedConfigs();
      const regions = readInterchangeRegions(configs, options.root).filter(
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
      const sqlitePath = join(options.workDir, `${config.id}.db`);
      return {
        status: "apply",
        files,
        apply: async () => {
          mkdirSync(options.workDir, { recursive: true });
          await seedAgencySqlite(config, archives, sqlitePath, topology);
          const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
          const before = files.map(read);
          writeStationDataCatalogEntry(options.root, config.id, {
            feedHash: sourceHash,
            lastServiceDate: window.to,
          });
          await compileStaticStationIndex(config, archives, { topology, schematicPath });
          const changed = () => files.some((file, index) => read(file) !== before[index]);
          if (!regions.length) return changed();
          // Peers come from D1, read once; both compiles share them.
          const regionPaths = new Set(regions.map((region) => region.path));
          const peers = new Set([
            ...regions.flatMap((region) => interchangeAgencyIds(region.previous, region.overrides)),
            ...configs
              .filter((candidate) => regionPaths.has(dirname(candidate.scopePath)))
              .map((candidate) => candidate.id),
          ]);
          const applied = new Map<string, readonly SeedTableRows[]>();
          for (const agencyId of peers) {
            const tables = await Promise.all(
              (["routes", "stops"] as const).map(async (table) => ({
                table,
                rows: await store.readTable(table, agencyId),
              })),
            );
            if (hasStationTables(tables)) applied.set(agencyId, tables);
          }
          const after = new Map(applied).set(config.id, readSeededTables(sqlitePath, config.id));
          const schematic = existsSync(schematicPath)
            ? Schema.decodeUnknownSync(SchematicSchema)(
                JSON.parse(readFileSync(schematicPath, "utf8")),
              )
            : undefined;
          const compile = (tablesByAgency: ReadonlyMap<string, readonly SeedTableRows[]>) =>
            compileRegionalInterchanges({
              regions,
              tablesByAgency,
              configs,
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
          };
          appendFileSync(join(options.workDir, PLAN_FILE), `${JSON.stringify(entry)}\n`);
        },
      };
    },
  };
}
