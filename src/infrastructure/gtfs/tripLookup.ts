import { logger } from "~/infrastructure/logging/logger";
import { tripIdSuffixStripper, type FeedIdentity } from "./feedIdentity";

/**
 * Trip facts under the ids live trips look them up by. Variants of one trip share an id only
 * while they agree: when they don't, the id is left out, because a live trip can't say which
 * variant it runs.
 */
export function lookupTripFacts<T>(
  facts: Iterable<readonly [tripKey: string, fact: T]>,
  identities: readonly FeedIdentity[] | undefined,
  options: { readonly agencyId: string; readonly kind: string },
): Array<{ readonly tripKey: string; readonly tripId: string; readonly fact: T }> {
  const strippers = identities?.map(({ stripTripIdSuffixPattern: pattern }) =>
    pattern ? tripIdSuffixStripper(pattern) : undefined,
  );
  const byLookup = new Map<string, string>();
  const conflicting = new Set<string>();
  const found = [...facts].map(([tripKey, fact]) => {
    const [source, rawTripId] = JSON.parse(tripKey) as [number, string];
    const withoutSuffix = strippers?.[source];
    if (!withoutSuffix) return { tripKey, tripId: rawTripId, fact, lookup: undefined };
    const tripId = withoutSuffix(rawTripId);
    const lookup = JSON.stringify([source, tripId]);
    const value = JSON.stringify(fact);
    if ((byLookup.get(lookup) ?? value) !== value) conflicting.add(lookup);
    byLookup.set(lookup, value);
    return { tripKey, tripId, fact, lookup };
  });
  if (conflicting.size === 0) return found;
  logger.warn("GTFS trip variants disagree; leaving their shared ids out", {
    agencyId: options.agencyId,
    kind: options.kind,
    trips: conflicting.size,
  });
  return found.filter(({ lookup }) => lookup === undefined || !conflicting.has(lookup));
}
