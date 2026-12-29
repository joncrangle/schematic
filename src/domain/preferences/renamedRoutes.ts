import renamedRouteIds from "~/agencies/renamed-route-ids.json";
import type { FavouriteLineRef, FavouriteSurfaceRouteRef } from "./UserPreferences";

const RENAMED: Readonly<Record<string, Readonly<Record<string, string>>>> = renamedRouteIds;

/** Riders saved some routes under IDs their agency has since replaced, on devices and in D1. */
const currentId = (agencyId: string, id: string) =>
  (Object.hasOwn(RENAMED, agencyId) && RENAMED[agencyId]![id]) || id;

/** Drops a repeat, as when a rider saved a route under both its IDs. */
function unique<T>(refs: readonly T[], idOf: (ref: T) => string): T[] {
  return [...new Map(refs.map((ref) => [idOf(ref), ref])).values()];
}

export const currentLineRefs = (refs: readonly FavouriteLineRef[]): FavouriteLineRef[] =>
  unique(
    refs.map((ref) => ({ ...ref, lineId: currentId(ref.agencyId, ref.lineId) })),
    ({ agencyId, lineId }) => JSON.stringify([agencyId, lineId]),
  );

export const currentRouteRefs = (
  refs: readonly FavouriteSurfaceRouteRef[],
): FavouriteSurfaceRouteRef[] =>
  unique(
    refs.map((ref) => ({ ...ref, routeId: currentId(ref.agencyId, ref.routeId) })),
    ({ agencyId, routeId }) => JSON.stringify([agencyId, routeId]),
  );
