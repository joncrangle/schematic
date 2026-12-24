import type { AgencyManifest, SchematicStationIndexEntry } from "~/agencies/types";
import { canonicalAlertRouteId } from "~/domain/riderNames";
import { declaredRouteType } from "~/domain/surface/types";
import { runModes, type RunMode } from "./wholeServiceStop";

interface ModeRouteSources {
  readonly manifest?: Partial<
    Pick<AgencyManifest, "alertInterpretation" | "modes" | "routeInterpretation">
  >;
  readonly drawnLineIds: readonly string[];
  readonly stationIndex?: readonly SchematicStationIndexEntry[];
  /** Every route the static feed lists, without which undrawn bus routes go unseen. */
  readonly knownRouteIds?: ReadonlySet<string>;
}

/**
 * The routes of some of an agency's modes, or undefined where they can't all be told, so a
 * notice about them never leaves one out. A route no rule gives a mode counts as a bus.
 */
export function routesOfModes(
  modes: readonly RunMode[],
  { manifest, drawnLineIds, stationIndex, knownRouteIds }: ModeRouteSources,
): { readonly lineIds: readonly string[]; readonly routeIds: readonly string[] } | undefined {
  if (modes.includes("bus") && !knownRouteIds?.size) return undefined;
  const { alertInterpretation, routeInterpretation } = manifest ?? {};
  const published = [
    ...(routeInterpretation?.routeTypeRules ?? []).flatMap((rule) => rule.routeIds ?? []),
    ...Object.keys(alertInterpretation?.routeLineMap ?? {}),
    ...(alertInterpretation?.lineIds ?? []),
    ...drawnLineIds,
    ...(stationIndex ?? []).flatMap((station) => station.departureRouteIds ?? []),
    ...(knownRouteIds ?? []),
  ];
  const typesByRoute = new Map<string, Set<RunMode>>();
  for (const id of published) {
    const route = canonicalAlertRouteId(id, { alertInterpretation });
    const types = typesByRoute.get(route) ?? new Set();
    const type = declaredRouteType(id, routeInterpretation);
    if (type) types.add(runModes([type])[0]!);
    typesByRoute.set(route, types);
  }
  const routeIds = [...typesByRoute].flatMap(([route, types]) =>
    modes.some((mode) => types.has(mode) || (mode === "bus" && types.size === 0)) ? [route] : [],
  );
  const found = new Set(routeIds.flatMap((route) => [...typesByRoute.get(route)!]));
  if (!modes.every((mode) => mode === "bus" || found.has(mode))) return undefined;
  const drawn = new Set([...drawnLineIds, ...(alertInterpretation?.lineIds ?? [])]);
  return { lineIds: routeIds.filter((route) => drawn.has(route)), routeIds };
}
