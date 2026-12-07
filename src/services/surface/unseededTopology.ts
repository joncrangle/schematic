import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { StaticTopologySource } from "~/agencies/types";
import type { StationsSource } from "~/domain/surface/stationsSource";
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
  options: ProbeOptions = {},
): Effect.Effect<boolean, unknown> {
  if (!expectsSeed || !store.hasTopology) return Effect.succeed(false);
  const probe = Effect.map(store.hasTopology, (seeded) => !seeded);
  // A probe error says nothing about seeding, so a board that was empty stays empty.
  return options.assumeSeededOnError ? Effect.orElseSucceed(probe, () => false) : probe;
}

export interface ProbeOptions {
  /** Treat a failed probe as seeded rather than failing the caller. */
  readonly assumeSeededOnError?: boolean;
}

/** Fails with an unavailable error when an empty read came from an unseeded agency. */
export function failIfUnseeded(
  agencyId: string,
  store: Pick<SurfaceDataStoreService, "hasTopology">,
  expectsSeed: boolean,
  options: ProbeOptions = {},
): Effect.Effect<void, unknown> {
  return Effect.flatMap(isTopologyUnseeded(store, expectsSeed, options), (unseeded) =>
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
  options: UnseededStationGuard,
): Effect.Effect<readonly T[]> {
  const hasDepartures = (card: T) => card.arrivals.some((group) => group.times.length > 0);
  if (!options.expectsSeed || cards.every(hasDepartures)) return Effect.succeed(cards);
  return options.hasTopology.pipe(
    Effect.orElseSucceed(() => true),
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
  options: UnseededStationGuard,
): StationsSource {
  return {
    fetchNearby: (query) =>
      Effect.flatMap(source.fetchNearby(query), (cards) => markUnseededCardsStale(cards, options)),
    fetchSaved: (query) =>
      Effect.flatMap(source.fetchSaved(query), (cards) => markUnseededCardsStale(cards, options)),
    fetchByIds: (query) =>
      Effect.flatMap(source.fetchByIds(query), (cards) => markUnseededCardsStale(cards, options)),
  };
}
