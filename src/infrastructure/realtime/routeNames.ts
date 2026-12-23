import * as Effect from "effect/Effect";
import type { RouteNameLookup } from "~/domain/surface/boarding";
import { sharedLineNumbers } from "~/domain/surface/sharedLineNumbers";
import { logger } from "~/infrastructure/logging/logger";

/** Route names change only with a reseed, so each isolate keeps them for a while. */
const ROUTE_NAMES_TTL_MS = 10 * 60 * 1000;
const NO_NAMES: ReadonlyMap<string, string> = new Map();
const routeNameMemo = new WeakMap<
  RouteNameLookup,
  { readonly at: number; readonly names: ReadonlyMap<string, string> }
>();

export interface RouteNameSource {
  readonly agencyId: string;
  readonly routeLineMap?: Readonly<Record<string, string>>;
  readonly routeShortNames?: Readonly<Record<string, string>>;
  /** Names each row's own route when several share a drawn line. */
  readonly getRouteNames?: RouteNameLookup;
}

/** Seeded short names; a failed read leaves rows on their line's label. */
function readRouteNames(
  { agencyId, getRouteNames }: RouteNameSource,
  now: () => number,
): Effect.Effect<ReadonlyMap<string, string>> {
  if (!getRouteNames) return Effect.succeed(NO_NAMES);
  const known = routeNameMemo.get(getRouteNames);
  if (known && now() - known.at < ROUTE_NAMES_TTL_MS) return Effect.succeed(known.names);
  return getRouteNames().pipe(
    Effect.tap((names) =>
      Effect.sync(() => routeNameMemo.set(getRouteNames, { at: now(), names })),
    ),
    Effect.catch(() =>
      Effect.sync(() => {
        logger.warn(`${agencyId} route names unavailable`, { agencyId });
        return NO_NAMES;
      }),
    ),
  );
}

/** Looks up the public number of a prediction's route on a line several numbers share. */
export function readSharedLineNumbers(
  source: RouteNameSource,
  lineOf: (routeId: string) => string | undefined,
  now: () => number,
): Effect.Effect<(routeId: string) => string | undefined> {
  if (!source.routeLineMap) return Effect.succeed(() => undefined);
  return Effect.map(readRouteNames(source, now), (seeded) =>
    sharedLineNumbers({ ...source, lineOf, seeded }),
  );
}
