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

/**
 * Whether a line ID is already what riders call it: the manifest names it, its drawn
 * line's name carries it, or other route IDs fold onto it.
 */
export function isRiderLineId(lineId: string, naming?: RouteNaming, lineName?: string): boolean {
  return (
    Boolean(naming?.routeShortNames?.[lineId]) ||
    Boolean(lineName?.split(/\s+/).includes(lineId)) ||
    Object.entries(naming?.alertInterpretation?.routeLineMap ?? {}).some(
      ([routeId, line]) => line === lineId && routeId !== lineId,
    )
  );
}

/**
 * A station badge's name. Boards can hold a route under the feed's own ID, so the
 * seeded short name stands in for an ID riders don't use.
 */
export function stationBadgeName(
  lineId: string,
  naming?: RouteNaming,
  seeded?: SeededShortName,
  lineName?: string,
): string {
  if (isRiderLineId(lineId, naming, lineName)) return naming?.routeShortNames?.[lineId] ?? lineId;
  const published = seeded?.(lineId);
  // `1` stays `1` where the feed pads it to `001`.
  const unpadded = (name: string) => name.replace(/^0+(?=\d)/, "");
  return published && unpadded(published) !== unpadded(lineId) ? published : lineId;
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

/**
 * The name push text gives a route. Seeded names stand in only where the manifest
 * would leave the ID, so no other wording changes.
 */
export function pushRouteName(
  routeId: string,
  naming?: RouteNaming,
  seeded?: SeededShortName,
): string {
  const named = riderRouteName(routeId, naming);
  return named === normalizeRouteId(routeId, naming?.alertInterpretation?.routeIdNormalization)
    ? stationBadgeName(named, naming, seeded)
    : named;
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
