import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatJsonLikeFormatter } from "./json-format";

export const ROUTE_NAME_CATALOG = "src/generated/route-names.json";

export interface RouteNameCatalog {
  readonly version: 1;
  /** By agency, then route ID: the short name of each route whose ID isn't it. */
  readonly agencies: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface SeededRoute {
  readonly id: string;
  readonly short_name: string;
}

/** `1` for `001`: a feed that only pads the ID names nothing new. */
const unpadded = (name: string) => name.replace(/^0+(?=\d)/, "");

/** The names push text can't get from the manifest. */
export function routeNamesByID(
  routes: readonly SeededRoute[],
  declared: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    routes
      .filter(({ id, short_name }) => !declared[id] && unpadded(short_name) !== unpadded(id))
      .map(({ id, short_name }) => [id, short_name] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function writeRouteNameCatalog(root: string, agencies: RouteNameCatalog["agencies"]): void {
  const listed = Object.entries(agencies)
    .filter(([, names]) => Object.keys(names).length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  writeFileSync(
    resolve(root, ROUTE_NAME_CATALOG),
    `${formatJsonLikeFormatter({ version: 1, agencies: Object.fromEntries(listed) })}\n`,
  );
}

/** Replaces one agency's names with the timetable's. */
export function recordRouteNames(
  root: string,
  agencyId: string,
  routes: readonly SeededRoute[],
  declared?: Readonly<Record<string, string>>,
): void {
  const file = resolve(root, ROUTE_NAME_CATALOG);
  const catalog: RouteNameCatalog = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as RouteNameCatalog)
    : { version: 1, agencies: {} };
  writeRouteNameCatalog(root, {
    ...catalog.agencies,
    [agencyId]: routeNamesByID(routes, declared),
  });
}
