import * as Schema from "effect/Schema";
import type { RouteIdClaims } from "~/domain/surface/seededRouteIds";
import routeIds from "~/generated/route-ids.json";
import { createAgencyProvider } from "./createAgencyProvider";
import {
  AgencyManifestConfigSchema,
  SchematicSchema,
  type AgencyManifestConfig,
  type Schematic,
} from "./types";
import { validateProvider } from "./validateProvider";

export interface AgencyFileValues {
  readonly manifest: AgencyManifestConfig;
  readonly schematic?: Schematic;
}

/**
 * Checks one agency's parsed files as the registry would on first read, and
 * returns what their schemas decode to. The server build packs these values and
 * fails when this throws, so the Worker can skip the checks.
 */
export function validateAgencyFiles(manifestRaw: unknown, schematicRaw: unknown): AgencyFileValues {
  const manifest = Schema.decodeUnknownSync(AgencyManifestConfigSchema)(manifestRaw);
  const schematic =
    schematicRaw === undefined
      ? undefined
      : Schema.decodeUnknownSync(SchematicSchema)(schematicRaw);
  const claims: Readonly<Record<string, RouteIdClaims>> = routeIds.agencies;
  validateProvider(
    createAgencyProvider({ manifest, schematic, routeIdClaims: claims[manifest.id] }),
  );
  return { manifest, schematic };
}
