import type { SourceAgencyScope } from "~/domain/surface/boarding";
import { claimsRoute } from "~/domain/surface/seededRouteIds";

export interface AlertSelector {
  readonly agencyId?: string;
  /** The selector's own route, else the one its trip names or resolves to. */
  readonly routeId?: string;
  /** The route came from a seeded trip, so it is canonical rather than raw. */
  readonly routeFromTrip?: boolean;
  readonly tripId?: string;
  readonly stopId?: string;
}

/** Whether a shared feed's alert selector concerns this agency. */
export function admitsAlertSelector(scope: SourceAgencyScope, selector: AlertSelector): boolean {
  const { agencyId, routeId, tripId, stopId } = selector;
  const included = scope.includedRouteIds;
  if (agencyId && scope.agencyIds) {
    if (!scope.agencyIds.has(agencyId)) return false;
    // Without an include list the operator is authoritative, even for routes newer than the seed.
    if (!included) return true;
  }
  if (routeId) {
    // The exclude list holds raw feed ids, so it cannot judge a canonical trip route.
    if (!selector.routeFromTrip && scope.excludedRouteIds?.has(routeId)) return false;
    if (selector.routeFromTrip) return scope.routeIds.has(routeId);
    if (!included)
      return (
        scope.routeIds.has(routeId) ||
        claimsRoute(scope.routeIdClaims, routeId, (route) => scope.routeIds.has(route))
      );
    return included.has(routeId);
  }
  if (stopId) return scope.stopIds.has(stopId);
  return !tripId;
}
