import type { RouteTopology } from "./topologySource";

/**
 * Compares feed route IDs with the canonical IDs declared by static topology.
 * Some GTFS feeds version route IDs (for example, `date-LW`) while exposing
 * the stable public line designator (`LW`) as `short_name`.
 */
export function canonicalRouteId(
  routeId: string | undefined,
  routes: readonly Pick<RouteTopology, "routeId" | "shortName">[],
): string | undefined {
  const value = routeId?.trim();
  if (!value) return undefined;
  const normalized = value.toUpperCase();
  const exact = routes.find(
    (route) =>
      route.routeId.toUpperCase() === normalized || route.shortName.toUpperCase() === normalized,
  );
  if (exact) return exact.routeId;

  const suffix = normalized.slice(normalized.lastIndexOf("-") + 1);
  const suffixed = routes.find((route) => route.shortName.toUpperCase() === suffix);
  return suffixed?.routeId;
}

export function routeIdsMatch(left: string | undefined, right: string | undefined): boolean {
  const leftValue = left?.trim().toUpperCase();
  const rightValue = right?.trim().toUpperCase();
  if (!leftValue || !rightValue) return false;
  return (
    leftValue === rightValue ||
    leftValue.slice(leftValue.lastIndexOf("-") + 1) === rightValue ||
    rightValue.slice(rightValue.lastIndexOf("-") + 1) === leftValue
  );
}

/**
 * The line a shared-hub board files one of an agency's own routes under. A dash
 * suffix stands for the route only where the agency's data vouches for it, as in
 * `date-LW`; `1-CAM` and UUIDs otherwise stay whole.
 */
export function boardLineId(
  route: { readonly id: string; readonly shortName: string },
  routeLineMap: Readonly<Record<string, string>> | undefined,
  declaredIds: ReadonlySet<string>,
): string {
  const { id, shortName } = route;
  if (routeLineMap?.[id]) return routeLineMap[id];
  if (declaredIds.has(id)) return id;
  const suffix = id.slice(id.lastIndexOf("-") + 1);
  const mapped = routeLineMap?.[suffix];
  if (mapped) return mapped;
  return suffix === shortName || declaredIds.has(suffix) ? suffix : id;
}

/** `routeIdsMatch` against a whole route list, in constant time per lookup. */
export function routeIdMatcher(routeIds: Iterable<string>): (routeId: string) => boolean {
  const suffixOf = (value: string) => value.slice(value.lastIndexOf("-") + 1);
  const full = new Set<string>();
  const suffixes = new Set<string>();
  for (const routeId of routeIds) {
    const value = routeId.trim().toUpperCase();
    if (!value) continue;
    full.add(value);
    suffixes.add(suffixOf(value));
  }
  return (routeId) => {
    const value = routeId.trim().toUpperCase();
    return value !== "" && (full.has(value) || full.has(suffixOf(value)) || suffixes.has(value));
  };
}

/**
 * Translates a raw GTFS-RT route ID through an agency's manifest map to the
 * canonical agency-local route ID. Mirrors station interpretation
 * (`genericStationsSource`): exact hit first, then the dash-suffix form, each
 * with a lowercase fallback. No mapping means trim identity.
 *
 * One translation, one place: the realtime source normalises vehicle and
 * arrival route IDs through it, and the map shell resolves the line it is
 * drawing through it, so a route cannot be folded for one and not the other.
 */
export function translateRawRouteId(
  routeId: string,
  routeLineMap: Readonly<Record<string, string>> | undefined,
): string {
  const trimmed = routeId.trim();
  if (!trimmed || !routeLineMap) return trimmed;
  const direct = routeLineMap[trimmed] ?? routeLineMap[trimmed.toLowerCase()];
  if (direct?.trim()) return direct.trim();
  const stripped = trimmed.slice(trimmed.lastIndexOf("-") + 1).trim();
  if (stripped !== trimmed) {
    const viaSuffix = routeLineMap[stripped] ?? routeLineMap[stripped.toLowerCase()];
    if (viaSuffix?.trim()) return viaSuffix.trim();
  }
  return trimmed;
}

/**
 * The routes of each line that several public names share, by route ID. Names
 * differing only in case, accents or punctuation are one.
 */
export function namedRoutesByLine(
  routes: readonly { readonly id: string; readonly line: string; readonly name: string }[],
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const fold = (name: string) =>
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  return new Map(
    [...new Set(routes.map((route) => route.line))].flatMap((line) => {
      const spelled = new Map<string, string>();
      const named = new Map<string, string>();
      for (const route of routes) {
        if (route.line !== line || !fold(route.name)) continue;
        const name = spelled.get(fold(route.name)) ?? route.name;
        spelled.set(fold(route.name), name);
        named.set(route.id, name);
      }
      return spelled.size > 1 ? [[line, named] as const] : [];
    }),
  );
}
