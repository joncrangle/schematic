/**
 * Raw `route_id`s an agency's timetables have published, what each stands for, and the last
 * service date of the latest timetable to say so. An agency that files routes under their short
 * names lists every ID with its route; any other lists only IDs its manifest doesn't know, with
 * their line.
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

/**
 * Adds an agency's renumbered routes to its `routeLineMap`, which wins over them. Its rules may
 * name routes only by raw ID, so `ruleRoutes` gives each new ID one of its line's to be read as.
 */
export function withRenumberedLines(
  claims: RouteIdClaims,
  declared: Readonly<Record<string, string>> = {},
  hasRule: (routeId: string) => boolean = () => false,
): {
  readonly routeLineMap: Readonly<Record<string, string>>;
  readonly ruleRoutes: ReadonlyMap<string, string>;
} {
  const lines = new Map(
    Object.entries(claims).flatMap(([rawId, claimed]) => {
      const [line, other] = Object.keys(claimed);
      return line && other === undefined && !Object.hasOwn(declared, rawId)
        ? [[rawId, line] as const]
        : [];
    }),
  );
  const ruleRoute = (line: string) =>
    [line, ...Object.keys(declared).filter((id) => declared[id] === line)].find(hasRule) ?? line;
  return {
    routeLineMap: { ...Object.fromEntries(lines), ...declared },
    ruleRoutes: new Map([...lines].map(([rawId, line]) => [rawId, ruleRoute(line)])),
  };
}
