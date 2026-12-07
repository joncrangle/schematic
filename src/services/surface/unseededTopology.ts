import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { StaticTopologySource } from "~/agencies/types";
import { StationsError, type StationsSource } from "~/domain/surface/stationsSource";
import type { NearbyStationArrival } from "~/domain/surface/types";
import type { SurfaceDataStoreService } from "~/infrastructure/storage/SurfaceDataStore";

/** A deployed agency whose static topology has never been seeded cannot serve boards. */
export class TopologyUnseededError extends Data.TaggedError("TopologyUnseededError")<{
  readonly agencyId: string;
  readonly message: string;
}> {}

/** Whether the manifest declares static feeds the seed CLI loads into the store. */
export function expectsSeededTopology(staticTopology: StaticTopologySource | undefined): boolean {
  return staticTopology?.source === "seed" && (staticTopology.feeds?.length ?? 0) > 0;
}

/**
 * Whether the store lacks topology an agency's manifest says is seeded. Only
 * an empty read is ambiguous, so callers ask after one: a seeded agency
 * with nothing running keeps its normal empty state.
 */
export function isTopologyUnseeded(
  store: Pick<SurfaceDataStoreService, "hasTopology">,
  expectsSeed: boolean,
): Effect.Effect<boolean, unknown> {
  if (!expectsSeed || !store.hasTopology) return Effect.succeed(false);
  return Effect.map(store.hasTopology, (seeded) => !seeded);
}

/** Fails with an unavailable error when an empty read came from an unseeded agency. */
export function failIfUnseeded(
  agencyId: string,
  store: Pick<SurfaceDataStoreService, "hasTopology">,
  expectsSeed: boolean,
): Effect.Effect<void, unknown> {
  return Effect.flatMap(isTopologyUnseeded(store, expectsSeed), (unseeded) =>
    unseeded
      ? Effect.fail(
          new TopologyUnseededError({
            agencyId,
            message: `Agency "${agencyId}" topology is not seeded`,
          }),
        )
      : Effect.void,
  );
}

/**
 * Marks departure-less cards stale while the agency's topology is unseeded:
 * without static trips a live feed cannot be attributed, so an empty card is
 * missing data rather than an idle station.
 */
export function markUnseededCardsStale<T extends NearbyStationArrival>(
  cards: readonly T[],
  agencyId: string,
  options: UnseededStationGuard,
): Effect.Effect<readonly T[], StationsError> {
  const hasDepartures = (card: T) => card.arrivals.some((group) => group.times.length > 0);
  if (!options.expectsSeed || cards.every(hasDepartures)) return Effect.succeed(cards);
  return options.hasTopology.pipe(
    Effect.mapError(
      (cause) => new StationsError({ agencyId, message: "Topology seed state unavailable", cause }),
    ),
    Effect.map((seeded) =>
      seeded
        ? cards
        : cards.map((card) => (hasDepartures(card) ? card : { ...card, arrivalsStale: true })),
    ),
  );
}

export interface UnseededStationGuard {
  readonly expectsSeed: boolean;
  readonly hasTopology: Effect.Effect<boolean, unknown>;
}

/** Wraps a stations port so unseeded agencies report stale cards instead of idle ones. */
export function guardUnseededStations(
  source: StationsSource,
  options: UnseededStationGuard & { readonly agencyId: string },
): StationsSource {
  const { agencyId } = options;
  return {
    fetchNearby: (query) =>
      Effect.flatMap(source.fetchNearby(query), (cards) =>
        markUnseededCardsStale(cards, agencyId, options),
      ),
    fetchSaved: (query) =>
      Effect.flatMap(source.fetchSaved(query), (cards) =>
        markUnseededCardsStale(cards, agencyId, options),
      ),
    fetchByIds: (query) =>
      Effect.flatMap(source.fetchByIds(query), (cards) =>
        markUnseededCardsStale(cards, agencyId, options),
      ),
  };
}
