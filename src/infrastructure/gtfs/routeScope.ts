import type { GtfsProjectionConfig } from "./config";

export type GtfsRouteScope = Pick<
  GtfsProjectionConfig,
  "routeTypes" | "sourceAgencyIds" | "includedRouteIds" | "excludedRouteIds"
>;

type RouteSelection = Omit<GtfsRouteScope, "routeTypes">;

/** The manifest's own selection of `routes.txt` rows, whatever their mode. */
export function gtfsRouteSelection(
  scope: RouteSelection,
): (get: (field: string) => string) => boolean {
  const included = scope.includedRouteIds && new Set(scope.includedRouteIds);
  const excluded = new Set(scope.excludedRouteIds);
  return (get) =>
    (!scope.sourceAgencyIds || scope.sourceAgencyIds.includes(get("agency_id"))) &&
    (!included || included.has(get("route_id"))) &&
    !excluded.has(get("route_id"));
}

/** Which `routes.txt` rows belong to an agency; every published static product must agree. */
export function gtfsRouteScope(scope: GtfsRouteScope): (get: (field: string) => string) => boolean {
  const selected = gtfsRouteSelection(scope);
  return (get) => selected(get) && scope.routeTypes.has(Number.parseInt(get("route_type"), 10));
}
