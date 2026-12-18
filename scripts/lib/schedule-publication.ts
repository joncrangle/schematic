import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as Schema from "effect/Schema";
import {
  compileGtfsSchedules,
  compileRouteAliases,
  pruneEndedService,
} from "~/infrastructure/gtfs/schedules/compile";
import {
  ScheduleCatalogSchema,
  SchedulePackSchema,
  scheduleAssetPath,
  MAX_NEW_PACK_READS,
  MAX_REFRESH_ASSET_READS,
  MAX_SCHEDULE_ASSET_BYTES,
  publishedServiceDates,
  type CompiledRoute,
  type ScheduleCatalog,
} from "~/infrastructure/gtfs/schedules/artifacts";
import { buildSchedulePacks } from "~/infrastructure/gtfs/schedules/packBuild";

import type { FeedIdentity } from "~/infrastructure/gtfs/feedIdentity";
import type { GtfsRouteScope } from "~/infrastructure/gtfs/routeScope";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";

/** Write immutable packs, atomically publish their catalog, then prune obsolete files. */
export async function publishSchedules(options: {
  agencyId: string;
  sourceHash: string;
  archives: readonly Uint8Array[];
  identities?: readonly FeedIdentity[];
  scope: GtfsRouteScope & Pick<GtfsProjectionConfig, "routeIdField">;
  catalogFile: string;
  publicDir: string;
  eligible: (id: string) => boolean;
  minTripReads?: number;
  now?: number;
}) {
  const compiled = pruneEndedService(
    await compileGtfsSchedules(options.archives, options.identities, options.scope),
    options.now ?? Date.now(),
  );
  return publishCompiledSchedules({
    ...options,
    compiled,
    routeAliases: await compileRouteAliases(
      options.archives,
      options.identities,
      options.scope.routeIdField,
      new Set(compiled.keys()),
    ),
  });
}

/** Packs compiled routes, publishes them with their catalog entry, and returns the pack count. */
export async function publishCompiledSchedules(options: {
  agencyId: string;
  sourceHash: string;
  compiled: ReadonlyMap<string, CompiledRoute>;
  routeAliases: Record<string, string[]>;
  catalogFile: string;
  publicDir: string;
  eligible: (id: string) => boolean;
  /** Reads the alert trip partitions cannot do without, which the packs must leave free. */
  minTripReads?: number;
}): Promise<number> {
  const { packs, routes } = buildSchedulePacks(options.agencyId, options.compiled, {
    maxBytes: MAX_SCHEDULE_ASSET_BYTES,
    maxPacks: Math.min(MAX_NEW_PACK_READS, MAX_REFRESH_ASSET_READS - (options.minTripReads ?? 0)),
  });
  for (const pack of packs) {
    Schema.decodeUnknownSync(SchedulePackSchema)(JSON.parse(pack.text));
    const path = join(options.publicDir, scheduleAssetPath(options.agencyId, pack.hash));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, pack.text);
  }
  const old: ScheduleCatalog = existsSync(options.catalogFile)
    ? Schema.decodeUnknownSync(ScheduleCatalogSchema)(
        JSON.parse(readFileSync(options.catalogFile, "utf8")),
      )
    : { version: 2, agencies: {} };
  const serviceDates = publishedServiceDates(packs.flatMap((pack) => pack.calendars));
  if (!serviceDates) throw new Error("Static schedules publish no service dates");
  const entry = {
    sourceHash: options.sourceHash,
    serviceDates,
    packs: packs.map(({ hash, bytes }) => ({ hash, bytes })),
    routes,
    ...(Object.keys(options.routeAliases).length ? { routeAliases: options.routeAliases } : {}),
  };
  const published = old.agencies[options.agencyId];
  // Keep the hash that produced these packs; a repackaged zip alone must not move it.
  const timetable = (value: object) =>
    JSON.parse(JSON.stringify({ ...value, sourceHash: undefined }));
  if (published && isDeepStrictEqual(timetable(published), timetable(entry)))
    entry.sourceHash = published.sourceHash;
  const agencies = { ...old.agencies, [options.agencyId]: entry };
  const catalog = Schema.decodeUnknownSync(ScheduleCatalogSchema)({
    version: 2,
    agencies: Object.fromEntries(
      Object.entries(agencies)
        .filter(([id]) => options.eligible(id))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  });
  mkdirSync(dirname(options.catalogFile), { recursive: true });
  writeFileSync(options.catalogFile + ".tmp", JSON.stringify(catalog, null, 2) + "\n");
  renameSync(options.catalogFile + ".tmp", options.catalogFile);
  for (const file of unreferencedScheduleFiles(options.publicDir, catalog)) unlinkSync(file);
  return packs.length;
}

/** Packs are named by their content hash. */
const PACK_FILE = /^[0-9a-f]{64}\.json$/;

/** Every generated pack the catalog no longer references, found only under the schedule asset directory. */
function unreferencedScheduleFiles(publicDir: string, catalog: ScheduleCatalog): string[] {
  const root = join(publicDir, "generated/gtfs-schedules");
  if (!existsSync(root)) return [];
  const stale: string[] = [];
  // Entries are read without following links, so nothing outside the root can be reached.
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const keep = new Set(
      (catalog.agencies[entry.name]?.packs ?? []).map((ref) => ref.hash + ".json"),
    );
    for (const file of readdirSync(directory, { withFileTypes: true }))
      if (file.isFile() && PACK_FILE.test(file.name) && !keep.has(file.name))
        stale.push(join(directory, file.name));
  }
  return stale;
}

/**
 * Drops catalog entries and packs of agencies that no longer read static
 * schedules, which seeding such an agency never reaches through a publish.
 * `dryRun` reports what would go without touching anything.
 */
export function pruneObsoleteSchedules(options: {
  catalogFile: string;
  publicDir: string;
  eligible: (id: string) => boolean;
  dryRun?: boolean;
}): { agencies: string[]; files: string[] } {
  if (!existsSync(options.catalogFile)) return { agencies: [], files: [] };
  const old = Schema.decodeUnknownSync(ScheduleCatalogSchema)(
    JSON.parse(readFileSync(options.catalogFile, "utf8")),
  );
  const agencies = Object.keys(old.agencies).filter((id) => !options.eligible(id));
  const catalog: ScheduleCatalog = {
    version: 2,
    agencies: Object.fromEntries(
      Object.entries(old.agencies).filter(([id]) => options.eligible(id)),
    ),
  };
  const files = unreferencedScheduleFiles(options.publicDir, catalog);
  if (options.dryRun) return { agencies, files };
  if (agencies.length > 0) {
    writeFileSync(options.catalogFile + ".tmp", JSON.stringify(catalog, null, 2) + "\n");
    renameSync(options.catalogFile + ".tmp", options.catalogFile);
  }
  for (const file of files) unlinkSync(file);
  for (const id of agencies) {
    const directory = join(options.publicDir, "generated/gtfs-schedules", id);
    if (existsSync(directory) && readdirSync(directory).length === 0) rmdirSync(directory);
  }
  return { agencies, files };
}
