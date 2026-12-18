import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { normalizeCardinalDirection } from "~/domain/surface/direction/cardinal";
import {
  ALERT_IDENTITY_BUCKETS,
  ALERT_TRIP_TARGET_BYTES,
  alertTripBucket,
  ScopeArtifactSchema,
  TripArtifactSchema,
  MAX_ALERT_IDENTITY_BYTES,
  alertIdentityAssetPath,
  type AlertIdentityCatalog,
  type ArtifactReference,
  type ScopeArtifact,
  type TripArtifact,
} from "~/infrastructure/alerts/alertIdentityArtifacts";
import { MAX_SCHEDULE_ASSET_BYTES } from "~/infrastructure/gtfs/schedules/artifacts";

type ArtifactReferenceTripBuckets = NonNullable<
  AlertIdentityCatalog["agencies"][string]["tripBuckets"]
>;

/** Splits an agency's trip identities into a given number of partitions. */
function tripPartitioner(agencyId: string, topology: GtfsTopology) {
  const identities = new Map<string, [string, number]>();
  for (const row of topology.route_direction_trips ?? []) {
    const route = String(row.route_id),
      direction = Number(row.direction_id);
    const ids: unknown = JSON.parse(String(row.trip_ids));
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0))
      throw new Error("Invalid trip identities");
    for (const id of ids) {
      const old = identities.get(id);
      if (old && (old[0] !== route || old[1] !== direction))
        throw new Error(`Ambiguous trip identity in ${agencyId}`);
      identities.set(id, [route, direction]);
    }
  }
  return (count: number) => {
    const buckets = new Map<number, Map<string, [string, number, string[]]>>();
    for (const [id, [route, direction]] of identities) {
      const bucket = alertTripBucket(id, count),
        byGroup = buckets.get(bucket) ?? new Map<string, [string, number, string[]]>();
      const key = JSON.stringify([route, direction]);
      const entry = byGroup.get(key) ?? [route, direction, []];
      entry[2].push(id);
      byGroup.set(key, entry);
      buckets.set(bucket, byGroup);
    }
    return [...buckets]
      .sort(([a], [b]) => a - b)
      .map(([bucket, byGroup]): TripArtifact => ({
        version: 1,
        agencyId,
        bucket,
        groups: [...byGroup]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, entry]) => [entry[0], entry[1], entry[2].sort()]),
      }));
  };
}

/** The fewest partitions that keep each small, or fewer and larger ones to stay within `max`. */
function tripBucketCount(partition: ReturnType<typeof tripPartitioner>, max: number): number {
  const fits = (count: number, bytes: number) =>
    partition(count).every((part) => Buffer.byteLength(JSON.stringify(part)) < bytes);
  let count = 1;
  while (count < ALERT_IDENTITY_BUCKETS && !fits(count, ALERT_TRIP_TARGET_BYTES)) count *= 2;
  while (count > max && count > 1 && fits(count / 2, MAX_SCHEDULE_ASSET_BYTES)) count /= 2;
  return count;
}

/** The fewest trip partitions an agency can publish, so its schedule packs know what is left. */
export function minAlertTripBuckets(agencyId: string, topology: GtfsTopology): number {
  return tripBucketCount(tripPartitioner(agencyId, topology), 1);
}

export function compileAlertIdentityArtifacts(
  agencyId: string,
  topology: GtfsTopology,
  needs: { scope: boolean; trips: boolean },
  /** Fixes the trip partition count, as published before it adapted to an agency's size. */
  tripBuckets?: ArtifactReferenceTripBuckets,
  /** Most partitions the agency's read budget leaves; larger ones are used to stay within it. */
  maxTripBuckets: number = ALERT_IDENTITY_BUCKETS,
) {
  const files = new Map<string, string>();
  const write = (
    kind: "scope" | number,
    value: ScopeArtifact | TripArtifact,
  ): ArtifactReference => {
    if (kind === "scope") Schema.decodeUnknownSync(ScopeArtifactSchema)(value);
    else Schema.decodeUnknownSync(TripArtifactSchema)(value);
    const text = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(text) > MAX_ALERT_IDENTITY_BYTES)
      throw new Error(`Alert identity artifact too large for ${agencyId}`);
    const hash = createHash("sha256").update(text).digest("hex");
    files.set(alertIdentityAssetPath(agencyId, kind, hash), text);
    return { hash, bytes: Buffer.byteLength(text) };
  };
  const reference: {
    scope?: ArtifactReference;
    trips?: Record<string, ArtifactReference>;
    tripBuckets?: ArtifactReferenceTripBuckets;
  } = {};
  if (needs.scope) {
    const directions = new Map<string, [string, string, number]>(),
      ambiguous = new Set<string>();
    for (const row of topology.route_shapes ?? []) {
      const word = normalizeCardinalDirection(String(row.headsign));
      if (!word) continue;
      const key = `${row.route_id}|${word}`,
        id = Number(row.direction_id);
      if (directions.has(key) && directions.get(key)![2] !== id) ambiguous.add(key);
      directions.set(key, [String(row.route_id), word, id]);
    }
    reference.scope = write("scope", {
      version: 1,
      agencyId,
      routes: (topology.routes ?? [])
        .map((r) => [String(r.id), String(r.short_name)] as [string, string])
        .sort(([a], [b]) => a.localeCompare(b)),
      stops: (topology.stops ?? [])
        .map(
          (r) => [String(r.id), r.code == null ? null : String(r.code)] as [string, string | null],
        )
        .sort(([a], [b]) => a.localeCompare(b)),
      directions: [...directions]
        .filter(([key]) => !ambiguous.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => value),
    });
  }
  if (needs.trips) {
    const partition = tripPartitioner(agencyId, topology);
    const count = tripBuckets ?? tripBucketCount(partition, maxTripBuckets);
    reference.trips = Object.fromEntries(
      partition(count).map((part) => [String(part.bucket), write(part.bucket, part)]),
    );
    reference.tripBuckets = count as ArtifactReferenceTripBuckets;
  }
  return { reference, files };
}

export function writeAlertIdentityArtifacts(options: {
  agencyId: string;
  topology: GtfsTopology;
  sourceHash: string;
  needs: { scope: boolean; trips: boolean };
  publicDir: string;
  catalog: AlertIdentityCatalog;
  maxTripBuckets?: number;
}): AlertIdentityCatalog {
  const { reference, files } = compileAlertIdentityArtifacts(
    options.agencyId,
    options.topology,
    options.needs,
    undefined,
    options.maxTripBuckets,
  );
  for (const [path, contents] of files) {
    const target = join(options.publicDir, path.slice(1));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  const generation = createHash("sha256").update(JSON.stringify(reference)).digest("hex");
  const published = options.catalog.agencies[options.agencyId];
  return {
    version: 1,
    agencies: {
      ...options.catalog.agencies,
      [options.agencyId]: {
        // Keep the hash that produced these identities; a repackaged zip alone must not move it.
        sourceHash:
          published?.generation === generation ? published.sourceHash : options.sourceHash,
        generation,
        ...reference,
      },
    },
  };
}
