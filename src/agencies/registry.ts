/**
 * Explicit registry: no runtime fs scanning (impossible on Workers).
 * Size-optimized bbox selection for the agency picker.
 */
import type { AgencyProvider } from "./types";
import type { RouteIdClaims } from "~/domain/surface/seededRouteIds";
import { validateProvider } from "./validateProvider";
import { createAgencyProvider } from "./createAgencyProvider";
import { agencyCatalog } from "./agencyCatalog";
import routeIds from "~/generated/route-ids.json";
import {
  isPointCovered as isPointCoveredByProviders,
  resolveEffectiveAgency,
  type EffectiveAgencySnapshot,
  type ResolveEffectiveAgencyInput,
} from "~/domain/location/EffectiveAgency";
export { interchanges } from "./interchanges";
export type { InterchangeHub, InterchangeEndpoint } from "~/domain/map/Interchange";

// Building and validating every provider is most of the Worker's startup CPU,
// and Cloudflare rejects a deploy whose module evaluation runs too long. The
// first registry read in an isolate builds them instead. A malformed provider
// still throws before anything serves it: that first read fails loudly, and
// the registry tests and `agency:check` read every provider.
let baselineProviders: readonly AgencyProvider[] | undefined;
let mutableProviders: AgencyProvider[] | undefined;

function registeredProviders(): AgencyProvider[] {
  if (mutableProviders) return mutableProviders;
  const claims: Readonly<Record<string, RouteIdClaims>> = routeIds.agencies;
  baselineProviders ??= Object.freeze(
    agencyCatalog.map((definition) =>
      createAgencyProvider({ ...definition, routeIdClaims: claims[definition.manifest.id] }),
    ),
  );
  for (const provider of baselineProviders) {
    validateProvider(provider);
  }
  mutableProviders = [...baselineProviders];
  return mutableProviders;
}

export function dangerouslyRegisterProvider(provider: AgencyProvider): void {
  validateProvider(provider);
  const providers = registeredProviders();
  if (!providers.some((p) => p.manifest.id === provider.manifest.id)) {
    providers.push(provider);
  }
}

export function dangerouslyResetProviders(): void {
  const providers = registeredProviders();
  providers.splice(0, providers.length, ...(baselineProviders ?? []));
}

export function allProviders(): readonly AgencyProvider[] {
  return registeredProviders();
}

export function getAgencyById(id: string): AgencyProvider | undefined {
  return registeredProviders().find((p) => p.manifest.id === id);
}

type RegisteredResolutionInput = Omit<ResolveEffectiveAgencyInput, "providers">;

function resolveRegisteredAgency(input: RegisteredResolutionInput): {
  readonly providers: readonly AgencyProvider[];
  readonly snapshot: EffectiveAgencySnapshot;
} {
  const providers = allProviders();
  return {
    providers,
    snapshot: resolveEffectiveAgency({ ...input, providers }),
  };
}

/** Point resolution adapter for app-shell callers using the registered agencies. */
export function resolveAgencyAtPoint(point: { lat: number; lon: number }): EffectiveAgencySnapshot {
  return resolveRegisteredAgency({
    point,
    selection: "auto",
    locationState: { status: "granted", source: "gps" },
  }).snapshot;
}

/** Honest declared-bounds check for app-shell callers using the registered agencies. */
export function isPointCovered(point: { lat: number; lon: number }): boolean {
  return isPointCoveredByProviders(point, allProviders());
}

/**
 * Smallest-bounding-box-wins selection for the agency picker.
 * Ranking policy lives in core (`rankAgenciesForPoint`); this adapter
 * only maps declared coverage IDs into providers.
 */
export function getAgenciesForPoint(lat: number, lon: number): readonly AgencyProvider[] {
  const resolved = resolveRegisteredAgency({
    point: { lat, lon },
    selection: "auto",
    locationState: { status: "granted", source: "gps" },
  });
  return resolved.snapshot.coveringIds
    .map((id) => resolved.providers.find((p) => p.manifest.id === id))
    .filter((p): p is AgencyProvider => p !== undefined);
}

/** Legacy operational default for server callers; point resolution never invents coverage. */
export function getActiveAgency(): AgencyProvider;
export function getActiveAgency(
  point: { lat: number; lon: number } | undefined,
): AgencyProvider | undefined;
export function getActiveAgency(point?: { lat: number; lon: number }): AgencyProvider | undefined {
  if (arguments.length > 0) {
    if (!point) return undefined;
    const id = resolveAgencyAtPoint(point).automaticAgencyId;
    return id ? getAgencyById(id) : undefined;
  }
  const providers = registeredProviders();
  const active = providers.find((p) => p.manifest.status === "active") ?? providers[0];
  if (!active) throw new Error("No agency providers registered");
  return active;
}
