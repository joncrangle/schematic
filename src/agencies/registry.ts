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
export type { InterchangeHub, InterchangeEndpoint } from "~/domain/map/Interchange";

interface RegistryEntry {
  readonly id: string;
  readonly status: string;
  readonly provider: () => AgencyProvider;
}

function registryEntry(
  { id, status }: Pick<AgencyProvider["manifest"], "id"> & { readonly status: string },
  build: () => AgencyProvider,
  isValidated = false,
): RegistryEntry {
  let provider: AgencyProvider | undefined;
  return {
    id,
    status,
    provider: () => {
      if (provider) return provider;
      const built = build();
      if (!isValidated) validateProvider(built);
      return (provider = built);
    },
  };
}

// Building and validating every provider costs a new isolate most of a second,
// and most requests name one agency, so each provider is built on its first
// read. The server build validates every agency it packs; unpacked agencies are
// validated here, so a malformed one throws before anything serves it.
let baselineEntries: readonly RegistryEntry[] | undefined;
let entries: RegistryEntry[] | undefined;
let entriesById = new Map<string, RegistryEntry>();
let builtProviders: readonly AgencyProvider[] | undefined;

function setEntries(next: readonly RegistryEntry[]): RegistryEntry[] {
  entries = [...next];
  entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  builtProviders = undefined;
  return entries;
}

function registeredEntries(): readonly RegistryEntry[] {
  if (entries) return entries;
  const claims: Readonly<Record<string, RouteIdClaims>> = routeIds.agencies;
  baselineEntries ??= agencyCatalog.map((definition) => {
    const id = definition.header?.id ?? definition.manifest.id;
    const status = definition.header?.status ?? definition.manifest.status;
    const { isValidated } = definition;
    return registryEntry(
      { id, status },
      () =>
        createAgencyProvider({
          manifest: definition.manifest,
          schematic: definition.schematic,
          routeIdClaims: claims[id],
          isValidated,
        }),
      isValidated,
    );
  });
  return setEntries(baselineEntries);
}

export function dangerouslyRegisterProvider(provider: AgencyProvider): void {
  validateProvider(provider);
  const registered = registeredEntries();
  if (!entriesById.has(provider.manifest.id)) {
    setEntries([...registered, registryEntry(provider.manifest, () => provider)]);
  }
}

export function dangerouslyResetProviders(): void {
  registeredEntries();
  setEntries(baselineEntries ?? []);
}

/** Every registered id in registry order, without building a provider. */
export function allAgencyIds(): readonly string[] {
  return registeredEntries().map(({ id }) => id);
}

export function isRegisteredAgency(id: string): boolean {
  registeredEntries();
  return entriesById.has(id);
}

/** Builds every provider. Read one agency through `getAgencyById` instead where that is enough. */
export function allProviders(): readonly AgencyProvider[] {
  const registered = registeredEntries();
  return (builtProviders ??= registered.map((entry) => entry.provider()));
}

export function getAgencyById(id: string): AgencyProvider | undefined {
  registeredEntries();
  return entriesById.get(id)?.provider();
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
  const registered = registeredEntries();
  const active = registered.find(({ status }) => status === "active") ?? registered[0];
  if (!active) throw new Error("No agency providers registered");
  return active.provider();
}
