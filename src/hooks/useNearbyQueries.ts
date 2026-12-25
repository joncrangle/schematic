import { createMemo, createSignal, onCleanup, type Accessor } from "solid-js";
import type { BrowserAgency } from "~/agencies/types";
import { allProviders } from "~/agencies/browserRegistry";
import type { EffectiveAgencySnapshot } from "~/domain/location/EffectiveAgency";
import {
  excludeByIds,
  isCoLocatedService,
  routeArrivalEqual,
  sortFavouritesByAgency,
  sortNearbyByRanking,
  stationArrivalEqual,
} from "~/domain/nearbyStability";
import type {
  FavouriteStationRef,
  FavouriteSurfaceRouteRef,
} from "~/domain/preferences/UserPreferences";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { MAX_PROXIMITY_RADIUS_METERS } from "~/domain/proximity";
import type { NearbyRouteArrival, NearbyStationArrival } from "~/domain/surface/types";
import { useI18n } from "~/i18n/I18nContext";
import { useStableQuery } from "~/hooks/useStableQuery";
import { useAppClock } from "~/lib/appClock";
import { queryClient } from "~/lib/queryClient";
import { sameListItems } from "~/lib/stableList";
import type { fetchNearbyStations, fetchSavedStations } from "~/services/StationsClient";
import { fetchNearbyTransit, fetchSavedTransit } from "~/services/surface/SurfaceClient";

type CallableServerFunction<T extends (...args: never[]) => unknown> = (
  ...args: Parameters<T>
) => Promise<Awaited<ReturnType<T>>>;

export type NearbyTransitFetcher = CallableServerFunction<typeof fetchNearbyTransit>;
export type SavedTransitFetcher = CallableServerFunction<typeof fetchSavedTransit>;
export type NearbyStationsFetcher = CallableServerFunction<typeof fetchNearbyStations>;
export type SavedStationsFetcher = CallableServerFunction<typeof fetchSavedStations>;

export interface NearbyQueryLocation {
  readonly lat: number;
  readonly lon: number;
}

export interface NearbyQueriesDeps {
  readonly fetchNearbyTransit?: NearbyTransitFetcher;
  readonly fetchSavedTransit?: SavedTransitFetcher;
  readonly fetchNearbyStations?: NearbyStationsFetcher;
  readonly fetchSavedStations?: SavedStationsFetcher;
}

/** What a rider should be told didn't load. An agency that answered with nothing is never in it. */
export type NearbyFailure =
  /** The rider is offline, or none of several agencies answered. */
  | { readonly kind: "connection" }
  | {
      readonly kind: "agencies";
      readonly agencyIds: readonly string[];
      /** True when one of them also answered something, so its cards aren't all missing. */
      readonly isPartial: boolean;
    };

export interface NearbyQueriesResult {
  readonly mergedNearby: Accessor<readonly (NearbyRouteArrival | NearbyStationArrival)[]>;
  readonly savedArrivals: Accessor<readonly NearbyRouteArrival[]>;
  readonly savedStations: Accessor<readonly NearbyStationArrival[]>;
  readonly hasData: Accessor<boolean>;
  readonly isLoading: Accessor<boolean>;
  /** Some cards are showing while other agencies, or another kind of card, are still on their way. */
  readonly isLoadingMore: Accessor<boolean>;
  readonly failure: Accessor<NearbyFailure | null>;
  readonly isOutsideServiceArea: Accessor<boolean>;
  /**
   * Honest outside-everywhere flag: a real fix with zero fan-out ids, so no
   * proving fetch was ever issued. Consumers use it to avoid naming the
   * display-fallback agency in empty copy.
   */
  readonly isOutsideCoverage: Accessor<boolean>;
  readonly retry: () => void;
  readonly prefetch: () => Promise<void>;
  /** True while no family has a fetch in flight (sync meta read). */
  readonly allQueriesIdle: Accessor<boolean>;
}

interface NearbyFavourites {
  readonly favouriteStations: readonly FavouriteStationRef[];
  readonly favouriteSurfaceRoutes: readonly FavouriteSurfaceRouteRef[];
}

interface NearbyQueriesContext {
  /** Already resolved by EffectiveAgency; this module never recomputes it. */
  readonly coveringIds: readonly string[];
  /** Already filtered by EffectiveAgency to agencies with station ports. */
  readonly stationCoveringIds: readonly string[];
  /** All registered providers that expose a station port, for favourites. */
  readonly stationProviderIds: readonly string[];
  /** Provider-declared proximity policies, normalized by the app-shell adapter. */
  readonly proximityByAgency: Readonly<Record<string, NearbyProximityPolicy>>;
}

interface NearbyProximityPolicy {
  readonly radiusMeters: number;
  readonly bucketMeters: number;
}

/** One kind of card from every agency asked for it. */
interface NearbyFamily<T> {
  /** What each agency last answered, which stays when it fails or is asked again. */
  readonly cards: Readonly<Record<string, readonly T[]>>;
  readonly agencyIds: readonly string[];
  readonly failedIds: readonly string[];
  /** When each agency last answered. One neither here nor failed is still on its way. */
  readonly answeredAt: Readonly<Record<string, number>>;
}

interface QueryOptions<T> {
  readonly queryKey: readonly unknown[];
  readonly queryFn: () => Promise<NearbyFamily<T>>;
  readonly enabled: boolean;
  readonly agencyIds: readonly string[];
  readonly getKey: (item: T) => string;
  readonly isEqual: (a: T, b: T) => boolean;
}

interface NearbyQueryOptions {
  readonly nearbyTransit: QueryOptions<NearbyRouteArrival>;
  readonly nearbyStations: QueryOptions<NearbyStationArrival>;
  readonly savedTransit: QueryOptions<NearbyRouteArrival>;
  readonly savedStations: QueryOptions<NearbyStationArrival>;
}

const DEFAULT_RADIUS_METERS = MAX_PROXIMITY_RADIUS_METERS;
const DEFAULT_BUCKET_METERS = 75;
/** How long a failed agency's last cards stay, the limit the server puts on a last-known board. */
const LAST_KNOWN_MAX_AGE_MS = 5 * 60_000;
/** Polling keeps answers younger than this, so an older one predates a pause and is asked for again. */
const CURRENT_MAX_AGE_MS = 60_000;
/**
 * How far a rider moves from the loaded position before the lists are asked for again. A phone's
 * fix wanders this much by itself, it is a third of the distance that reorders cards, and it is
 * under 20 seconds' walk.
 */
const RELOAD_DISTANCE_METERS = 25;
/** One agency that never answers must not hold back the others' cards. */
const AGENCY_TIMEOUT_MS = 20_000;

// Keep the station server-function implementations out of the nearby interaction
// chunk. Cache the module promise so simultaneous queries share one load.
let stationClients: Promise<typeof import("~/services/StationsClient")> | undefined;

const getStationClients = () =>
  (stationClients ??= import("~/services/StationsClient").catch((error: unknown) => {
    // A failed download must not be remembered, or no later refresh could recover.
    stationClients = undefined;
    throw error;
  }));

const fetchNearbyTransitLazy: NearbyTransitFetcher = (...args) => fetchNearbyTransit(...args);

const fetchSavedTransitLazy: SavedTransitFetcher = (...args) => fetchSavedTransit(...args);

const fetchNearbyStationsLazy: NearbyStationsFetcher = (...args) =>
  getStationClients().then(({ fetchNearbyStations }) => fetchNearbyStations(...args));

const fetchSavedStationsLazy: SavedStationsFetcher = (...args) =>
  getStationClients().then(({ fetchSavedStations }) => fetchSavedStations(...args));

function validPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Applies safe defaults and the shared proximity ceiling to provider metadata. */
function normalizeNearbyProximityPolicy(
  config: BrowserAgency["manifest"]["proximity"] | undefined,
): NearbyProximityPolicy {
  return {
    radiusMeters: Math.min(
      validPositive(config?.radiusMeters, DEFAULT_RADIUS_METERS),
      MAX_PROXIMITY_RADIUS_METERS,
    ),
    bucketMeters: validPositive(config?.bucketMeters, DEFAULT_BUCKET_METERS),
  };
}

function buildNearbyContext(
  effectiveAgency: EffectiveAgencySnapshot | null,
  providers: readonly BrowserAgency[],
): NearbyQueriesContext {
  const proximityByAgency: Record<string, NearbyProximityPolicy> = {};
  for (const provider of providers) {
    proximityByAgency[provider.manifest.id] = normalizeNearbyProximityPolicy(
      provider.manifest.proximity,
    );
  }

  return {
    coveringIds: effectiveAgency?.coveringIds ?? [],
    stationCoveringIds: effectiveAgency?.stationCoveringIds ?? [],
    stationProviderIds: providers
      .filter((provider) => Boolean(provider.manifest.stationService))
      .map((provider) => provider.manifest.id),
    proximityByAgency,
  };
}

function hasStaleItems(
  items: readonly { readonly arrivalsStale?: boolean }[] | undefined,
): boolean {
  return items?.some((item) => item.arrivalsStale === true) ?? false;
}

function tagWithAgency<T extends { agencyId?: string }>(
  items: readonly T[],
  agencyId: string,
): readonly T[] {
  return items.map((item) => (item.agencyId ? item : ({ ...item, agencyId } as T)));
}

function deduplicate<T>(items: readonly T[], getKey: (item: T) => string): readonly T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = getKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function proximity(context: NearbyQueriesContext, agencyId: string): NearbyProximityPolicy {
  return context.proximityByAgency[agencyId] ?? normalizeNearbyProximityPolicy(undefined);
}

type NearbyCard = NearbyRouteArrival | NearbyStationArrival;

interface PlacedCards {
  readonly place: string;
  readonly cards: readonly NearbyCard[];
  /** Neighbours' cards that arrived after the rider's own. */
  readonly lateKeys: ReadonlySet<string>;
}

const cardKey = (card: NearbyCard): string =>
  `${card.agencyId}:${"stationName" in card ? `station:${card.id}` : card.routeId}`;

class AgencyTimeoutError extends Error {}

function withTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AgencyTimeoutError()), AGENCY_TIMEOUT_MS);
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}

const isUnanswered = (family: NearbyFamily<unknown>): boolean =>
  family.agencyIds.length > 0 && family.failedIds.length === family.agencyIds.length;

/**
 * Asks every agency at once and shows each one's answer or failure as it comes. Until an agency
 * answers, its last cards stay, so one that is slow or down never holds back the others.
 */
async function loadFamily<T>(
  queryKey: readonly unknown[],
  agencyIds: readonly string[],
  fetch: (agencyId: string) => Promise<readonly T[]>,
): Promise<NearbyFamily<T>> {
  let family: NearbyFamily<T> = queryClient.getQueryData<NearbyFamily<T>>(queryKey) ?? {
    cards: {},
    agencyIds,
    failedIds: [],
    answeredAt: {},
  };
  let waiting = agencyIds.length;
  const settle = (change: Partial<NearbyFamily<T>>) => {
    family = { ...family, ...change };
    waiting -= 1;
    // The last one arrives as the query's own result.
    if (waiting > 0 && queryClient.getQueryState(queryKey)?.fetchStatus === "fetching")
      queryClient.setQueryData(queryKey, family);
  };
  const errors: unknown[] = [];
  await Promise.all(
    agencyIds.map(async (id) => {
      const otherFailures = () => family.failedIds.filter((failed) => failed !== id);
      try {
        const cards = await withTimeout(fetch(id));
        settle({
          cards: { ...family.cards, [id]: cards },
          failedIds: otherFailures(),
          answeredAt: { ...family.answeredAt, [id]: Date.now() },
        });
      } catch (error) {
        errors.push(error);
        settle({ failedIds: [...otherFailures(), id] });
      }
    }),
  );
  // When nobody answers, the query's own single retry runs before the failure settles.
  const isRetry = (queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0) > 0;
  if (
    errors.length > 0 &&
    errors.length === agencyIds.length &&
    !isRetry &&
    !errors.some((error) => error instanceof AgencyTimeoutError)
  )
    throw errors[0];
  return family;
}

/** Whether the browser has a connection. The query client pauses every request without one. */
function useIsOnline(): Accessor<boolean> {
  const [isOnline, setIsOnline] = createSignal(
    typeof navigator === "undefined" || navigator.onLine !== false,
  );
  if (typeof window !== "undefined") {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    onCleanup(() => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    });
  }
  return isOnline;
}

export function useNearbyQueries(
  currentLocation: Accessor<NearbyQueryLocation | null>,
  favourites: NearbyFavourites,
  agencyId: Accessor<string>,
  effectiveAgency: Accessor<EffectiveAgencySnapshot | null>,
  enabled: Accessor<boolean> = () => true,
  injectedDeps: NearbyQueriesDeps = {},
): NearbyQueriesResult {
  const { locale } = useI18n();
  const fetchNearbyTransit = injectedDeps.fetchNearbyTransit ?? fetchNearbyTransitLazy;
  const fetchSavedTransit = injectedDeps.fetchSavedTransit ?? fetchSavedTransitLazy;
  const fetchNearbyStations = injectedDeps.fetchNearbyStations ?? fetchNearbyStationsLazy;
  const fetchSavedStations = injectedDeps.fetchSavedStations ?? fetchSavedStationsLazy;

  // Compared with the position last loaded, not the last fix, so a slow walk still reloads.
  const location = createMemo((loaded?: NearbyQueryLocation | null) => {
    const current = currentLocation();
    return current &&
      loaded &&
      calculateHaversineMeters(loaded.lat, loaded.lon, current.lat, current.lon) <
        RELOAD_DISTANCE_METERS
      ? loaded
      : current;
  });
  const context = (): NearbyQueriesContext => buildNearbyContext(effectiveAgency(), allProviders());
  const input = () => ({
    location: location(),
    favouriteRouteRefs: favourites.favouriteSurfaceRoutes,
    favouriteStationNames: favourites.favouriteStations
      .filter((ref) => ref.agencyId === agencyId())
      .map((ref) => ref.stationName),
    selectedAgencyId: agencyId(),
    locale: locale(),
  });

  const fetchNearby =
    (currentInput: ReturnType<typeof input>, currentContext: NearbyQueriesContext) =>
    async (id: string): Promise<readonly NearbyRouteArrival[]> => {
      const data = await fetchNearbyTransit({
        agencyId: id,
        lat: currentInput.location!.lat,
        lon: currentInput.location!.lon,
        radius: proximity(currentContext, id).radiusMeters,
        locale: currentInput.locale,
      });
      return tagWithAgency((data || []) as NearbyRouteArrival[], id);
    };

  const fetchStations =
    (currentInput: ReturnType<typeof input>, currentContext: NearbyQueriesContext) =>
    async (id: string): Promise<readonly NearbyStationArrival[]> => {
      const data = await fetchNearbyStations({
        agencyId: id,
        lat: currentInput.location!.lat,
        lon: currentInput.location!.lon,
        radius: proximity(currentContext, id).radiusMeters,
        locale: currentInput.locale,
      });
      return tagWithAgency((data || []) as NearbyStationArrival[], id);
    };

  const fetchSavedRoutes =
    (currentInput: ReturnType<typeof input>) =>
    async (id: string): Promise<readonly NearbyRouteArrival[]> => {
      const data = await fetchSavedTransit({
        agencyId: id,
        favouriteRoutes: currentInput.favouriteRouteRefs
          .filter((ref) => ref.agencyId === id)
          .map((ref) => ref.routeId),
        lat: currentInput.location?.lat,
        lon: currentInput.location?.lon,
        locale: currentInput.locale,
      });
      return tagWithAgency((data || []) as NearbyRouteArrival[], id);
    };

  const fetchSavedStationArrivals =
    (currentInput: ReturnType<typeof input>) =>
    async (id: string): Promise<readonly NearbyStationArrival[]> => {
      const data = await fetchSavedStations({
        agencyId: id,
        stationNames: [...currentInput.favouriteStationNames],
        lat: currentInput.location?.lat,
        lon: currentInput.location?.lon,
        locale: currentInput.locale,
      });
      return tagWithAgency((data || []) as NearbyStationArrival[], id);
    };

  const mergeNearby = (
    nearby: readonly NearbyRouteArrival[],
    stations: readonly NearbyStationArrival[],
    selectedAgencyId: string,
    currentContext: NearbyQueriesContext,
  ): readonly (NearbyRouteArrival | NearbyStationArrival)[] => {
    const surface = deduplicate(
      nearby.filter((item) => item.routeType !== "subway"),
      (item) => `${item.agencyId}:${item.routeId}`,
    );
    const stationItems = deduplicate(stations, (item) => `${item.agencyId}:${item.id}`).filter(
      (station) => !surface.some((route) => isCoLocatedService(station, route)),
    );
    return sortNearbyByRanking(
      [...stationItems, ...surface],
      selectedAgencyId,
      proximity(currentContext, selectedAgencyId).bucketMeters,
    ) as readonly (NearbyRouteArrival | NearbyStationArrival)[];
  };

  const mergeSavedArrivals = (
    saved: readonly NearbyRouteArrival[],
    nearby: readonly NearbyRouteArrival[],
    selectedAgencyId: string,
  ): readonly NearbyRouteArrival[] => {
    const nearbyIds = new Set(
      nearby
        .filter((item) => item.routeType !== "subway")
        .map((item) => `${item.agencyId}:${item.routeId}`),
    );
    return sortFavouritesByAgency(
      excludeByIds(
        deduplicate(saved, (item) => `${item.agencyId}:${item.routeId}`),
        nearbyIds,
        (item) => `${item.agencyId}:${item.routeId}`,
      ),
      selectedAgencyId,
    ) as readonly NearbyRouteArrival[];
  };

  const mergeSavedStations = (
    saved: readonly NearbyStationArrival[],
    nearby: readonly NearbyStationArrival[],
    selectedAgencyId: string,
  ): readonly NearbyStationArrival[] => {
    const nearbyIds = new Set(nearby.map((item) => `${item.agencyId}:${item.id}`));
    return sortFavouritesByAgency(
      excludeByIds(
        deduplicate(saved, (item) => `${item.agencyId}:${item.id}`),
        nearbyIds,
        (item) => `${item.agencyId}:${item.id}`,
      ),
      selectedAgencyId,
    ) as readonly NearbyStationArrival[];
  };

  const queryOptions = (): NearbyQueryOptions => {
    const currentInput = input();
    const currentContext = context();
    const locationKey = currentInput.location;
    const localeKey = [currentInput.locale];
    const family = <T extends { readonly agencyId?: string }>(
      options: Omit<QueryOptions<T>, "queryFn"> & {
        readonly fetch: (agencyId: string) => Promise<readonly T[]>;
      },
    ): QueryOptions<T> => {
      const { fetch, ...rest } = options;
      return {
        ...rest,
        queryFn: () => loadFamily(rest.queryKey, rest.agencyIds, fetch),
      };
    };
    const savedRouteAgencyIds = [
      ...new Set(currentInput.favouriteRouteRefs.map((ref) => ref.agencyId)),
    ];
    // The names belong to the selected agency, so no other agency is asked for them.
    const savedStationAgencyIds = currentContext.stationProviderIds.filter(
      (id) => id === currentInput.selectedAgencyId,
    );
    return {
      nearbyTransit: family<NearbyRouteArrival>({
        queryKey: [
          "nearby-transit",
          currentInput.selectedAgencyId,
          ...localeKey,
          locationKey,
          currentContext.coveringIds,
        ],
        agencyIds: currentContext.coveringIds,
        fetch: fetchNearby(currentInput, currentContext),
        enabled: currentInput.location !== null && currentContext.coveringIds.length > 0,
        getKey: (arrival) => `${arrival.agencyId}:${arrival.routeId}`,
        isEqual: routeArrivalEqual,
      }),
      nearbyStations: family<NearbyStationArrival>({
        queryKey: [
          "nearby-stations",
          currentInput.selectedAgencyId,
          ...localeKey,
          locationKey,
          currentContext.stationCoveringIds,
        ],
        agencyIds: currentContext.stationCoveringIds,
        fetch: fetchStations(currentInput, currentContext),
        enabled: currentInput.location !== null && currentContext.stationCoveringIds.length > 0,
        getKey: (station) => `${station.agencyId}:${station.id}`,
        isEqual: stationArrivalEqual,
      }),
      savedTransit: family<NearbyRouteArrival>({
        queryKey: [
          "saved-transit",
          currentInput.selectedAgencyId,
          ...localeKey,
          locationKey,
          currentInput.favouriteRouteRefs,
        ],
        agencyIds: savedRouteAgencyIds,
        fetch: fetchSavedRoutes(currentInput),
        enabled: currentInput.favouriteRouteRefs.length > 0,
        getKey: (arrival) => `${arrival.agencyId}:${arrival.routeId}`,
        isEqual: routeArrivalEqual,
      }),
      savedStations: family<NearbyStationArrival>({
        queryKey: [
          "saved-stations",
          currentInput.selectedAgencyId,
          ...localeKey,
          currentInput.favouriteStationNames,
          locationKey,
          currentContext.stationProviderIds,
        ],
        agencyIds: savedStationAgencyIds,
        fetch: fetchSavedStationArrivals(currentInput),
        enabled:
          currentInput.favouriteStationNames.length > 0 &&
          currentContext.stationProviderIds.length > 0,
        getKey: (station) => `${station.agencyId}:${station.id}`,
        isEqual: stationArrivalEqual,
      }),
    };
  };

  const enabledQueryOptions = <T>(options: QueryOptions<T>) => ({
    ...options,
    // The panel gate stays out of the query identity. Keying the
    // activation bit minted a fresh disabled, dataless cache entry on every
    // close; the v6 adapter answers those with a never-settling promise, so
    // the closing update never settled (dialog stuck open, targeted
    // mode dead, no error). Gate only via `enabled`: the sync
    // disabled-items invariant in useStableQuery owns emptying the lists,
    // and staleness mechanics (30s staleTime + 15s poll) own freshness on
    // reopen. A stale key refetches in the background while last-known
    // renders through keepPreviousData.
    // No untrack wrapper here. Each queryFn closes over captured
    // input/context consts built in queryOptions(), so it makes no reactive
    // reads when TanStack invokes it. When enabled is false TanStack never
    // calls queryFn, so there is no empty-resolve branch.
    enabled: enabled() && options.enabled,
    isUnusable: isUnanswered,
  });

  const isOnline = useIsOnline();
  const now = useAppClock();
  const ageOf = (family: NearbyFamily<unknown>, id: string) => now() - (family.answeredAt[id] ?? 0);
  /** Cards from a failed agency or before a pause are last known ones, until too old to show. */
  const toItems = <T extends { readonly agencyId?: string }>(
    family: NearbyFamily<T>,
  ): readonly T[] =>
    family.agencyIds.flatMap((id) => {
      const cards = family.cards[id] ?? [];
      const age = ageOf(family, id);
      if (isOnline() && !family.failedIds.includes(id) && age < CURRENT_MAX_AGE_MS) return cards;
      return age < LAST_KNOWN_MAX_AGE_MS
        ? cards.map((card) => ({ ...card, arrivalsStale: true }))
        : [];
    });

  const useFamily = <T extends { readonly agencyId?: string }>(options: () => QueryOptions<T>) =>
    useStableQuery<T, NearbyFamily<T>>(() => enabledQueryOptions(options()), toItems);
  const nearbyFamily = useFamily(() => queryOptions().nearbyTransit);
  const stationsFamily = useFamily(() => queryOptions().nearbyStations);
  const savedFamily = useFamily(() => queryOptions().savedTransit);
  const savedStationsFamily = useFamily(() => queryOptions().savedStations);
  const { query: nearbyQuery, items: nearbyItems } = nearbyFamily;
  const { query: stationsQuery, items: stationItems } = stationsFamily;
  const { query: savedQuery, items: savedRouteItems } = savedFamily;
  const { query: savedStationsQuery, items: savedStationItems } = savedStationsFamily;

  /**
   * Nearest first, except that a neighbour's card arriving once the rider's own are showing goes
   * below them, so nothing moves under their finger. Closing the panel or moving ranks them afresh.
   */
  const placedNearby = createMemo((previous?: PlacedCards): PlacedCards => {
    const ownId = agencyId();
    const place = JSON.stringify([ownId, location()]);
    const cards = mergeNearby(
      nearbyItems() as readonly NearbyRouteArrival[],
      stationItems() as readonly NearbyStationArrival[],
      ownId,
      context(),
    );
    const shown =
      previous?.place === place && previous.cards.some((card) => card.agencyId === ownId)
        ? previous
        : undefined;
    const shownKeys = new Set(shown?.cards.map(cardKey));
    const isLate = (card: NearbyCard) =>
      shown !== undefined &&
      card.agencyId !== ownId &&
      (shown.lateKeys.has(cardKey(card)) || !shownKeys.has(cardKey(card)));
    const late = cards.filter(isLate);
    return {
      place,
      cards: [...cards.filter((card) => !isLate(card)), ...late],
      lateKeys: new Set(late.map(cardKey)),
    };
  });
  const mergedNearby = createMemo(() => placedNearby().cards, { equals: sameListItems });
  const hasData = createMemo(
    () =>
      mergedNearby().length > 0 || savedRouteItems().length > 0 || savedStationItems().length > 0,
  );
  const savedArrivals = createMemo(
    () =>
      mergeSavedArrivals(
        savedRouteItems() as readonly NearbyRouteArrival[],
        nearbyItems() as readonly NearbyRouteArrival[],
        agencyId(),
      ),
    { equals: sameListItems },
  );
  const savedStations = createMemo(
    () =>
      mergeSavedStations(
        savedStationItems() as readonly NearbyStationArrival[],
        stationItems() as readonly NearbyStationArrival[],
        agencyId(),
      ),
    { equals: sameListItems },
  );

  const isOutsideCoverage = (): boolean => {
    // Honest outside: a real fix with zero fan-out ids. Disabled nearby
    // queries would otherwise sit pending forever with no cache, leaving the
    // panel on skeleton. Saved favourites still load; see isLoading below.
    const currentContext = context();
    return (
      location() !== null &&
      currentContext.coveringIds.length === 0 &&
      currentContext.stationCoveringIds.length === 0
    );
  };

  const families = () => {
    const options = queryOptions();
    return [
      { asked: options.nearbyTransit, family: nearbyFamily.settled() },
      { asked: options.nearbyStations, family: stationsFamily.settled() },
      { asked: options.savedTransit, family: savedFamily.settled() },
      { asked: options.savedStations, family: savedStationsFamily.settled() },
    ].filter(({ asked }) => asked.enabled);
  };
  /** An answer from before a pause is being asked for again, so it can't say nothing is there. */
  const isAwaited = ({ family }: { readonly family: NearbyFamily<unknown> | undefined }) =>
    family === undefined ||
    family.agencyIds.some(
      (id) => !family.failedIds.includes(id) && ageOf(family, id) >= CURRENT_MAX_AGE_MS,
    );
  // Without a connection nothing is on its way.
  const isAwaitingAny = createMemo(() => isOnline() && families().some(isAwaited));
  const isLoading = () => !hasData() && isAwaitingAny();
  const isLoadingMore = () => enabled() && hasData() && isAwaitingAny();
  const failure = createMemo<NearbyFailure | null>(
    () => {
      if (!enabled()) return null;
      if (!isOnline()) return { kind: "connection" };
      const asking = families();
      const askedIds = [...new Set(asking.flatMap(({ asked }) => asked.agencyIds))];
      const failedIds = askedIds.filter((id) =>
        asking.some(({ family }) => family?.failedIds.includes(id)),
      );
      if (failedIds.length === 0) return null;
      // A kind of card still on its way may yet arrive, so it counts as answered.
      const isPartial = failedIds.some((id) =>
        asking.some(
          ({ asked, family }) => asked.agencyIds.includes(id) && !family?.failedIds.includes(id),
        ),
      );
      if (askedIds.length > 1 && failedIds.length === askedIds.length && !isPartial)
        return { kind: "connection" };
      return { kind: "agencies", agencyIds: failedIds, isPartial };
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  const isOutsideServiceArea = createMemo(() => {
    if (hasData() || failure()) return false;
    // Explicit outside needs no proving fetch: fan-out is honestly empty.
    if (isOutsideCoverage()) return true;
    return (
      !isLoading() &&
      nearbyQuery.isSuccess &&
      (stationsQuery.isSuccess || context().stationCoveringIds.length === 0)
    );
  });

  const retry = () => {
    // Read the settled (suspension-safe) results: retry is a user gesture
    // that may fire before first settle (offline first load), where raw
    // query.data reads would suspend.
    for (const { query, items, settled } of [
      nearbyFamily,
      stationsFamily,
      savedFamily,
      savedStationsFamily,
    ]) {
      if (settled()?.failedIds.length || hasStaleItems(items()))
        void query.refetch({ cancelRefetch: false });
    }
  };

  const prefetch = async (): Promise<void> => {
    const options = queryOptions();
    const prefetchOption = async <T>(option: QueryOptions<T>) => {
      if (!option.enabled) return;
      // Same identity as the live queries (no activation segment).
      const queryKey = [...option.queryKey];
      await queryClient.prefetchQuery<NearbyFamily<T>>({ queryKey, queryFn: option.queryFn });
      const warmed = queryClient.getQueryData<NearbyFamily<T>>(queryKey);
      // A warm-up that reached nobody says nothing, so opening the panel starts afresh.
      if (warmed && isUnanswered(warmed) && Object.keys(warmed.answeredAt).length === 0)
        queryClient.removeQueries({ queryKey, exact: true, type: "inactive" });
    };

    await Promise.allSettled([
      prefetchOption<NearbyRouteArrival>(options.nearbyTransit),
      prefetchOption<NearbyStationArrival>(options.nearbyStations),
      prefetchOption<NearbyRouteArrival>(options.savedTransit),
      prefetchOption<NearbyStationArrival>(options.savedStations),
    ]);
  };

  const allQueriesIdle = createMemo(
    () =>
      (nearbyQuery.fetchStatus === "idle" || nearbyQuery.fetchStatus === "paused") &&
      (stationsQuery.fetchStatus === "idle" || stationsQuery.fetchStatus === "paused") &&
      (savedQuery.fetchStatus === "idle" || savedQuery.fetchStatus === "paused") &&
      (savedStationsQuery.fetchStatus === "idle" || savedStationsQuery.fetchStatus === "paused"),
  );

  return {
    mergedNearby,
    savedArrivals,
    savedStations,
    hasData,
    isLoading,
    isLoadingMore,
    failure,
    isOutsideServiceArea,
    isOutsideCoverage,
    retry,
    prefetch,
    allQueriesIdle,
  };
}
