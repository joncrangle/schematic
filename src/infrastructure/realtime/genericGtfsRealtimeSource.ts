import { createSamsaraRealtimeSource } from "./samsara/samsaraBoards";
import { createBusWhereRealtimeSource } from "./buswhere/buswhereSource";
import { createCitywayRealtimeSource } from "./cityway/citywaySource";
import { createPeakTransitRealtimeSource } from "./peakTransit/peakTransitSource";
import { createSwivRealtimeSource } from "./cadavlSwiv/swivSource";
import { createPassioRealtimeSource, fetchPassioBoardArrivals } from "./passio/passioSource";
import { createHubupRealtimeSource } from "./hubup/hubupSource";
import { createZenbusRealtimeSource } from "./zenbus/zenbusSource";
import { createArrivalPagesRealtimeSource } from "./arrivalPages";
import { createRouteStopEtasRealtimeSource } from "./routeStopEtas";
import { createCoachTrackerRealtimeSource } from "./coachTracker/coachTrackerSource";
import { createRtPredictionsRealtimeSource } from "./rtPredictions/rtPredictionsSource";
import { createWebWatchRealtimeSource } from "./webwatch";
import { createInfoWebRealtimeSource } from "./infoweb/infowebSource";
import { createTripSparkRealtimeSource } from "./tripspark/tripsparkSource";
import { createBusTimeRealtimeSource } from "./bustime/bustimeSource";
import {
  createConnexionzRealtimeSource,
  fetchConnexionzBoardCalls,
} from "./connexionz/connexionzSource";
import { createMappedDeparturesSource } from "./mappedStationDepartures";
import { createTranslocRealtimeSource } from "./transloc/translocSource";
import { createDowntownerRealtimeSource } from "./downtowner/downtownerSource";
import { createEtaSpotRealtimeSource, fetchEtaSpotBoardCalls } from "./etaspot/etaspotSource";
import { createOpenTripPlannerRealtimeSource } from "./opentripplanner/opentripplannerSource";
import { createFleetIntegrationsSource } from "./fleetIntegrations/fleetIntegrationsSource";
import { createSwiftlyRealtimeSource } from "./swiftly/swiftlySource";
import { feedMatchesScope } from "./feedScope";
import { prepareScheduledPredictions } from "./scheduledPredictions";
import { withPublishedRouteIds } from "./tripSequenceStopJoin";
import { selectSeededTrips } from "./seededTripScope";
import type { TripRouteLookup } from "~/domain/surface/boarding";
import { resolveFeedTrips } from "./scheduledTripJoin";
import * as Effect from "effect/Effect";
import type { LiveVehiclePosition } from "~/domain/surface/types";
import { decodeGtfsRealtimeFeed } from "./gtfsRealtimeDecoder";
import { gtfsRealtimeBytes } from "./gtfsRealtimePascalJson";
import { cancelledTripsSources, dropCancelledTrips, fetchCancelledTripIds } from "./cancelledTrips";
import {
  readRideVehicles,
  dropsScheduleOnlyPredictions,
  keepsSkippedOrigin,
  trackedFixMaxAgeMs,
  trackedTripIds,
  trackedVehicleIds,
  vehicleStopSequences,
} from "./trackedTrips";
import { departureGraceMs, withDepartureHold } from "~/domain/surface/departureHold";
import { redactFeedUrl } from "./feedAuth";
import { fetchDecodedFeeds, TransportFailure } from "./fetchDecodedFeeds";
import { isCutShort, listsAnyTrip } from "./feedMessageWalk";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSnapshot,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RouteInterpretationConfig } from "~/agencies";
import { canonicalRouteId, routeIdMatcher, translateRawRouteId } from "~/domain/surface/routeIds";
import { fetchNextBusRealtime, timeUntimedCalls } from "./nextBusRealtimeSource";
import { fetchTmixRealtime, inferTmixCallDirection } from "./tmix/tmixRealtimeSource";
import { inferDirectionFromBearing, type LiveVehiclePosition } from "~/domain/surface/types";
import { createTsimobileRealtimeSource } from "./tsimobile/tsimobileSource";
import { createTrainMapRealtimeSource } from "./trainMap/trainMapSource";
import { createStationTimetablesRealtimeSource } from "./stationTimetables/stationTimetablesSource";
import { createFerrySailingRealtimeSource } from "./ferrySailings/ferrySailingSource";
import { createVesselSailingsRealtimeSource } from "./ferrySailings/vesselSailingsSource";
import { resolveNetworkDocumentFeed } from "~/domain/realtimeFeedRouting";
import { logger } from "~/infrastructure/logging/logger";

export interface GenericGtfsRealtimeSourceOptions {
  readonly stopLocations?: import("./scheduledPredictions").PredictionIdentityOptions["stopLocations"];
  readonly getNetworkStopIds?: import("~/domain/surface/boarding").NetworkStopLookup;
  readonly vehicleOnlyRouteIds?: ReadonlySet<string>;
  readonly getScheduledStopTimes?: import("~/domain/surface/scheduledStopTimes").ScheduledStopLookup;
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly restrictToSeededTrips?: boolean;
  readonly routeIdClaims?: import("~/domain/surface/seededRouteIds").RouteIdClaims;
  /** Other operators publish in the same feed, so a route-less vehicle's owner is unknown. */
  readonly feedSharedWithOtherAgencies?: boolean;
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly getTripTerminals?: import("~/domain/surface/boarding").TripTerminalLookup;
  readonly getTripsByBlockStart?: import("~/domain/surface/boarding").BlockTripLookup;
  readonly getBlockRuns?: import("~/domain/surface/boarding").BlockRunLookup;
  readonly agencyId: string;
  readonly feeds: readonly RealtimeFeedConfig[];
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  readonly routeInterpretation?: RouteInterpretationConfig;
  /**
   * Manifest-driven raw-to-canonical route translation (same semantics as
   * `alertInterpretation.routeLineMap`): raw GTFS-RT branch IDs map to stable
   * agency-local canonical route IDs. Providers without a mapping keep
   * exact/default matching.
   */
  readonly routeLineMap?: Readonly<Record<string, string>>;
  readonly routeShortNames?: Readonly<Record<string, string>>;
}

type GenericGtfsFeed = Extract<RealtimeFeedConfig, { kind: "vehicle_positions" | "trip_updates" }>;

const timesNoData = (feed: GenericGtfsFeed): boolean =>
  feed.kind === "trip_updates" && feed.noDataTimes !== undefined;

function findFeeds<K extends RealtimeFeedConfig["kind"]>(
  feeds: readonly RealtimeFeedConfig[],
  kind: K,
): Extract<RealtimeFeedConfig, { kind: K }>[] {
  return feeds.filter(
    (feed): feed is Extract<RealtimeFeedConfig, { kind: K }> => feed.kind === kind,
  );
}

/**
 * Expands a canonical route allowlist to include raw IDs that map to it, so
 * the wire decoder's pre-materialization filter keeps mapped entities.
 * Comparison reuses `routeIdsMatch` to stay consistent with decode filtering.
 */
function expandRouteFilter(
  requested: ReadonlySet<string> | undefined,
  routeLineMap: Readonly<Record<string, string>> | undefined,
): ReadonlySet<string> | undefined {
  if (!requested || requested.size === 0 || !routeLineMap) return requested;
  const expanded = new Set(requested);
  const isWanted = routeIdMatcher(requested);
  for (const [raw, canonical] of Object.entries(routeLineMap))
    if (isWanted(canonical)) expanded.add(raw);
  return expanded;
}

function normalizeRealtimeRouteId(
  routeId: string,
  topology: StaticSnapshot,
  opts: Pick<GenericGtfsRealtimeSourceOptions, "routeLineMap" | "routeShortNames">,
): string {
  const isSeeded = (id: string) =>
    topology.catalogRouteIds?.has(id) ?? topology.routes.some((route) => route.routeId === id);
  // A route with its own card keeps its buses, even when the map draws it on another's line.
  const own = routeId.trim();
  const named = opts.routeShortNames?.[own];
  const seeded = [own, named].find((id) => id !== undefined && isSeeded(id));
  if (seeded) return seeded;
  const translated = translateRawRouteId(routeId, opts.routeLineMap);
  return canonicalRouteId(translated, topology.routes) ?? translated;
}

export function createGenericGtfsRealtimeSource(
  options: GenericGtfsRealtimeSourceOptions,
): RealtimeSource {
  const opts = withPublishedRouteIds(options);
  const fleets = opts.feeds.filter((feed) => feed.kind === "fleet_integrations");
  if (fleets.length) {
    const baseFeeds = opts.feeds.filter((feed) => feed.kind !== "fleet_integrations");
    const base = baseFeeds.length
      ? createGenericGtfsRealtimeSource({ ...opts, feeds: baseFeeds })
      : undefined;
    const fleetSources = fleets.map((feed) => ({
      feed,
      source: createFleetIntegrationsSource({ ...opts, feed }),
    }));
    return {
      fetchRealtime: (topology, filter) =>
        Effect.gen(function* () {
          const requested = topology.routes.filter(
            (route) => !filter?.routeIds?.size || filter.routeIds.has(route.routeId),
          );
          const activeFleets = fleetSources.filter(({ feed }) =>
            requested.some((route) => feed.routeIds.includes(route.routeId)),
          );
          const baseRoutes = requested.filter(
            (route) => !opts.vehicleOnlyRouteIds?.has(route.routeId),
          );
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? 40));
          const selectedFleets = activeFleets.slice(0, budget);
          const calls = selectedFleets.map(({ source }) =>
            source.fetchRealtime(topology, { ...filter, maxSubrequests: 1 }),
          );
          if (base && baseRoutes.length && budget > selectedFleets.length)
            calls.push(
              base.fetchRealtime(
                { ...topology, routes: baseRoutes },
                {
                  ...filter,
                  routeIds: new Set(baseRoutes.map((route) => route.routeId)),
                  maxSubrequests: budget - selectedFleets.length,
                },
              ),
            );
          if (!calls.length)
            return {
              agencyId: opts.agencyId,
              updatedAt: (opts.now ?? Date.now)(),
              vehicles: [],
              arrivals: [],
              partial: requested.length > 0,
            };
          const exits = yield* Effect.all(
            calls.map((call) => Effect.exit(call)),
            { concurrency: "unbounded" },
          );
          const successful = exits.flatMap((exit) => (exit._tag === "Success" ? [exit.value] : []));
          if (!successful.length)
            return yield* Effect.fail(
              new RealtimeError({
                agencyId: opts.agencyId,
                message: "All realtime sources unavailable",
              }),
            );
          return {
            agencyId: opts.agencyId,
            updatedAt: Math.min(...successful.map((result) => result.updatedAt)),
            vehicles: successful.flatMap((result) => result.vehicles),
            arrivals: successful.flatMap((result) => result.arrivals),
            partial:
              exits.some((exit) => exit._tag === "Failure") ||
              successful.some((result) => result.partial) ||
              selectedFleets.length < activeFleets.length ||
              (baseRoutes.length > 0 && base !== undefined && budget <= selectedFleets.length),
          };
        }),
    };
  }
  const networkFeed = resolveNetworkDocumentFeed(opts.feeds);
  const boardOptions = {
    ...opts,
    requestTimeoutMs:
      networkFeed && "requestTimeoutMs" in networkFeed ? networkFeed.requestTimeoutMs : undefined,
  };
  if (networkFeed?.kind === "samsara_boards")
    return createSamsaraRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "cityway")
    return createCitywayRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "peak_transit")
    return createPeakTransitRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "buswhere")
    return createBusWhereRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "cadavl_swiv")
    return createSwivRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "passio")
    return createPassioRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "hubup")
    return createHubupRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "tripspark")
    return createTripSparkRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "infoweb")
    return createInfoWebRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "coachtracker_boards")
    return createCoachTrackerRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "arrival_pages")
    return createArrivalPagesRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "route_stop_etas")
    return createRouteStopEtasRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "rt_predictions")
    return createRtPredictionsRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "webwatch")
    return createWebWatchRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "bustime")
    return createBusTimeRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "connexionz")
    return createConnexionzRealtimeSource({ ...boardOptions, feed: networkFeed });
  if (networkFeed?.kind === "transloc")
    return createTranslocRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "downtowner")
    return createDowntownerRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "etaspot")
    return createEtaSpotRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "opentripplanner")
    return createOpenTripPlannerRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "zenbus")
    return createZenbusRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "tsimobile")
    return createTsimobileRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "train_map")
    return createTrainMapRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "station_timetables")
    return createStationTimetablesRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "ferry_sailing_boards")
    return createFerrySailingRealtimeSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "ferry_vessel_sailings")
    return createVesselSailingsRealtimeSource({ ...opts, feed: networkFeed });
  const swiftly = opts.feeds.find((feed) => feed.kind === "swiftly");
  if (swiftly) return createSwiftlyRealtimeSource({ ...opts, feed: swiftly });
  const mappedFeeds = opts.feeds.filter(
    (feed): feed is Extract<RealtimeFeedConfig, { kind: "station_departures" }> =>
      feed.kind === "station_departures" &&
      feed.responseMapping !== undefined &&
      feed.method !== "POST",
  );
  if (mappedFeeds.length) {
    const vehicleOnlyFeeds = opts.feeds.filter((feed) => feed.kind === "vehicle_positions");
    if (mappedFeeds.length + vehicleOnlyFeeds.length === opts.feeds.length) {
      const boards = createMappedDeparturesSource(opts, mappedFeeds);
      if (!vehicleOnlyFeeds.length) return boards;
      const vehicles = createGenericGtfsRealtimeSource({ ...opts, feeds: vehicleOnlyFeeds });
      // Route tracking alone needs vehicles, so a board never waits for them.
      return {
        fetchRealtime: (topology, options) =>
          (options?.vehiclesOnly ? vehicles : boards).fetchRealtime(topology, options),
      };
    }
  }
  const agencyId = opts.agencyId;
  const now = opts.now ?? (() => Date.now());

  const vehicleFeeds = findFeeds(opts.feeds, "vehicle_positions");
  const tripFeeds = findFeeds(opts.feeds, "trip_updates");
  const nextBusFeeds = findFeeds(opts.feeds, "nextbus");
  const tmixFeeds = findFeeds(opts.feeds, "tmix_anyride");
  const boardFeeds = findFeeds(opts.feeds, "passio_boards");
  const connexionzBoards = findFeeds(opts.feeds, "connexionz_boards")[0];

  const etaspotBoards = findFeeds(opts.feeds, "etaspot_boards")[0];

  const networkStopIds: Effect.Effect<readonly string[]> =
    opts.getNetworkStopIds?.().pipe(Effect.orElseSucceed(() => [])) ?? Effect.succeed([]);

  const fetchBoards = (
    topology: StaticSnapshot,
    requestStopIds: ReadonlySet<string>,
    getVehicles: () => Promise<readonly LiveVehiclePosition[]>,
    options?: RealtimeFetchOptions,
  ) => {
    // Only seeded routes may appear, so an unscoped read still names them.
    const routeIds = expandRouteFilter(
      options?.routeIds?.size
        ? options.routeIds
        : new Set(topology.routes.map((route) => route.routeId)),
      opts.routeLineMap,
    );
    const stopIds = options?.stopIds?.size
      ? options.stopIds
      : new Set(topology.routes.flatMap((route) => route.stops.map((stop) => stop.id)));
    const routesByStop = new Map<string, Set<string>>();
    const stopLocations = new Map(
      topology.routes.flatMap((route) => route.stops.map((stop) => [stop.id, stop] as const)),
    );
    for (const route of topology.routes)
      for (const stop of route.stops)
        routesByStop.set(stop.id, (routesByStop.get(stop.id) ?? new Set()).add(route.routeId));
    return Effect.tryPromise({
      try: () =>
        Promise.all(
          boardFeeds.map((feed) =>
            fetchPassioBoardArrivals(feed, {
              fetch: opts.fetch,
              now,
              devProxyOrigin: opts.devProxyOrigin,
              maxSubrequests: options?.maxSubrequests,
              routeIds,
              stopIds,
              requestStopIds,
              routesByStop,
              stopLocations,
              getVehicles,
              getScheduledStopTimes: opts.getScheduledStopTimes,
            }),
          ),
        ),
      catch: (cause) =>
        new RealtimeError({ agencyId, message: "Passio departure boards unavailable", cause }),
    });
  };

  const mapError =
    (feed: RealtimeFeedConfig, label: string) =>
    (cause: unknown): RealtimeError => {
      if (cause instanceof TransportFailure && (cause.status === 401 || cause.status === 403)) {
        console.warn(
          `[${agencyId.toUpperCase()} Realtime] GTFS-RT feed rejected with HTTP ${cause.status} for ${redactFeedUrl(feed.url)}.\n` +
            `Reason: this feed requires credentials that were not accepted. Check the agency manifest auth settings and configured secret.`,
        );
      }
      const message =
        cause instanceof TransportFailure
          ? cause.message
          : cause instanceof Error
            ? `GTFS-RT ${label} decode failed: ${cause.message}`
            : String(cause);
      return new RealtimeError({ agencyId, message, cause });
    };

  const decodeFeed = (
    feed: GenericGtfsFeed,
    label: string,
    options?: RealtimeFetchOptions,
    trackedTrips?: Effect.Effect<{
      readonly tripIds: ReadonlySet<string>;
      readonly vehicleIds: ReadonlySet<string>;
    }>,
    vehicleSequences?: Effect.Effect<ReadonlyMap<string, number>>,
  ) => ({
    url: feed.url,
    auth: feed.auth,
    devProxyPrefix: feed.devProxyPrefix,
    format: feed.format,
    accept: feed.accept,
    decode: (body: Uint8Array) =>
      Effect.flatMap(gtfsRealtimeBytes(feed, body), (bytes) =>
        resolveFeedTrips(bytes, feed, {
          ...opts,
          now,
          routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
          stopIds: options?.stopIds,
        }).pipe(
          Effect.bind("tracked", () =>
            trackedTrips && dropsScheduleOnlyPredictions(feed)
              ? trackedTrips
              : Effect.succeed(undefined),
          ),
          Effect.bind("vehicleSequencesRead", () =>
            vehicleSequences && keepsSkippedOrigin(feed)
              ? vehicleSequences
              : Effect.succeed(undefined),
          ),
          Effect.flatMap(({ tripRoutes, staticTripIds, tracked, vehicleSequencesRead }) =>
            prepareScheduledPredictions(bytes, {
              ...feed,
              ...(timesNoData(feed) ? { noDataIsDelayed: true as const } : {}),
              trackedTripIds: tracked?.tripIds,
              trackedVehicleIds: tracked?.vehicleIds,
              vehicleStopSequences: vehicleSequencesRead,
              readAt: now(),
              stopLocations: opts.stopLocations,
              routeInterpretation: opts.routeInterpretation,
              tripRoutes,
              staticTripIds,
              getScheduledStopTimes: opts.getScheduledStopTimes,
              getSourceAgencyScope: opts.getSourceAgencyScope,
              stopIds: options?.stopIds,
              routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
            }).pipe(
              Effect.flatMap((predictionOptions) =>
                decodeGtfsRealtimeFeed(bytes, {
                  ...predictionOptions,
                  vehicleTripSource: feed.vehicleTripSource,
                  tripRoutes,
                  idNamespace: feed.idNamespace,
                  routeInterpretation: opts.routeInterpretation,
                  unreliableVehicleFields: feed.unreliableVehicleFields,
                  duplicateVehicleFixes: feed.duplicateVehicleFixes,
                  routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
                  knownRouteIds: expandRouteFilter(options?.knownRouteIds, opts.routeLineMap),
                  stopIds: options?.stopIds,
                }).pipe(
                  // Dropped rows with none of this kind left may be all of them, not a quiet feed.
                  Effect.filterOrFail(
                    (decoded) =>
                      !decoded.droppedEntities ||
                      (label === "vehicle" ? decoded.vehiclePositions : decoded.tripUpdates)
                        .length > 0,
                    () => new Error("every row was unreadable"),
                  ),
                  Effect.flatMap((decoded) =>
                    Effect.map(
                      feed.kind === "vehicle_positions"
                        ? readRideVehicles(feed, decoded.vehiclePositions, opts, now)
                        : Effect.succeed({ shown: decoded.vehiclePositions, working: [] }),
                      ({ shown, working }) => ({
                        ...decoded,
                        vehiclePositions: shown,
                        // Shown on the map only: no ride of theirs is running.
                        mapOnly:
                          feed.kind === "vehicle_positions"
                            ? new Set(shown.filter((vehicle) => !working.includes(vehicle)))
                            : undefined,
                      }),
                    ),
                  ),
                  Effect.map((decoded) => ({
                    ...decoded,
                    cutShort: isCutShort(bytes),
                    // In a shared feed, they may be another agency's.
                    listsTripsElsewhere:
                      label === "trip" &&
                      decoded.tripUpdates.length === 0 &&
                      !opts.restrictToSeededTrips &&
                      listsAnyTrip(bytes),
                    hasUnplacedCalls: [...(predictionOptions.unplacedStopIds ?? [])].some(
                      (stopId) => !options?.stopIds?.size || options.stopIds.has(stopId),
                    ),
                  })),
                  Effect.flatMap((decoded) =>
                    Effect.try(() =>
                      opts.restrictToSeededTrips
                        ? {
                            ...decoded,
                            vehiclePositions: [
                              ...selectSeededTrips(
                                decoded.vehiclePositions,
                                tripRoutes,
                                opts.routeIdClaims,
                              ),
                              ...(opts.feedSharedWithOtherAgencies
                                ? []
                                : decoded.vehiclePositions.filter((vehicle) => !vehicle.routeId)),
                            ],
                            tripUpdates: selectSeededTrips(
                              decoded.tripUpdates,
                              tripRoutes,
                              opts.routeIdClaims,
                            ),
                          }
                        : decoded,
                    ),
                  ),
                ),
              ),
            ),
          ),
          Effect.map((decoded) => ({
            ...decoded,
            tripUpdates: timesNoData(feed)
              ? decoded.tripUpdates.filter((call) => !call.isDelayed)
              : decoded.tripUpdates,
            untimedCalls: timesNoData(feed)
              ? decoded.tripUpdates.filter((call) => call.isDelayed)
              : [],
            departureGraceMs: departureGraceMs(feed),
          })),
          Effect.tap((decoded) =>
            Effect.sync(() => {
              if (decoded.droppedEntities !== undefined) {
                logger.warn(`${agencyId} ${label} feed skipped malformed entities`, {
                  source: redactFeedUrl(feed.url),
                  droppedEntities: decoded.droppedEntities,
                });
              }
            }),
          ),
        ),
      ),
    isCutShort: (decoded: { readonly cutShort: boolean }) => decoded.cutShort,
    mapError: mapError(feed, label),
  });

  const kernelOptions = {
    fetch: opts.fetch,
    getSecret: opts.getSecret,
    devProxyOrigin: opts.devProxyOrigin,
  };
  const tripTimeouts = tripFeeds.flatMap((feed) => feed.requestTimeoutMs ?? []);
  const tripKernelOptions = {
    ...kernelOptions,
    ...(tripTimeouts.length > 0 ? { timeoutMs: Math.max(...tripTimeouts) } : {}),
  };

  return {
    fetchRealtime: (topology: StaticSnapshot, options) =>
      Effect.gen(function* () {
        if (
          tripFeeds.length === 0 &&
          (vehicleFeeds.length === 0 || !options?.vehiclesOnly) &&
          nextBusFeeds.length === 0 &&
          tmixFeeds.length === 0 &&
          boardFeeds.length === 0
        ) {
          return yield* Effect.fail(
            new RealtimeError({
              agencyId,
              message: `Missing GTFS-RT feed configs for ${agencyId}`,
            }),
          );
        }

        // Cached so trip decoding can judge calls against this same vehicle read.
        const readVehicles = yield* Effect.cached(
          fetchDecodedFeeds(
            vehicleFeeds
              .filter((feed) =>
                feedMatchesScope(feed, {
                  ...options,
                  routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
                }),
              )
              .map((feed) => decodeFeed(feed, "vehicle", options)),
            kernelOptions,
          ),
        );
        const workingVehicles = (
          feeds: readonly {
            readonly vehiclePositions: readonly LiveVehiclePosition[];
            readonly mapOnly?: ReadonlySet<LiveVehiclePosition> | undefined;
          }[],
        ) =>
          feeds.flatMap((feed) =>
            feed.vehiclePositions.filter((vehicle) => !feed.mapOnly?.has(vehicle)),
          );
        const trackedTrips = readVehicles.pipe(
          Effect.map(({ usable }) => {
            const vehicles = workingVehicles(usable);
            const maxAgeMs = trackedFixMaxAgeMs(tripFeeds);
            return {
              tripIds: trackedTripIds(vehicles, now(), maxAgeMs),
              vehicleIds: trackedVehicleIds(vehicles, now(), maxAgeMs),
            };
          }),
        );

        const vehicleSequences = readVehicles.pipe(
          Effect.map(({ usable }) =>
            vehicleStopSequences(workingVehicles(usable), now(), trackedFixMaxAgeMs(tripFeeds)),
          ),
        );

        const [
          { usable: vehicleFeedsDecoded, firstError: vehicleError },
          { usable: tripFeedsDecoded, firstError: tripError },
          { tripIds: cancelledTripIds },
        ] = yield* Effect.all(
          [
            readVehicles,
            fetchDecodedFeeds(
              tripFeeds
                .filter(
                  (feed) =>
                    !options?.vehiclesOnly &&
                    feedMatchesScope(feed, {
                      ...options,
                      routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
                    }),
                )
                .map((feed) => decodeFeed(feed, "trip", options, trackedTrips, vehicleSequences)),
              tripKernelOptions,
            ),
            // Read alongside the trip feed, so cancellations add no round trip.
            fetchCancelledTripIds(
              options?.vehiclesOnly ? [] : cancelledTripsSources(tripFeeds),
              kernelOptions,
              now,
            ),
          ],
          { concurrency: 3 },
        );

        const needsVehicles =
          options === undefined || options.stopIds === undefined || options.stopIds.size === 0;
        const needsArrivals = options === undefined || (options.stopIds?.size ?? 0) > 0;
        const boardExit =
          boardFeeds.length > 0 && needsArrivals && !options?.vehiclesOnly
            ? yield* Effect.exit(
                // Asking for every stop lets reads of different places share one request.
                Effect.flatMap(networkStopIds, (ids) =>
                  fetchBoards(
                    topology,
                    new Set(ids),
                    () =>
                      Effect.runPromise(
                        readVehicles.pipe(
                          Effect.map(({ usable }) =>
                            usable.flatMap((feed) => feed.vehiclePositions),
                          ),
                        ),
                      ),
                    options,
                  ),
                ),
              )
            : undefined;
        const boards = boardExit?._tag === "Success" ? boardExit.value : [];
        const boardIncomplete =
          boardExit?._tag === "Failure" || boards.some((board) => board.partial);
        const needsNextBusVehicles = needsVehicles && vehicleFeedsDecoded.length === 0;
        const needsNextBusArrivals = needsArrivals && tripFeedsDecoded.length === 0;

        // Tmix supplies both products from one per-stop query, so it is only
        // consulted for whatever the GTFS-RT feeds did not already satisfy.
        const needsTmixVehicles = needsVehicles && vehicleFeedsDecoded.length === 0;
        const needsTmixArrivals = needsArrivals && tripFeedsDecoded.length === 0;
        const needsTmix = tmixFeeds.length > 0 && (needsTmixVehicles || needsTmixArrivals);

        const nextBusExit =
          nextBusFeeds.length > 0 && (needsNextBusVehicles || needsNextBusArrivals)
            ? yield* Effect.exit(
                fetchNextBusRealtime({
                  agencyId,
                  feeds: nextBusFeeds,
                  fetch: opts.fetch,
                  now,
                  getSecret: opts.getSecret,
                  devProxyOrigin: opts.devProxyOrigin,
                  routeInterpretation: opts.routeInterpretation,
                  topology,
                  fetchOptions: options,
                  includeArrivals: needsNextBusArrivals,
                  includeVehicles: needsNextBusVehicles,
                }),
              )
            : undefined;

        const tmixExit = needsTmix
          ? yield* Effect.exit(
              fetchTmixRealtime({
                agencyId,
                feeds: tmixFeeds,
                fetch: opts.fetch,
                devProxyOrigin: opts.devProxyOrigin,
                getSecret: opts.getSecret,
                topology,
                fetchOptions: {
                  ...options,
                  routeIds: expandRouteFilter(options?.routeIds, opts.routeLineMap),
                },
                includeArrivals: needsTmixArrivals,
                includeVehicles: needsTmixVehicles,
                project: (call, stopId) =>
                  inferTmixCallDirection(
                    {
                      ...call,
                      line: normalizeRealtimeRouteId(call.line, topology, opts),
                    },
                    { topology, stopId },
                  ),
                projectVehicle: (call, position) =>
                  inferDirectionFromBearing(
                    normalizeRealtimeRouteId(call.line, topology, opts),
                    position.bearing,
                    opts.routeInterpretation,
                  ),
              }),
            )
          : undefined;

        const nextBusSnapshot = nextBusExit?._tag === "Success" ? nextBusExit.value : undefined;
        const nextBusFailure =
          nextBusExit?._tag === "Failure"
            ? new RealtimeError({
                agencyId,
                message: `NextBus realtime failed: ${String(nextBusExit.cause)}`,
                cause: nextBusExit.cause,
              })
            : undefined;
        const boardFailure =
          boardExit?._tag === "Failure"
            ? new RealtimeError({
                agencyId,
                message: `Passio departure boards unavailable: ${String(boardExit.cause)}`,
                cause: boardExit.cause,
              })
            : undefined;
        const tmixSnapshot = tmixExit?._tag === "Success" ? tmixExit.value : undefined;
        const tmixFailure =
          tmixExit?._tag === "Failure"
            ? new RealtimeError({
                agencyId,
                message: `Tmix AnyRide realtime failed: ${String(tmixExit.cause)}`,
                cause: tmixExit.cause,
              })
            : undefined;
        const vehiclePositions = [
          ...vehicleFeedsDecoded.flatMap((feed) => feed.vehiclePositions),
          ...(nextBusSnapshot?.vehicles ?? []),
          ...(tmixSnapshot?.vehicles ?? []),
        ];
        const mapOnly = new Set(vehicleFeedsDecoded.flatMap((feed) => [...(feed.mapOnly ?? [])]));
        const tripUpdates = [
          ...dropCancelledTrips(
            tripFeedsDecoded.flatMap((feed) =>
              withDepartureHold(
                feed.tripUpdates,
                vehiclePositions.filter((vehicle) => !mapOnly.has(vehicle)),
                feed.departureGraceMs,
              ),
            ),
            cancelledTripIds,
          ),
          ...(nextBusSnapshot?.arrivals ?? []),
          ...(tmixSnapshot?.arrivals ?? []),
          ...boards.flatMap((board) => board.arrivals),
        ];

        const untimedCalls = tripFeedsDecoded
          .flatMap((feed) => feed.untimedCalls)
          .filter((call) => {
            const stops = options?.stopIdsByRoute?.get(call.routeId);
            return !cancelledTripIds.has(call.tripId) && (!stops || stops.has(call.stopId ?? ""));
          });
        const [nextBusFeed] = nextBusFeeds;
        const timedCalls =
          needsArrivals && nextBusFeed && untimedCalls.length > 0
            ? yield* timeUntimedCalls(nextBusFeed, untimedCalls, {
                ...opts,
                now,
                timed: tripUpdates,
              })
            : undefined;

        const hasUnplacedCalls = tripFeedsDecoded.some((feed) => feed.hasUnplacedCalls);

        const vehiclesAvailable =
          vehicleFeedsDecoded.length > 0 ||
          nextBusSnapshot?.vehiclesAvailable === true ||
          tmixSnapshot?.vehiclesAvailable === true;
        const arrivalsAvailable =
          tripFeedsDecoded.length > 0 ||
          boardExit?._tag === "Success" ||
          nextBusSnapshot?.arrivalsAvailable === true ||
          tmixSnapshot?.arrivalsAvailable === true;

        // An agency that declares only trip updates has no positions to miss.
        const declaresVehicles =
          vehicleFeeds.length > 0 || nextBusFeeds.length > 0 || tmixFeeds.length > 0;
        if (needsVehicles && declaresVehicles && !vehiclesAvailable) {
          return yield* Effect.fail(
            vehicleError ??
              nextBusFailure ??
              tmixFailure ??
              new RealtimeError({
                agencyId,
                message: `No usable vehicle_positions feed for ${agencyId}`,
              }),
          );
        }
        if (needsArrivals && !arrivalsAvailable) {
          return yield* Effect.fail(
            tripError ??
              nextBusFailure ??
              tmixFailure ??
              boardFailure ??
              new RealtimeError({
                agencyId,
                message: `No usable trip_updates feed for ${agencyId}`,
              }),
          );
        }

        const boardStopIds = options?.vehiclesOnly ? undefined : options?.stopIds;
        const boardCallsExit =
          (connexionzBoards || etaspotBoards) && boardStopIds?.size
            ? yield* Effect.exit(
                Effect.tryPromise(() => {
                  const read = { ...opts, ...options, listed: tripUpdates };
                  return connexionzBoards
                    ? fetchConnexionzBoardCalls(connexionzBoards, read)
                    : fetchEtaSpotBoardCalls(etaspotBoards!, {
                        ...read,
                        requestStopIds: boardStopIds,
                      });
                }),
              )
            : undefined;
        const boardCalls = boardCallsExit?._tag === "Success" ? boardCallsExit.value : undefined;
        const boardCallsIncomplete =
          boardCallsExit?._tag === "Failure" || boardCalls?.partial === true;
        // Echo filtering needs vehicles even when the caller asked only for arrivals.
        const vehicleReadFailed =
          vehicleError !== undefined &&
          (needsVehicles || (needsArrivals && tripFeeds.some(dropsScheduleOnlyPredictions)));
        const snapshot: RealtimeSnapshot = {
          agencyId,
          updatedAt: now(),
          ...(vehicleReadFailed ||
          (needsArrivals && tripError !== undefined) ||
          (needsArrivals && hasUnplacedCalls) ||
          [...vehicleFeedsDecoded, ...tripFeedsDecoded].some((feed) => feed.cutShort) ||
          nextBusExit?._tag === "Failure" ||
          tmixExit?._tag === "Failure" ||
          boardIncomplete ||
          boardCallsIncomplete ||
          timedCalls?.partial === true ||
          tmixSnapshot?.partial === true
            ? { partial: true as const }
            : {}),
          vehicles: vehiclePositions.map((vehicle) => ({
            ...vehicle,
            routeId: normalizeRealtimeRouteId(vehicle.routeId, topology, opts),
          })),
          arrivals: [
            ...tripUpdates,
            ...(timedCalls?.arrivals ?? []),
            ...(boardCalls?.arrivals ?? []),
          ].map((arrival) => ({
            ...arrival,
            routeId: normalizeRealtimeRouteId(arrival.routeId, topology, opts),
          })),
          ...(tripFeedsDecoded.some((feed) => feed.listsTripsElsewhere)
            ? { listsTripsElsewhere: true as const }
            : {}),
        };
        if (snapshot.partial) {
          logger.warn(`${agencyId} realtime snapshot is partial`, {
            agencyId,
            vehicleFeedsFailed: vehicleReadFailed,
            tripFeedsFailed: needsArrivals && tripError !== undefined,
            hasUnplacedCalls,
            feedCutShort: [...vehicleFeedsDecoded, ...tripFeedsDecoded].some(
              (feed) => feed.cutShort,
            ),
            nextBusFailed: nextBusExit?._tag === "Failure" || timedCalls?.partial === true,
            tmixFailed: tmixExit?._tag === "Failure",
            tmixPartial: tmixSnapshot?.partial === true,
            boardIncomplete: boardIncomplete || boardCallsIncomplete,
          });
        }
        return snapshot;
      }),
  };
}
