import type { AgencyManifest, AgencyStationReference } from "~/agencies/types";
import { normalizeRouteId } from "~/domain/routeId";
import { translateRawRouteId } from "~/domain/surface/routeIds";

/** The manifest declarations that turn feed route IDs into public labels. */
export type RouteNaming = Pick<AgencyManifest, "routeShortNames" | "alertInterpretation">;

export type SeededShortName = (routeId: string) => string | undefined;

/** The public label for an ID already in the map's own line namespace. */
export function riderLineName(
  lineId: string,
  naming?: RouteNaming,
  seeded?: SeededShortName,
): string {
  return naming?.routeShortNames?.[lineId] ?? seeded?.(lineId) ?? lineId;
}

/** The canonical route behind a feed route ID, or the ID itself when nothing maps it. */
export function canonicalAlertRouteId(routeId: string, naming?: RouteNaming): string {
  return translateRawRouteId(
    normalizeRouteId(routeId, naming?.alertInterpretation?.routeIdNormalization),
    naming?.alertInterpretation?.routeLineMap,
  );
}

/** The public label for a feed or catalog route ID. */
export function riderRouteName(
  routeId: string,
  naming?: RouteNaming,
  seeded?: SeededShortName,
): string {
  const id = normalizeRouteId(routeId, naming?.alertInterpretation?.routeIdNormalization);
  const published = seeded?.(id);
  // A catalog route keeps its own label even when the map folds it into another line.
  return (
    naming?.routeShortNames?.[id] ??
    // A seeded name that only repeats the ID names nothing.
    (published !== id ? published : undefined) ??
    riderLineName(canonicalAlertRouteId(routeId, naming), naming, seeded)
  );
}

/** The station's public name, or undefined when all the alert holds is a feed stop ID. */
export function riderStationName(station: AgencyStationReference | undefined): string | undefined {
  return station?.unresolvedStopId ? undefined : station?.stationName;
}

export function riderStationNames(
  stations: readonly AgencyStationReference[] | undefined,
): readonly string[] {
  return [...new Set((stations ?? []).flatMap((station) => riderStationName(station) ?? []))];
}
