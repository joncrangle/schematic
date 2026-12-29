import type { TripRoute } from "~/domain/surface/boarding";
import { claimsRoute, type RouteIdClaims } from "~/domain/surface/seededRouteIds";

/**
 * Shared feeds may only contribute trips proven to belong to the seeded routes. Where routes are
 * filed by short name, a raw ID the timetables gave the trip's route is read as that route.
 */
export function selectSeededTrips<T extends { readonly tripId?: string; readonly routeId: string }>(
  values: readonly T[],
  trips: ReadonlyMap<string, TripRoute> | undefined,
  claims?: RouteIdClaims,
): T[] {
  if (!trips) throw new Error("Shared feed scoping requires seeded trip membership");
  return values.flatMap((value) => {
    const trip = value.tripId ? trips.get(value.tripId) : undefined;
    if (!trip) return [];
    if (trip.routeId === value.routeId) return [value];
    return claimsRoute(claims, value.routeId, (route) => route === trip.routeId)
      ? [{ ...value, routeId: trip.routeId }]
      : [];
  });
}
