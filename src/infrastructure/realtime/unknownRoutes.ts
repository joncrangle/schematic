import type { RealtimeFeedConfig, SchematicStationIndexEntry } from "~/agencies/types";
import { routeIdsMatch } from "~/domain/surface/routeIds";

/** Below this many trips, one route the station index misses could read as a renumbering. */
export const MIN_TRIPS = 3;

/**
 * The routes of a board's live trips, when most are routes the agency doesn't know. A route
 * calling at the agency's own stops is in its station index, so this means the feed renumbered
 * its routes: the board is missing buses, and "no departures" would be false.
 *
 * Callers pass only calls at the agency's stops, scoped to its own trips for a shared feed and
 * without the feed's `partnerRouteIds`.
 */
export function unknownRoutes(
  calls: Iterable<{ readonly tripId?: string; readonly routeId?: string }>,
  isKnown: (routeId: string) => boolean,
): readonly string[] | undefined {
  const trips = new Map<string, string>();
  for (const { tripId, routeId } of calls) if (tripId && routeId) trips.set(tripId, routeId);
  if (trips.size < MIN_TRIPS) return undefined;
  const unknown = [...trips.values()].filter((routeId) => !isKnown(routeId));
  return unknown.length * 2 > trips.size ? [...new Set(unknown)] : undefined;
}

/**
 * Whether most live trips at the agency's stops have no route to show them under: the feed names
 * none, and the stored timetable, which would, lacks the trips. The operator has republished it.
 */
export function mostlyUnrouted(
  routed: ReadonlySet<string>,
  unrouted: ReadonlySet<string>,
): boolean {
  const total = routed.size + unrouted.size;
  return total >= MIN_TRIPS && unrouted.size * 2 > total;
}

/** Whether a feed's route ID is one the station index or the route map names. */
export function knownRouteTest(
  stations: readonly SchematicStationIndexEntry[],
  routeLineMap: Readonly<Record<string, string>> = {},
): (routeId: string) => boolean {
  const known = [
    ...new Set([
      ...stations.flatMap(({ lines, departureRouteIds = [] }) => [...lines, ...departureRouteIds]),
      ...Object.keys(routeLineMap),
    ]),
  ];
  const results = new Map<string, boolean>();
  return (routeId) => {
    let result = results.get(routeId);
    if (result === undefined) {
      const mapped = routeLineMap[routeId] ?? routeId;
      result = known.some((id) => routeIdsMatch(id, routeId) || routeIdsMatch(id, mapped));
      results.set(routeId, result);
    }
    return result;
  };
}

/** Whether a live call is on a route of another agency that the operator runs, by its feeds. */
export function partnerRouteTest(
  feeds: readonly RealtimeFeedConfig[],
): (routeId?: string) => boolean {
  const partner = new Set(
    feeds.flatMap((feed) => (feed.kind === "trip_updates" ? (feed.partnerRouteIds ?? []) : [])),
  );
  return (routeId) => routeId !== undefined && partner.has(routeId);
}
