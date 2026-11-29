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
  // A catalog route keeps its own label even when the map folds it into another line.
  return (
    naming?.routeShortNames?.[id] ??
    seeded?.(id) ??
    riderLineName(canonicalAlertRouteId(routeId, naming), naming, seeded)
  );
}

/** Digits, separators, or no capital or uncased letter: an identifier, not a published name. */
function looksLikeFeedId(value: string): boolean {
  return !/\s/u.test(value) && (/[\d_:]/u.test(value) || !/[\p{Lu}\p{Lt}\p{Lo}]/u.test(value));
}

/** The station's public name, or undefined when all the alert holds is a feed stop ID. */
export function riderStationName(station: AgencyStationReference | undefined): string | undefined {
  if (!station) return undefined;
  if (station.stationId) return station.stationName;
  return looksLikeFeedId(station.stationName.trim()) ? undefined : station.stationName;
}

export function riderStationNames(
  stations: readonly AgencyStationReference[] | undefined,
): readonly string[] {
  return [...new Set((stations ?? []).flatMap((station) => riderStationName(station) ?? []))];
}
