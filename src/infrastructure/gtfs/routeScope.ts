import type { GtfsProjectionConfig } from "./config";

export type GtfsRouteScope = Pick<
  GtfsProjectionConfig,
  "routeTypes" | "sourceAgencyIds" | "excludedRouteIds"
>;

/** Which `routes.txt` rows belong to an agency; every published static product must agree. */
export function gtfsRouteScope(scope: GtfsRouteScope): (get: (field: string) => string) => boolean {
  const excluded = new Set(scope.excludedRouteIds);
  return (get) =>
    (!scope.sourceAgencyIds || scope.sourceAgencyIds.includes(get("agency_id"))) &&
    scope.routeTypes.has(Number.parseInt(get("route_type"), 10)) &&
    !excluded.has(get("route_id"));
}
