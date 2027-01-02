import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import type { DeclaredSocketFeed } from "~/infrastructure/realtime/socketFeedFetch";
import {
  parseAgencyManifestConfig,
  type RealtimeFeedConfig,
  normalizeStationServices,
  SchematicSchema,
  type AgencyProvider,
  type Schematic,
  type StationRouteType,
  type StationServiceConfig,
  type StationsSourceContext,
  type TopologySourceContext,
} from "./types";
import * as Schema from "effect/Schema";
import {
  routesByRawId,
  withRenumberedLines,
  withSeededRouteIds,
  type RouteIdClaims,
} from "~/domain/surface/seededRouteIds";
import * as Effect from "effect/Effect";
import type { SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import { manifestFallbackBounds } from "~/domain/location/EffectiveAgency";
import { closedDayCallTest } from "~/domain/surface/closedDays";
import type { RealtimeSource } from "~/domain/surface/realtimeSource";
import type { StationsSource } from "~/domain/surface/stationsSource";
import type { TopologySource } from "~/domain/surface/topologySource";
import type { NearbyStationArrival } from "~/domain/surface/types";
import { declaredRouteType, inferRouteType } from "~/domain/surface/types";
import { deriveGtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { networkDocumentFeed } from "~/domain/realtimeFeedRouting";

export interface CreateAgencyProviderConfig {
  readonly manifest: unknown;
  readonly schematic?: unknown;
  /** Raw `route_id` claims the seed recorded, for an agency filing routes by short name. */
  readonly routeIdClaims?: RouteIdClaims;
}

/**
 * Adapter modules are shared by the browser and server registry, but only
 * server-side ports need them. Keep feeds, D1, and alert parsing out of the
 * hydration-critical client graph until a port is actually exercised.
 */
function lazyEffect<T, E>(load: () => Promise<Effect.Effect<T, E>>): Effect.Effect<T, E> {
  return Effect.flatMap(Effect.promise(load), (effect) => effect) as Effect.Effect<T, E>;
}

export function createLazySource<T>(load: () => Promise<T>): () => Promise<T> {
  let sourcePromise: Promise<T> | undefined;
  return () => {
    if (!sourcePromise) {
      sourcePromise = load().catch((error: unknown) => {
        sourcePromise = undefined;
        throw error;
      });
    }
    return sourcePromise;
  };
}

/** Services whose stations list in Nearby and Saved; other modes rely on route cards there. */
const STATION_CARD_ROUTE_TYPES: readonly StationRouteType[] = ["rail", "streetcar", "subway"];
const listsStationsNearby = (service: StationServiceConfig): boolean =>
  service.nearbyCards === true || STATION_CARD_ROUTE_TYPES.includes(service.routeType);

/** Every reader of the route map, and every notice, then knows the timetable's raw route IDs. */
function withRouteIds(
  manifest: AgencyProvider["manifest"],
  schematic: Schematic | undefined,
  claims: RouteIdClaims | undefined,
  filesByShortName: boolean,
): AgencyProvider["manifest"] {
  if (!claims) return manifest;
  const { alertInterpretation } = manifest;
  if (!filesByShortName) {
    const { routeLineMap } = withRenumberedLines(claims, alertInterpretation?.routeLineMap);
    return { ...manifest, alertInterpretation: { ...alertInterpretation, routeLineMap } };
  }
  const routeLineMap = withSeededRouteIds(claims, {
    routeLineMap: alertInterpretation?.routeLineMap,
    routeShortNames: manifest.routeShortNames,
    routeNames: [
      ...(alertInterpretation?.lineIds ?? []),
      ...(schematic?.lines.map(({ id }) => id) ?? []),
      ...(schematic?.stationIndex?.flatMap(({ lines, departureRouteIds = [] }) => [
        ...lines,
        ...departureRouteIds,
      ]) ?? []),
    ],
  });
  if (!routeLineMap) return manifest;
  const { routeLineMap: declared = {}, routeIdNormalization } = alertInterpretation ?? {};
  // A notice keeps its own route, which the map may fold into another's line.
  const aliases = Object.fromEntries(
    Object.keys(routeLineMap).flatMap((rawId) => {
      const [route] = Object.keys(claims[rawId] ?? {});
      return route && !Object.hasOwn(declared, rawId) ? [[rawId, route] as const] : [];
    }),
  );
  return {
    ...manifest,
    alertInterpretation: {
      ...alertInterpretation,
      routeLineMap,
      routeIdNormalization: {
        ...routeIdNormalization,
        aliases: { ...aliases, ...routeIdNormalization?.aliases },
      },
    },
  };
}

/** The declared sockets, each with every kind its URL carries. */
function declaredSocketFeeds(
  agencyId: string,
  feeds: readonly RealtimeFeedConfig[],
): readonly DeclaredSocketFeed[] {
  const gtfsRt = feeds.filter(
    (feed) => feed.kind === "trip_updates" || feed.kind === "vehicle_positions",
  );
  const byUrl = new Map<string, DeclaredSocketFeed>();
  for (const { url, socket } of gtfsRt) {
    if (!socket || byUrl.has(url)) continue;
    const sharing = gtfsRt.filter((feed) => feed.url === url);
    const isShareable = sharing.every(
      (feed) =>
        feed.format === "protobuf" &&
        !feed.auth &&
        !feed.accept &&
        !feed.devProxyPrefix &&
        feed.pollIntervalSeconds !== undefined &&
        feed.pollIntervalSeconds === sharing[0]!.pollIntervalSeconds &&
        JSON.stringify(feed.socket) === JSON.stringify(socket),
    );
    if (!isShareable)
      throw new Error(
        `Agency "${agencyId}": feeds on one socket need the same socket and pollIntervalSeconds, protobuf, and no auth, accept or devProxyPrefix`,
      );
    byUrl.set(url, { url, socket, kinds: sharing.map((feed) => feed.kind) });
  }
  return [...byUrl.values()];
}

/**
 * Instantiates an agency from its declarative files.
 *
 * This is intentionally the only place where manifest transport settings are
 * turned into provider functions. Registry entries therefore remain explicit
 * imports while an agency author only supplies JSON data.
 */
export function createAgencyProvider(config: CreateAgencyProviderConfig): AgencyProvider {
  const parsed = parseAgencyManifestConfig(config.manifest);
  const { staticTopology, realtime, alerts } = parsed;
  const schematic =
    config.schematic === undefined
      ? undefined
      : Schema.decodeUnknownSync(SchematicSchema)(config.schematic);
  const filesByShortName = staticTopology.routeIdField === "short_name";
  const manifest = withRouteIds(parsed.manifest, schematic, config.routeIdClaims, filesByShortName);
  const realtimeFeeds = realtime?.feeds ?? [];
  const pollingFeeds = [
    ...realtimeFeeds.filter(
      (feed) =>
        feed.kind !== "samsara_boards" &&
        feed.kind !== "cityway" &&
        feed.kind !== "buswhere" &&
        feed.kind !== "peak_transit" &&
        feed.kind !== "cadavl_swiv" &&
        feed.kind !== "passio" &&
        feed.kind !== "passio_boards" &&
        feed.kind !== "hubup" &&
        feed.kind !== "transloc" &&
        feed.kind !== "downtowner" &&
        feed.kind !== "etaspot" &&
        feed.kind !== "etaspot_boards" &&
        feed.kind !== "opentripplanner" &&
        feed.kind !== "bustime" &&
        feed.kind !== "connexionz" &&
        feed.kind !== "connexionz_boards" &&
        feed.kind !== "tripspark" &&
        feed.kind !== "infoweb" &&
        feed.kind !== "coachtracker_boards" &&
        feed.kind !== "arrival_pages" &&
        feed.kind !== "route_stop_etas" &&
        feed.kind !== "rt_predictions" &&
        feed.kind !== "webwatch" &&
        feed.kind !== "zenbus" &&
        feed.kind !== "tsimobile" &&
        feed.kind !== "train_map" &&
        feed.kind !== "station_timetables" &&
        feed.kind !== "swiftly" &&
        feed.kind !== "fleet_integrations",
    ),
    ...(alerts ?? []).map((source) =>
      // A slow outage list must not hold back the service alerts on its host.
      source.type === "json" && source.parser === "equipment-outages"
        ? { ...source, timeoutHoldsHost: false }
        : source,
    ),
  ];
  const socketFeeds = declaredSocketFeeds(manifest.id, realtimeFeeds);
  const socketFetch = (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { createSocketFeedFetch } = await import("~/infrastructure/realtime/socketFeedFetch");
      return createSocketFeedFetch(socketFeeds, fetch)(input, init);
    }) as typeof globalThis.fetch;
  const pollingFetch = (
    ctx: { readonly now?: () => number; readonly devProxyOrigin?: string },
    fetch: typeof globalThis.fetch,
    edgeCache?: Cache | null,
  ) =>
    createFeedPollingFetch(pollingFeeds, {
      fetch: socketFeeds.length > 0 ? socketFetch(fetch) : fetch,
      now: ctx.now,
      devProxyOrigin: ctx.devProxyOrigin,
      edgeCache,
    });
  const stationServices = normalizeStationServices(manifest.stationService);
  // A closed circuit has no schematic terminus. Keep its station order for
  // the map, but do not use the first/last drawn station as boarding evidence.
  const circuitLineIds = new Set(
    schematic?.lines
      .filter(({ points }) => {
        const first = points[0];
        const last = points.at(-1);
        return points.length > 2 && first.x === last?.x && first.y === last.y;
      })
      .map((line) => line.id),
  );
  // A line drawn out and back also closes, but a rider there still has two ways to go.
  const ringLineIds = new Set(
    schematic?.lines
      .filter(
        ({ id, points }) =>
          circuitLineIds.has(id) &&
          points.some(({ x, y }, index) => {
            const mirrored = points.at(-1 - index)!;
            return x !== mirrored.x || y !== mirrored.y;
          }),
      )
      .map((line) => line.id),
  );
  const terminusSequences = schematic?.sequences
    ? Object.fromEntries(
        Object.entries(schematic.sequences).filter(([lineId]) => !circuitLineIds.has(lineId)),
      )
    : undefined;
  const networkFeed = realtimeFeeds.map(networkDocumentFeed).find((feed) => feed !== undefined);
  if (
    networkFeed &&
    realtimeFeeds.filter((feed) => feed.kind !== "fleet_integrations").length !== 1
  ) {
    throw new Error(`Agency "${manifest.id}": a network document must be the sole realtime feed`);
  }

  if (
    realtimeFeeds.some((feed) => feed.kind === "passio_boards") &&
    realtimeFeeds.some(
      (feed) => feed.kind === "trip_updates" || feed.kind === "station_trip_updates",
    )
  ) {
    throw new Error(`Agency "${manifest.id}": passio_boards replaces trip prediction feeds`);
  }

  if (
    realtimeFeeds.some((feed) => feed.kind === "trip_updates" && feed.noDataTimes) &&
    !realtimeFeeds.some((feed) => feed.kind === "nextbus")
  ) {
    throw new Error(`Agency "${manifest.id}": noDataTimes needs a nextbus feed`);
  }

  if (
    realtimeFeeds.some((feed) => feed.kind === "connexionz_boards") &&
    !realtimeFeeds.some((feed) => feed.kind === "trip_updates")
  ) {
    throw new Error(`Agency "${manifest.id}": connexionz_boards only adds to trip_updates`);
  }

  if (
    realtimeFeeds.some((feed) => feed.kind === "etaspot_boards") &&
    !realtimeFeeds.some((feed) => feed.kind === "trip_updates")
  ) {
    throw new Error(`Agency "${manifest.id}": etaspot_boards only adds to trip_updates`);
  }

  // A shared feed may only contribute trips proven to belong to the seeded routes.
  const restrictToSeededTrips =
    staticTopology.sourceAgencyIds !== undefined || staticTopology.includedRouteIds !== undefined;

  const timetableRouteIds = new Set(
    realtimeFeeds.flatMap((feed) =>
      feed.kind === "trip_updates" ? (feed.timetableRouteIds ?? []) : [],
    ),
  );

  // Each reader below takes these for seeded route IDs, which a renumbered line's aren't.
  const routeIdClaims = filesByShortName ? config.routeIdClaims : undefined;
  // Alert selectors name raw IDs, which the seeded route list doesn't hold.
  const scopeWithClaims = (lookup: SourceAgencyScopeLookup | undefined) =>
    lookup && (() => Effect.map(lookup(), (scope) => ({ ...scope, routeIdClaims })));

  const isClosedDayCall = closedDayCallTest(
    manifest.alertInterpretation?.statedClosures,
    manifest.timezone,
    manifest.alertInterpretation?.routeLineMap,
  );

  const routeOfRawId = filesByShortName
    ? routesByRawId(routeIdClaims)
    : withRenumberedLines(
        config.routeIdClaims ?? {},
        parsed.manifest.alertInterpretation?.routeLineMap,
        (routeId) => declaredRouteType(routeId, manifest.routeInterpretation) !== undefined,
      ).ruleRoutes;
  /** The rules name routes, whose raw IDs change with the timetable. */
  const findRouteType = (routeId: string) =>
    declaredRouteType(routeId, manifest.routeInterpretation) ??
    inferRouteType(routeOfRawId.get(routeId) ?? routeId, manifest.routeInterpretation);
  // Every board asks for every call of the feed, whose routes are few.
  const routeTypes = new Map<string, ReturnType<typeof findRouteType>>();
  const routeTypeOf = (routeId: string) => {
    const type = routeTypes.get(routeId) ?? findRouteType(routeId);
    routeTypes.set(routeId, type);
    return type;
  };

  return {
    manifest,
    staticTopology,
    realtime: { feeds: realtimeFeeds },
    ...(socketFeeds.length > 0 || realtimeFeeds.some(({ auth }) => auth?.type === "token_login")
      ? { feedFetch: (fetch, ctx) => pollingFetch(ctx, fetch) }
      : {}),
    alerts,
    schematic,
    snapshot: {
      get: async (ctx) => {
        const { fetchAgencyAlerts } = await import("~/infrastructure/realtime/fetchAgencyAlerts");
        return Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: manifest.id,
            sources: alerts ?? [],
            fetch: pollingFetch(ctx, ctx.fetch, ctx.alertConditionalCache),
            now: ctx.now,
            locale: ctx.locale ?? manifest.locale,
            timeZone: manifest.timezone,
            manifest,
            stationIndex: schematic?.stationIndex,
            schematic,
            getSecret: ctx.getSecret,
            devProxyOrigin: ctx.devProxyOrigin,
            getRoutesForTrips: ctx.getRoutesForTrips,
            getSourceAgencyScope: scopeWithClaims(ctx.getSourceAgencyScope),
            identityGeneration: ctx.identityGeneration,
            getRouteNames: ctx.getRouteNames,
            sourceAgencyIds: staticTopology.sourceAgencyIds,
            includedRouteIds: staticTopology.includedRouteIds,
            excludedRouteIds: staticTopology.excludedRouteIds,
            sourceTypes: ctx.alertSourceTypes,
            keepFailedPages: ctx.keepFailedAlertPages,
            sharedReads: ctx.sharedStationReads,
            conditionalCache: ctx.alertConditionalCache,
            hostLimiter: ctx.alertHostLimiter,
            requestCache: ctx.requestCache,
          }),
        );
      },
    },
    ...(staticTopology.feeds && staticTopology.feeds.length > 0
      ? {
          createTopologySource: (ctx: TopologySourceContext): TopologySource => {
            const getSource = createLazySource(() =>
              import("~/infrastructure/storage/surfaceStore/topology").then(
                ({ createD1TopologySource }) =>
                  createD1TopologySource({
                    d1: ctx.d1 as Parameters<typeof createD1TopologySource>[0]["d1"],
                    agencyId: manifest.id,
                    fetch: ctx.fetch,
                    now: ctx.now,
                    getSecret: ctx.getSecret,
                    source: staticTopology.source ?? "nextbus",
                    nextbusSlug: staticTopology.agencySlug,
                    routeInterpretation: manifest.routeInterpretation,
                    defaultRouteColor: staticTopology.defaultColor,
                    fallbackBounds: manifestFallbackBounds(manifest),
                    stationIndex: schematic?.stationIndex,
                    seedConfig: {
                      ...deriveGtfsProjectionConfig(manifest, staticTopology, realtimeFeeds),
                      feeds: staticTopology.feeds ?? [],
                    },
                  }),
              ),
            );

            return {
              fetchTopology: () =>
                lazyEffect(() => getSource().then((source) => source.fetchTopology())),
              shouldRefreshTopology: () =>
                lazyEffect(() => getSource().then((source) => source.shouldRefreshTopology())),
              syncTopology: () =>
                lazyEffect(() => getSource().then((source) => source.syncTopology())),
            };
          },
        }
      : {}),
    createRealtimeSource: (ctx): RealtimeSource => {
      const getSource = createLazySource(() =>
        import("~/infrastructure/realtime/genericGtfsRealtimeSource").then(
          ({ createGenericGtfsRealtimeSource }) =>
            createGenericGtfsRealtimeSource({
              agencyId: manifest.id,
              stopLocations: realtimeFeeds.some(
                (feed) =>
                  ("completeTripUpdates" in feed && feed.completeTripUpdates) ||
                  ("duplicateVehicleFixes" in feed && feed.duplicateVehicleFixes === "current-leg"),
              )
                ? new Map(
                    (schematic?.stationIndex ?? []).flatMap((station) =>
                      station.platformIds.map((id) => [id, station] as const),
                    ),
                  )
                : undefined,
              vehicleOnlyRouteIds: new Set(
                staticTopology.vehicleOnlyRoutes?.map((route) => route.id),
              ),
              restrictToSeededTrips,
              routeIdClaims,
              feedSharedWithOtherAgencies: staticTopology.sourceAgencyIds !== undefined,
              getRoutesForTrips: ctx.getRoutesForTrips,
              getTripTerminals: ctx.getTripTerminals,
              getTripsByBlockStart: ctx.getTripsByBlockStart,
              getBlockRuns: ctx.getBlockRuns,
              getScheduledStopTimes: ctx.getScheduledStopTimes,
              getSourceAgencyScope: ctx.getSourceAgencyScope,
              getNetworkStopIds: ctx.getNetworkStopIds,
              feeds: realtimeFeeds,
              fetch: pollingFetch(ctx, ctx.fetch),
              now: ctx.now,
              getSecret: ctx.getSecret,
              devProxyOrigin: ctx.devProxyOrigin,
              routeInterpretation: manifest.routeInterpretation,
              routeLineMap: manifest.alertInterpretation?.routeLineMap,
              routeShortNames: manifest.routeShortNames,
            }),
        ),
      );

      return {
        fetchRealtime: (topology, options) => {
          const read = lazyEffect(() =>
            getSource().then((source) => source.fetchRealtime(topology, options)),
          );
          return isClosedDayCall || timetableRouteIds.size > 0
            ? Effect.map(read, (result) => ({
                ...result,
                arrivals: result.arrivals.filter(
                  (call) => !isClosedDayCall?.(call) && !timetableRouteIds.has(call.routeId),
                ),
              }))
            : read;
        },
      };
    },
    ...(stationServices.length > 0
      ? {
          createStationsSource: (ctx: StationsSourceContext): StationsSource => {
            const getSources = createLazySource(() =>
              import("~/infrastructure/realtime/genericStationsSource").then(
                ({ createGenericStationsSource }) => {
                  const sharedArrivals = {};
                  return stationServices.map((service) =>
                    createGenericStationsSource({
                      agencyId: manifest.id,
                      sharedArrivals,
                      restrictToSeededTrips,
                      routeIdClaims,
                      getRoutesForTrips: ctx.getRoutesForTrips,
                      getTripsByBlockStart: ctx.getTripsByBlockStart,
                      getBlockRuns: ctx.getBlockRuns,
                      getScheduledStopTimes: ctx.getScheduledStopTimes,
                      timetableHasEnded: ctx.timetableHasEnded,
                      getSourceAgencyScope: ctx.getSourceAgencyScope,
                      getTripTerminals: ctx.getTripTerminals,
                      getRouteTerminals: ctx.getRouteTerminals,
                      getNetworkStopIds: ctx.getNetworkStopIds,
                      getStopNames: ctx.getStopNames,
                      sharedReads: ctx.sharedStationReads,
                      getRouteNames: ctx.getRouteNames,
                      routeShortNames: manifest.routeShortNames,
                      getDirectionsForTrips: ctx.getDirectionsForTrips,
                      warmTripFacts: ctx.warmTripFacts,
                      staticRouteIdField: staticTopology.routeIdField,
                      stations: schematic?.stationIndex ?? [],
                      feeds: service.boardFeed
                        ? realtimeFeeds.filter(({ kind }) => kind === service.boardFeed)
                        : realtimeFeeds,
                      fetch: pollingFetch(ctx, ctx.fetch ?? globalThis.fetch),
                      now: ctx.now,
                      directionLiterals: manifest.directionLiterals,
                      routeType: service.routeType,
                      splitByLine: service.splitByLine,
                      livePredictions: service.livePredictions,
                      turnaroundLineIds: service.turnaroundLineIds,
                      lineMetadata: schematic?.lines,
                      lineSequences: terminusSequences,
                      ringLineIds,
                      getSecret: ctx.getSecret,
                      devProxyOrigin: ctx.devProxyOrigin,
                      routeInterpretation: manifest.routeInterpretation,
                      routeLineMap: manifest.alertInterpretation?.routeLineMap,
                      // Multi-mode agencies partition departures by mode so a
                      // rail panel never renders bus departures with rail
                      // labels (and vice versa). Single-service agencies keep
                      // the unfiltered behaviour they already had, unless their
                      // board feed knows nothing of the other mode's lines.
                      predictionFilter:
                        stationServices.length > 1 || service.boardFeed
                          ? (routeId: string) => routeTypeOf(routeId) === service.routeType
                          : undefined,
                      isClosedDayCall,
                    }),
                  );
                },
              ),
            );

            /**
             * Merges per-mode station cards by card id. Modes serve disjoint
             * departures, so groups concatenate and each keeps its own line id,
             * which is what lets the card mark the combined rows as a transfer.
             *
             * A card's route type and line name describe the card, not a row of
             * it, so a card that ends up holding two modes states neither. It
             * previously kept whichever contributor sorted first, which made a
             * bus departure render under a rail card's title: `StationArrivalCard`
             * reads `routeType === "rail"` to decide between "ION at Conestoga
             * Station" and the bare station name, so one mode's identity was
             * presented over the other mode's departures. Real agencies have
             * these stations, GRT's Conestoga and Fairway among them, where ION
             * and a bus route both call.
             *
             * Leaving both unset is the honest answer rather than picking a
             * loser. The card then reads as the station it is, and the per-group
             * line ids still distinguish the modes on the rows themselves.
             */
            const mergeCards = (
              results: readonly (readonly NearbyStationArrival[])[],
            ): readonly NearbyStationArrival[] => {
              const merged = new Map<string, NearbyStationArrival>();
              for (const cards of results) {
                for (const card of cards) {
                  const previous = merged.get(card.id);
                  if (!previous) {
                    merged.set(card.id, card);
                    continue;
                  }
                  const arrivals = [...previous.arrivals, ...card.arrivals].sort(
                    (a, b) => (a.times[0] ?? Infinity) - (b.times[0] ?? Infinity),
                  );
                  // Identity follows the modes that actually produced
                  // departures, not the modes that produced a card. Every
                  // declared service returns a card for every station it serves
                  // whether or not it has anything to say, so counting a silent
                  // contributor would strip the identity off a single-mode card
                  // that merely shares a station with another mode.
                  const bothProduced = previous.arrivals.length > 0 && card.arrivals.length > 0;
                  const mixed =
                    bothProduced &&
                    (previous.routeType ?? undefined) !== (card.routeType ?? undefined);
                  const contributor =
                    card.arrivals.length > 0 && previous.arrivals.length === 0 ? card : previous;
                  merged.set(card.id, {
                    ...previous,
                    lineIds: [...new Set([...previous.lineIds, ...card.lineIds])],
                    lineName: mixed ? undefined : (contributor.lineName ?? previous.lineName),
                    routeType: mixed ? undefined : (contributor.routeType ?? previous.routeType),
                    arrivals,
                    ...(previous.livePredictionsOnly || card.livePredictionsOnly
                      ? { livePredictionsOnly: true as const }
                      : {}),
                    arrivalsStale:
                      previous.arrivalsStale === true || card.arrivalsStale === true
                        ? true
                        : undefined,
                  });
                }
              }
              return [...merged.values()];
            };

            return {
              fetchNearby: (query) =>
                lazyEffect(() =>
                  getSources().then((sources) =>
                    Effect.all(
                      sources
                        .filter((_, index) => listsStationsNearby(stationServices[index]!))
                        .map((source) => source.fetchNearby(query)),
                    ).pipe(Effect.map(mergeCards)),
                  ),
                ),
              fetchSaved: (query) =>
                lazyEffect(() =>
                  getSources().then((sources) =>
                    Effect.all(
                      sources
                        .filter((_, index) => listsStationsNearby(stationServices[index]!))
                        .map((source) => source.fetchSaved(query)),
                    ).pipe(Effect.map(mergeCards)),
                  ),
                ),
              fetchByIds: (query) =>
                lazyEffect(() =>
                  getSources().then((sources) =>
                    Effect.all(sources.map((source) => source.fetchByIds(query))).pipe(
                      Effect.map(mergeCards),
                    ),
                  ),
                ),
            };
          },
        }
      : {}),
  };
}
