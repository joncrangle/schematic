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
  /** Each agency's cards in the order asked, with a failed agency's last ones in its place. */
  readonly items: readonly T[];
  readonly agencyIds: readonly string[];
  readonly failedIds: readonly string[];
  /** When each agency last answered. */
  readonly answeredAt: Readonly<Record<string, number>>;
  /** Others are still on their way, and only those that answered are in `answeredAt`. */
  readonly isPartial?: boolean;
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
/** Polling keeps answers younger than this, so an older one was left from before the panel reopened. */
const CURRENT_MAX_AGE_MS = 60_000;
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
 * Asks every agency at once. One agency's failure keeps its last cards and is recorded, so the
 * others' answers are never lost and the panel can name it. On a first load each agency's cards
 * show as they arrive.
 */
async function loadFamily<T extends { readonly agencyId?: string }>(
  queryKey: readonly unknown[],
  agencyIds: readonly string[],
  fetch: (agencyId: string) => Promise<readonly T[]>,
): Promise<NearbyFamily<T>> {
  const arrived: Record<string, { readonly items: readonly T[]; readonly at: number }> = {};
  const showArrived = () => {
    const answeredIds = agencyIds.filter((id) => arrived[id]);
    const state = queryClient.getQueryState<NearbyFamily<T>>(queryKey);
    if (answeredIds.length === agencyIds.length || state?.fetchStatus !== "fetching") return;
    const shown = state.data;
    if (shown && !(shown.isPartial && Object.keys(shown.answeredAt).length < answeredIds.length))
      return;
    queryClient.setQueryData<NearbyFamily<T>>(queryKey, {
      items: answeredIds.flatMap((id) => arrived[id]!.items),
      agencyIds,
      failedIds: [],
      answeredAt: Object.fromEntries(answeredIds.map((id) => [id, arrived[id]!.at])),
      isPartial: true,
    });
  };
  const requests = agencyIds.map(async (id) => {
    const items = await withTimeout(fetch(id));
    arrived[id] = { items, at: Date.now() };
    showArrived();
    return items;
  });
  const settled = await Promise.allSettled(requests);
  const errors = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  // When nobody answers, the query's own single retry runs before the failure settles.
  const isRetry = (queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0) > 0;
  if (
    errors.length > 0 &&
    errors.length === agencyIds.length &&
    !isRetry &&
    !errors.some((error) => error instanceof AgencyTimeoutError)
  )
    throw errors[0];

  const previous = queryClient.getQueryData<NearbyFamily<T>>(queryKey);
  const answeredAt: Record<string, number> = {};
  const failedIds: string[] = [];
  const items = settled.flatMap((result, index) => {
    const id = agencyIds[index]!;
    if (result.status === "fulfilled") {
      answeredAt[id] = arrived[id]!.at;
      return result.value;
    }
    failedIds.push(id);
    const last = previous?.answeredAt[id];
    if (last === undefined) return [];
    answeredAt[id] = last;
    return previous!.items.filter((item) => item.agencyId === id);
  });
  return { items, agencyIds, failedIds, answeredAt };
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
  location: Accessor<NearbyQueryLocation | null>,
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
  /** Cards from a failed agency or an earlier opening are last known ones, until too old to show. */
  const toItems = <T extends { readonly agencyId?: string }>(
    family: NearbyFamily<T>,
  ): readonly T[] =>
    family.items.flatMap((item) => {
      const id = item.agencyId ?? "";
      const age = ageOf(family, id);
      if (isOnline() && !family.failedIds.includes(id) && age < CURRENT_MAX_AGE_MS) return [item];
      return age < LAST_KNOWN_MAX_AGE_MS ? [{ ...item, arrivalsStale: true }] : [];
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
  /** An answer from an earlier opening is being asked for again, so it can't say nothing is there. */
  const isAwaited = ({ family }: { readonly family: NearbyFamily<unknown> | undefined }) =>
    family === undefined ||
    family.isPartial === true ||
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
      // A slow request must not delay naming an agency that already failed, but while there is
      // nothing to show, the first answers are waited for so one message covers them.
      if (!hasData() && asking.every(isAwaited)) return null;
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
      if (settled()?.failedIds.length || hasStaleItems(items())) void query.refetch();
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
