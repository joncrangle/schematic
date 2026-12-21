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
  | { readonly status: "pending"; readonly effective: string }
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

function keyedEndpoints(hub: InterchangeHub | undefined) {
  const seen = new Map<string, number>();
  return new Map(
    (hub?.endpoints ?? []).map((endpoint) => {
      const count = seen.get(endpoint.agencyId) ?? 0;
      seen.set(endpoint.agencyId, count + 1);
      return [`${endpoint.agencyId}#${count}`, endpoint] as const;
    }),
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
      if ((await store.readMeta(config.id))?.feedHash === sourceHash) return { status: "current" };
      const window = await serviceWindow(archives, config);
      if (!window) throw new GtfsArchiveError({ reason: "feed publishes no service dates" });
      if (window.from > localServiceDate(now, provider.manifest.timezone))
        return { status: "pending", effective: isoDate(window.from) };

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
          const schematicBefore = read(schematicPath);
          await compileStaticStationIndex(config, archives, { topology, schematicPath });
          let changed = read(schematicPath) !== schematicBefore;
          if (!regions.length) return changed;
          // Peers come from D1, read once; both compiles share them.
          const regionPaths = new Set(regions.map((region) => region.path));
          const peers = new Set([
            ...regions.flatMap((region) => interchangeAgencyIds(region.previous, region.overrides)),
            ...configs
              .filter((candidate) => regionPaths.has(dirname(candidate.scopePath)))
              .map((candidate) => candidate.id),
          ]);
          const before = new Map<string, readonly SeedTableRows[]>();
          for (const agencyId of peers) {
            const tables = await Promise.all(
              (["routes", "stops"] as const).map(async (table) => ({
                table,
                rows: await store.readTable(table, agencyId),
              })),
            );
            if (hasStationTables(tables)) before.set(agencyId, tables);
          }
          const after = new Map(before).set(config.id, readSeededTables(sqlitePath, config.id));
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
          const old = compile(before);
          const next = compile(after);
          if (next.completeRegions.length !== regions.length)
            throw new Error("D1 lacks station data for an interchange peer");
          for (const region of regions) {
            const merged = mergeInterchangeChanges(
              region.previous,
              old.hubsByRegion.get(region.path) ?? [],
              next.hubsByRegion.get(region.path) ?? [],
            );
            if (same(merged, region.previous)) continue;
            writeFileSync(region.artifactPath, formatInterchangeArtifact(merged));
            log.log(`[station-data:${config.id}] Updated interchanges in ${region.path}`);
            changed = true;
          }
          return changed;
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
