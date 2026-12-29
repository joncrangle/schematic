/**
 * For an agency that files routes under their short names: each raw `route_id` its timetables
 * have published, the route each gave it to, and the last service date of the latest to do so.
 */
export type RouteIdClaims = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** Whether the timetables gave a raw ID to any of these routes. */
export function claimsRoute(
  claims: RouteIdClaims | undefined,
  rawId: string,
  isWanted: (route: string) => boolean,
): boolean {
  return Object.keys(claims?.[rawId] ?? {}).some(isWanted);
}

/** Each raw ID's own route, leaving out an ID that names two routes or is itself a route's name. */
export function routesByRawId(claims: RouteIdClaims = {}): ReadonlyMap<string, string> {
  const names = new Set(Object.values(claims).flatMap((routes) => Object.keys(routes)));
  return new Map(
    Object.entries(claims).flatMap(([rawId, claimed]) => {
      const [route, other] = Object.keys(claimed);
      return route && other === undefined && !names.has(rawId) ? [[rawId, route] as const] : [];
    }),
  );
}

/**
 * Adds the raw IDs to the manifest's `routeLineMap`, which wins over them. An ID that
 * timetables give to different routes is left out, as is one that already names a route:
 * the map is applied to route names too.
 */
export function withSeededRouteIds(
  claims: RouteIdClaims | undefined,
  declared: {
    readonly routeLineMap?: Readonly<Record<string, string>>;
    readonly routeShortNames?: Readonly<Record<string, string>>;
    readonly routeNames: Iterable<string>;
  },
): Readonly<Record<string, string>> | undefined {
  const { routeLineMap = {}, routeShortNames = {} } = declared;
  const names = new Set([
    ...declared.routeNames,
    ...Object.values(routeLineMap),
    ...Object.keys(routeShortNames),
    ...Object.values(claims ?? {}).flatMap((routes) => Object.keys(routes)),
  ]);
  const seeded = Object.entries(claims ?? {}).flatMap(([rawId, claimed]) => {
    const [route, other] = Object.keys(claimed);
    return route && other === undefined && !names.has(rawId)
      ? [[rawId, routeLineMap[route] ?? route] as const]
      : [];
  });
  if (seeded.length === 0) return declared.routeLineMap;
  return { ...Object.fromEntries(seeded), ...routeLineMap };
}
