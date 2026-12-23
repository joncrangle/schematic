export interface SharedLineNumbersInput {
  /** The drawn line a feed or catalog route ID folds onto. */
  readonly lineOf: (routeId: string) => string | undefined;
  readonly routeLineMap?: Readonly<Record<string, string>>;
  readonly routeShortNames?: Readonly<Record<string, string>>;
  /** Published short name of every seeded route, by route ID. */
  readonly seeded: ReadonlyMap<string, string>;
}

/** Whether the line's own ID is built from the name: `40-45` from `40`, or `8` from `8A`. */
function lineNames(lineId: string, name: string): boolean {
  return lineId
    .split(/[^\p{L}\p{N}]+/u)
    .some(
      (token) => token === name || (/^\d+$/.test(token) && name.match(/^\d+(?=\D)/)?.[0] === token),
    );
}

/**
 * The public number of a route that shares its drawn line with differently numbered
 * routes. Undefined for a line drawn for one number, and for an ID no rider sees.
 */
export function sharedLineNumbers(
  input: SharedLineNumbersInput,
): (routeId: string) => string | undefined {
  const { lineOf, routeLineMap = {}, routeShortNames = {}, seeded } = input;
  const publicName = (routeId: string): string | undefined => {
    const declared = routeShortNames[routeId];
    if (declared) return declared;
    const published = seeded.get(routeId);
    if (!published || published !== routeId) return published || undefined;
    // Seeding fills a missing short name with the ID, so a bare ID needs the line to vouch for it.
    const line = lineOf(routeId);
    if (!line) return undefined;
    return seeded.get(line) === line || lineNames(line, published) ? published : undefined;
  };
  const numbersByLine = new Map<string, Set<string>>();
  for (const id of new Set([...seeded.keys(), ...Object.keys(routeLineMap)])) {
    const line = lineOf(id);
    const name = publicName(id);
    if (!line || !name) continue;
    numbersByLine.set(line, (numbersByLine.get(line) ?? new Set()).add(name));
  }
  return (routeId) => {
    const line = lineOf(routeId);
    if (!line || (numbersByLine.get(line)?.size ?? 0) < 2) return undefined;
    const suffix = routeId.slice(routeId.lastIndexOf("-") + 1).trim();
    for (const id of [routeId, routeLineMap[routeId], suffix, routeLineMap[suffix]]) {
      const name = id === undefined ? undefined : publicName(id);
      if (name) return name;
    }
    return undefined;
  };
}
