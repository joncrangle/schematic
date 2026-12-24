import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RouteIdClaims } from "~/domain/surface/seededRouteIds";
import { readGtfsArchive, processArchiveCsv } from "~/infrastructure/gtfs/archive";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { gtfsRouteSelection, gtfsTopologyRouteId } from "~/infrastructure/gtfs/routeScope";
import { lastServiceDate } from "~/infrastructure/gtfs/serviceExpiry";

export const ROUTE_ID_CATALOG = "src/generated/route-ids.json";

export interface RouteIdCatalog {
  readonly version: 1;
  readonly agencies: Readonly<Record<string, RouteIdClaims>>;
}

/** Every `[route_id, route]` row the agency's timetable publishes. */
async function publishedRouteIds(
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
): Promise<readonly (readonly [string, string])[]> {
  const selected = gtfsRouteSelection(config);
  const rows: [string, string][] = [];
  for (const [source, buffer] of archives.entries())
    await processArchiveCsv(
      readGtfsArchive(buffer, config.feedIdentities?.[source]),
      "routes.txt",
      ["route_id"],
      (get) => {
        const rawId = get("route_id");
        const route = gtfsTopologyRouteId(get, config.routeIdField);
        if (rawId && route && selected(get)) rows.push([rawId, route]);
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

/** Records the raw route IDs of an agency that files routes under their short names. */
export async function recordRouteIds(
  root: string,
  agencyId: string,
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
  now: number,
): Promise<void> {
  if (config.routeIdField !== "short_name") return;
  const today = new Date(now).toISOString().slice(0, 10);
  const published = await publishedRouteIds(archives, config);
  const until = (await lastServiceDate(archives, config)) ?? today;
  const catalog = readRouteIdCatalog(root);
  const agencies = {
    ...catalog.agencies,
    [agencyId]: mergeRouteIdClaims(catalog.agencies[agencyId] ?? {}, published, until, today),
  };
  writeFileSync(
    resolve(root, ROUTE_ID_CATALOG),
    `${JSON.stringify(
      {
        version: 1,
        agencies: Object.fromEntries(
          Object.entries(agencies).sort(([a], [b]) => a.localeCompare(b)),
        ),
      },
      null,
      2,
    )}\n`,
  );
}
