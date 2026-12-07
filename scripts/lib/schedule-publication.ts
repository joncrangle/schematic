import { createHash } from "node:crypto";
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
import * as Schema from "effect/Schema";
import { compileGtfsSchedules, compileRouteAliases } from "~/infrastructure/gtfs/schedules/compile";
import {
  ScheduleCatalogSchema,
  ScheduleArtifactSchema,
  scheduleAssetPath,
  scheduleBucket,
  MAX_SCHEDULE_ASSET_BYTES,
  publishedServiceDates,
  type ScheduleCatalog,
  type ScheduleArtifact,
} from "~/infrastructure/gtfs/schedules/artifacts";

import type { FeedIdentity } from "~/infrastructure/gtfs/feedIdentity";
import type { GtfsRouteScope } from "~/infrastructure/gtfs/routeScope";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";

/** Write immutable shards, atomically publish their catalog, then prune obsolete files. */
export async function publishSchedules(options: {
  agencyId: string;
  sourceHash: string;
  archives: readonly Uint8Array[];
  identities?: readonly FeedIdentity[];
  scope: GtfsRouteScope & Pick<GtfsProjectionConfig, "routeIdField">;
  catalogFile: string;
  publicDir: string;
  eligible: (id: string) => boolean;
}) {
  const compiled = await compileGtfsSchedules(options.archives, options.identities, options.scope);
  const routes: Record<string, { hash: string; bytes: number }[]> = Object.create(null);
  for (const [routeId, data] of compiled) {
    let count = 1;
    while (true) {
      const shards = Array.from({ length: count }, (_, bucket) => ({
        version: 1 as const,
        agencyId: options.agencyId,
        routeId,
        bucket,
        services: Object.create(null) as Record<string, ScheduleArtifact["services"][string]>,
        trips: Object.create(null) as Record<string, ScheduleArtifact["trips"][string]>,
      }));
      for (const [trip, variants] of Object.entries(data.trips).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const shard = shards[scheduleBucket(trip, count)];
        shard.trips[trip] = variants;
        for (const variant of variants)
          shard.services[variant.service] = data.services[variant.service];
      }
      const encoded = shards.map((shard) =>
        JSON.stringify(Schema.decodeUnknownSync(ScheduleArtifactSchema)(shard)),
      );
      if (encoded.some((text) => Buffer.byteLength(text) > MAX_SCHEDULE_ASSET_BYTES)) {
        if (count >= 4096) throw new Error("Static trip cannot fit schedule shard");
        count *= 2;
        continue;
      }
      routes[routeId] = encoded.map((text) => {
        const hash = createHash("sha256").update(text).digest("hex"),
          path = join(options.publicDir, scheduleAssetPath(options.agencyId, hash));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        return { hash, bytes: Buffer.byteLength(text) };
      });
      break;
    }
  }
  const old: ScheduleCatalog = existsSync(options.catalogFile)
    ? Schema.decodeUnknownSync(ScheduleCatalogSchema)(
        JSON.parse(readFileSync(options.catalogFile, "utf8")),
      )
    : { version: 1, agencies: {} };
  const serviceDates = publishedServiceDates(
    [...compiled.values()].flatMap((data) => Object.values(data.services)),
  );
  if (!serviceDates) throw new Error("Static schedules publish no service dates");
  const routeAliases = await compileRouteAliases(
    options.archives,
    options.identities,
    options.scope.routeIdField,
    new Set(compiled.keys()),
  );
  const agencies = {
    ...old.agencies,
    [options.agencyId]: {
      sourceHash: options.sourceHash,
      serviceDates,
      routes,
      ...(Object.keys(routeAliases).length ? { routeAliases } : {}),
    },
  };
  const catalog = Schema.decodeUnknownSync(ScheduleCatalogSchema)({
    version: 1,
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
}

/** Shards are named by their content hash. */
const SHARD_FILE = /^[0-9a-f]{64}\.json$/;

/** Every generated shard the catalog no longer references, found only under the schedule asset directory. */
function unreferencedScheduleFiles(publicDir: string, catalog: ScheduleCatalog): string[] {
  const root = join(publicDir, "generated/gtfs-schedules");
  if (!existsSync(root)) return [];
  const stale: string[] = [];
  // Entries are read without following links, so nothing outside the root can be reached.
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const keep = new Set(
      Object.values(catalog.agencies[entry.name]?.routes ?? {})
        .flat()
        .map((ref) => ref.hash + ".json"),
    );
    for (const file of readdirSync(directory, { withFileTypes: true }))
      if (file.isFile() && SHARD_FILE.test(file.name) && !keep.has(file.name))
        stale.push(join(directory, file.name));
  }
  return stale;
}

/**
 * Drops catalog entries and shards of agencies that no longer read static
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
    version: 1,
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
