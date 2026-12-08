import { VersionedAssetReferenceSchema as ArtifactReferenceSchema } from "../staticAssets/versionedAssetReference";
import * as Schema from "effect/Schema";

/**
 * Most trip partitions an agency publishes. An agency picks the fewest powers of two that keep
 * each partition small, so a lookup of a whole feed reads few assets; because every count
 * divides this one, a trip's partition under any count is its partition here modulo that count.
 */
export const ALERT_IDENTITY_BUCKETS = 32;
/** A trip partition aims under this size, so the few a lookup reads stay cheap to decode. */
export const ALERT_TRIP_TARGET_BYTES = 64 * 1024;
export { MAX_STATIC_ASSET_BYTES as MAX_ALERT_IDENTITY_BYTES } from "../staticAssets/versionedAssetReference";
export const ALERT_IDENTITY_ASSET_ROOT = "/generated/alert-identities";
const Id = Schema.String.check(Schema.isMinLength(1));
const Direction = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export {
  VersionedAssetReferenceSchema as ArtifactReferenceSchema,
  type VersionedAssetReference as ArtifactReference,
} from "../staticAssets/versionedAssetReference";
export const AgencyIdentityArtifactsSchema = Schema.Struct({
  sourceHash: Id,
  generation: Hash,
  scope: Schema.optional(ArtifactReferenceSchema),
  trips: Schema.optional(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^(?:[0-9]|[12][0-9]|3[01])$/)),
      ArtifactReferenceSchema,
    ),
  ),
  /** Trip partitions the trips fall into, 32 when unstated; empty partitions have no entry. */
  tripBuckets: Schema.optional(Schema.Literals([1, 2, 4, 8, 16, 32])),
});
export const AlertIdentityCatalogSchema = Schema.Struct({
  version: Schema.Literal(1),
  agencies: Schema.Record(Schema.String, AgencyIdentityArtifactsSchema),
});
export type AlertIdentityCatalog = Schema.Schema.Type<typeof AlertIdentityCatalogSchema>;
export const ScopeArtifactSchema = Schema.Struct({
  version: Schema.Literal(1),
  agencyId: Id,
  routes: Schema.Array(Schema.Tuple([Id, Schema.String])),
  stops: Schema.Array(Schema.Tuple([Id, Schema.NullOr(Schema.String)])),
  directions: Schema.Array(Schema.Tuple([Id, Id, Direction])),
});
export type ScopeArtifact = Schema.Schema.Type<typeof ScopeArtifactSchema>;
export const TripArtifactSchema = Schema.Struct({
  version: Schema.Literal(1),
  agencyId: Id,
  bucket: Direction,
  groups: Schema.Array(Schema.Tuple([Id, Direction, Schema.Array(Id)])),
});
export type TripArtifact = Schema.Schema.Type<typeof TripArtifactSchema>;

/** Stable partitioning makes a trip lookup read only the required static shards. */
export function alertTripBucket(tripId: string, count: number = ALERT_IDENTITY_BUCKETS): number {
  let hash = 2166136261;
  for (let i = 0; i < tripId.length; i++) hash = Math.imul(hash ^ tripId.charCodeAt(i), 16777619);
  return (hash >>> 0) % count;
}
export function alertIdentityAssetPath(
  agencyId: string,
  kind: "scope" | number,
  hash: string,
): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agencyId))
    throw new Error("Invalid artifact agency identity");
  return `${ALERT_IDENTITY_ASSET_ROOT}/${encodeURIComponent(agencyId)}/${kind === "scope" ? "scope" : `trips-${kind}`}-${hash}.json`;
}
