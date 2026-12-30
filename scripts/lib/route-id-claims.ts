import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgencyProvider } from "~/agencies/types";
import type { RouteIdClaims } from "~/domain/surface/seededRouteIds";
import { readGtfsArchive, processArchiveCsv } from "~/infrastructure/gtfs/archive";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { gtfsRouteSelection, gtfsTopologyRouteId } from "~/infrastructure/gtfs/routeScope";
import { lastServiceDate } from "~/infrastructure/gtfs/serviceExpiry";
import { formatJsonLikeFormatter } from "./json-format";

export const ROUTE_ID_CATALOG = "src/generated/route-ids.json";

/** The line each public route name led to when last published, for IDs that change later. */
export const LINE_NAME_CATALOG = "src/generated/line-names.json";

type LineNames = Readonly<Record<string, string>>;

interface PublishedRoute {
  readonly rawId: string;
  /** The ID topology files it under. */
  readonly route: string;
  readonly name: string;
}

export interface RouteIdCatalog {
  readonly version: 1;
  readonly agencies: Readonly<Record<string, RouteIdClaims>>;
}

/** Every route the agency's timetable publishes. */
async function publishedRoutes(
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
): Promise<readonly PublishedRoute[]> {
  const selected = gtfsRouteSelection(config);
  const rows: PublishedRoute[] = [];
  for (const [source, buffer] of archives.entries())
    await processArchiveCsv(
      readGtfsArchive(buffer, config.feedIdentities?.[source]),
      "routes.txt",
      ["route_id"],
      (get) => {
        const rawId = get("route_id");
        const route = gtfsTopologyRouteId(get, config.routeIdField);
        const name = get("route_short_name") || get("route_long_name");
        if (rawId && route && selected(get)) rows.push({ rawId, route, name });
      },
    );
  return rows;
}

/** Adds this timetable's claims and forgets those of timetables that have ended. */
export function mergeRouteIdClaims(
  committed: RouteIdClaims,
  published: readonly (readonly [string, string])[],
  until: string,
  today: string,
): RouteIdClaims {
  const claims = new Map<string, Map<string, string>>();
  for (const [rawId, routes] of Object.entries(committed))
    for (const [route, end] of Object.entries(routes))
      if (end >= today) claims.set(rawId, (claims.get(rawId) ?? new Map()).set(route, end));
  for (const [rawId, route] of published) {
    const routes = claims.get(rawId) ?? new Map<string, string>();
    const end = routes.get(route);
    claims.set(rawId, routes.set(route, end && end > until ? end : until));
  }
  return Object.fromEntries(
    [...claims]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rawId, routes]) => [rawId, Object.fromEntries([...routes].sort())]),
  );
}

export function readRouteIdCatalog(root: string): RouteIdCatalog {
  const file = resolve(root, ROUTE_ID_CATALOG);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as RouteIdCatalog)
    : { version: 1, agencies: {} };
}

/**
 * The line of each published ID the manifest doesn't know, from its public name, and the names
 * to remember. A name shared with a route on no line is forgotten: it doesn't tell them apart.
 */
export function renumberedLines(
  published: readonly Pick<PublishedRoute, "rawId" | "name">[],
  lineOf: (rawId: string) => string | undefined,
  claims: RouteIdClaims,
  remembered: LineNames,
): { readonly lines: readonly (readonly [string, string])[]; readonly names: LineNames } {
  const lines: [string, string][] = [];
  const found = new Map<string, Set<string | undefined>>();
  for (const { rawId, name } of published) {
    const known = lineOf(rawId);
    const line = known ?? Object.keys(claims[rawId] ?? {})[0] ?? remembered[name];
    if (!known && line) lines.push([rawId, line]);
    if (name) found.set(name, (found.get(name) ?? new Set()).add(line));
  }
  const names = new Map(Object.entries(remembered));
  for (const [name, [line, ...others]] of found)
    if (line && others.length === 0) names.set(name, line);
    else names.delete(name);
  return { lines, names: Object.fromEntries([...names].sort(([a], [b]) => a.localeCompare(b))) };
}

/** The line a raw ID has in the manifest as written, before any recorded ID is added. */
export function declaredLine(
  { manifest, schematic }: AgencyProvider,
  claims: RouteIdClaims,
): (rawId: string) => string | undefined {
  const { lineIds = [], routeLineMap = {} } = manifest.alertInterpretation ?? {};
  const lines = new Set([...lineIds, ...(schematic?.lines.map(({ id }) => id) ?? [])]);
  return (rawId) => {
    if (Object.hasOwn(claims, rawId)) return undefined;
    const line = routeLineMap[rawId] ?? rawId;
    return lines.has(line) ? line : undefined;
  };
}

function readLineNames(root: string): Readonly<Record<string, LineNames>> {
  const file = resolve(root, LINE_NAME_CATALOG);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { agencies: Record<string, LineNames> }).agencies
    : {};
}

/** Writes a catalog with one agency's entry replaced, leaving out agencies with nothing in it. */
function writeCatalog<T extends object>(
  file: string,
  committed: Readonly<Record<string, T>>,
  agencyId: string,
  entry: T,
): void {
  if (JSON.stringify(entry) === JSON.stringify(committed[agencyId] ?? {})) return;
  const agencies = Object.entries({ ...committed, [agencyId]: entry })
    .filter(([, value]) => Object.keys(value).length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${formatJsonLikeFormatter({ version: 1, agencies: Object.fromEntries(agencies) })}\n`,
  );
}

/**
 * Records the raw IDs of an agency that files routes under their short names, or, for any other,
 * those of lines the operator has renumbered.
 */
export async function recordRouteIds(
  root: string,
  provider: AgencyProvider,
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
  now: number,
): Promise<void> {
  const agencyId = provider.manifest.id;
  // Yesterday in UTC, so a timetable's last evening is over everywhere before its IDs go.
  const today = new Date(now - 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const published = await publishedRoutes(archives, config);
  const until = (await lastServiceDate(archives, config)) ?? today;
  const { agencies } = readRouteIdCatalog(root);
  const claims = agencies[agencyId] ?? {};
  let rows = published.map(({ rawId, route }) => [rawId, route] as const);
  if (config.routeIdField !== "short_name") {
    const lineNames = readLineNames(root);
    const { lines, names } = renumberedLines(
      published,
      declaredLine(provider, claims),
      claims,
      lineNames[agencyId] ?? {},
    );
    writeCatalog(resolve(root, LINE_NAME_CATALOG), lineNames, agencyId, names);
    rows = [...lines];
  }
  writeCatalog(
    resolve(root, ROUTE_ID_CATALOG),
    agencies,
    agencyId,
    mergeRouteIdClaims(claims, rows, until, today),
  );
}
