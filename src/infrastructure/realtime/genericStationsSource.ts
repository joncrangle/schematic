import { fetchSamsaraBoards } from "./samsara/samsaraBoards";
import { fetchCitywayArrivals } from "./cityway/citywaySource";
import { fetchBusWhere } from "./buswhere/buswhereSource";
import { fetchPeakTransit } from "./peakTransit/peakTransitSource";
import { fetchSwivArrivals } from "./cadavlSwiv/swivSource";
import { fetchPassioArrivals, fetchPassioBoardArrivals } from "./passio/passioSource";
import { fetchHubupArrivals } from "./hubup/hubupSource";
import { createZenbusStationsSource } from "./zenbus/zenbusSource";
import { fetchArrivalPages } from "./arrivalPages";
import { fetchRouteStopEtas } from "./routeStopEtas";
import { fetchCoachTrackerArrivals } from "./coachTracker/coachTrackerSource";
import { fetchRtPredictions } from "./rtPredictions/rtPredictionsSource";
import { fetchWebWatchArrivals } from "./webwatch";
import { fetchInfoWebArrivals } from "./infoweb/infowebSource";
import { fetchTripSparkArrivals, TRIPSPARK_QUICK_AFTER_MS } from "./tripspark/tripsparkSource";
import { fetchBusTimeArrivals } from "./bustime/bustimeSource";
import { fetchConnexionzArrivals, fetchConnexionzBoardCalls } from "./connexionz/connexionzSource";
import { fetchTranslocArrivals } from "./transloc/translocSource";
import { fetchDowntownerArrivals } from "./downtowner/downtownerSource";
import { fetchEtaSpotArrivals, fetchEtaSpotBoardCalls } from "./etaspot/etaspotSource";
import { fetchOpenTripPlannerArrivals } from "./opentripplanner/opentripplannerSource";
import { fetchSwiftlyArrivals } from "./swiftly/swiftlySource";
import { fetchNextBusStationArrivals } from "./nextBusRealtimeSource";
import { feedMatchesScope } from "./feedScope";
import {
  DELAYED_CALL_MAX_AGE_MS,
  EmptyTripFeedError,
  prepareScheduledPredictions,
} from "./scheduledPredictions";
import { joinsStops, withPublishedRouteIds } from "./tripSequenceStopJoin";
import { selectSeededTrips } from "./seededTripScope";
import {
  decodeMappedStationDepartures,
  fetchAddedDepartures,
  EmptyBoardError,
  fetchMappedStationDepartures,
  fetchMappedStopDepartures,
} from "./mappedStationDepartures";
import { resolveFeedTrips, timetableTripIds } from "./scheduledTripJoin";
import { knownRouteTest, mostlyUnrouted, partnerRouteTest, unknownRoutes } from "./unknownRoutes";
import { gtfsRealtimeBytes } from "./gtfsRealtimePascalJson";
import {
  staticTripFact,
  staticTripIdOf,
  terminatingPredictions,
  type RouteTerminal,
  type TripTerminal,
  type TripTerminalLookup,
  type TripDirectionLookup,
  type TripRouteLookup,
} from "~/domain/surface/boarding";
import * as Effect from "effect/Effect";

import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import {
  bareDirection,
  destinationName,
  directionIdForLabel,
  directionLabelFor,
  directionSemanticForCanonicalLabel,
  generatedDirectionLabelText,
  isNorthSouthDirectionIdsInverted,
  parseHeadsign,
  scheduledHeadsignDestination,
  isTripLabel,
  isUninformativeLoopSign,
  scheduledHeadsignDirection,
  type GeneratedBearingLabel,
  isVendorDirectionCode,
} from "~/domain/surface/direction";
import { lineNameFor, type LineMetadata } from "~/domain/lineColors";
import { calculateWalkingMinutes } from "~/domain/proximity";
import { StationsError, type StationsSource } from "~/domain/surface/stationsSource";
import {
  hasDepartures,
  isListedArrivalGroup,
  type ArrivalPrediction,
  type NearbyStationArrival,
  type NearbyStationArrivalGroup,
  type SurfaceRouteType,
} from "~/domain/surface/types";
import type { SchematicStationIndexEntry, RealtimeFeedConfig } from "~/agencies/types";
import type { RouteInterpretationConfig } from "~/agencies";
import { fetchDecodedFeeds, TransportFailure } from "./fetchDecodedFeeds";
import { isCutShort } from "./feedMessageWalk";
import { createSwrFeedCache } from "./swrFeedCache";
import { resolveNetworkDocumentFeed } from "~/domain/realtimeFeedRouting";
import { createTsimobileStationsSource } from "./tsimobile/tsimobileSource";
import { createTrainMapStationsSource } from "./trainMap/trainMapSource";
import { createStationTimetablesStationsSource } from "./stationTimetables/stationTimetablesSource";
import { createFerrySailingStationsSource } from "./ferrySailings/ferrySailingSource";
import { createVesselSailingsStationsSource } from "./ferrySailings/vesselSailingsSource";
import { decodeStationTripUpdates, readStationCallStatus } from "./stationTripDecoder";
import {
  awaitsDeparture,
  departureGraceMs,
  withDepartureHold,
} from "~/domain/surface/departureHold";
import {
  cancelledTripsSources,
  dropCancelledTrips,
  fetchCancelledTripIds,
  type CancelledTrips,
} from "./cancelledTrips";
import {
  dropsScheduleOnlyPredictions,
  fetchTrackedTripIds,
  trackedVehicleIds,
  keepsSkippedOrigin,
  trackedFixMaxAgeMs,
  trackedTripIds,
  vehicleStopSequences,
} from "./trackedTrips";
import { feedTripIds } from "./gtfsTripDescriptor";
import { nextBlockDepartures } from "./nextBlockDepartures";
import {
  dashedTimes,
  isDrawnLive,
  listedDepartureTimes,
  TIMETABLE_HORIZON_MS,
} from "~/domain/surface/timetabledTimes";
import { unlistedCalls } from "./timetableStandIns";
import { createHostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";
import { cancelledTrainNumbers, untrackedTripCalls } from "./untrackedTrips";
import { SAME_VISIT_MS, timetabledCopies } from "./timetabledCopies";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import type { SharedStationReads, StationRead } from "~/domain/surface/sharedStationReads";
import { readSharedLineNumbers, type RouteNameSource } from "./routeNames";
import { fetchTmixStationArrivals, inferTmixCallDirection } from "./tmix/tmixRealtimeSource";
import { logger } from "~/infrastructure/logging/logger";

export interface GenericStationsSourceOptions extends RouteNameSource {
  readonly getScheduledStopTimes?: import("~/domain/surface/scheduledStopTimes").ScheduledStopLookup;
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly restrictToSeededTrips?: boolean;
  readonly routeIdClaims?: import("~/domain/surface/seededRouteIds").RouteIdClaims;
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly getTripsByBlockStart?: import("~/domain/surface/boarding").BlockTripLookup;
  readonly getBlockRuns?: import("~/domain/surface/boarding").BlockRunLookup;
  readonly getTripTerminals?: TripTerminalLookup;
  readonly getDirectionsForTrips?: TripDirectionLookup;
  readonly warmTripFacts?: import("~/domain/surface/boarding").TripFactsWarmer;
  /** Every seeded stop, so a board read can see the neighbours of a card's stops. */
  readonly getNetworkStopIds?: import("~/domain/surface/boarding").NetworkStopLookup;
  /** Names the end of an added trip when no station covers that stop. */
  readonly getStopNames?: import("~/domain/surface/boarding").StopNameLookup;
  readonly getRouteTerminals?: import("~/domain/surface/boarding").RouteTerminalLookup;
  /** Set when one agency builds a source per mode, so they read the trip feed once. */
  readonly sharedArrivals?: SharedStationArrivals;
  /** Reaches every data centre, for feeds declaring `sharedLastGood`. */
  readonly sharedReads?: SharedStationReads;
  readonly agencyId: string;
  readonly stations: readonly SchematicStationIndexEntry[];
  readonly feeds: readonly RealtimeFeedConfig[];
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly directionLiterals?: Readonly<Record<string, string>>;
  readonly routeType?: SurfaceRouteType;
  readonly splitByLine?: boolean;
  readonly livePredictions?: boolean;
  readonly turnaroundLineIds?: readonly string[];
  readonly lineMetadata?: readonly LineMetadata[];
  /** Lines whose routes go by different names, by route ID: each name gets its own card. */
  readonly namedRoutes?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /**
   * Ordered schematic station ids per line, for terminus detection. A trip
   * that ends at a line terminus is an arrival, not a departure: there is no
   * revenue track beyond it. Absent (or for stations mid-sequence), grouping
   * behaves exactly as before.
   */
  readonly lineSequences?: Readonly<Record<string, readonly string[]>>;
  /** Lines drawn as a ring, which never double back along their own path. */
  readonly ringLineIds?: ReadonlySet<string>;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  readonly routeInterpretation?: RouteInterpretationConfig;
  readonly routeLineMap?: Readonly<Record<string, string>>;
  readonly staticRouteIdField?: "id" | "short_name";
  /**
   * Optional per-mode departure gate. Multi-mode agencies (one stations
   * source per stationService entry) keep only the departures whose feed
   * route classifies to that entry's mode, so panels never mix rail labels
   * onto bus departures. Absent for single-service agencies: no filtering.
   */
  readonly predictionFilter?: (routeId: string) => boolean;
  /** Whether the stored timetable is over, so a board its live source leaves empty is unknown. */
  readonly timetableHasEnded?: () => boolean;
  /** Finds timetable calls on a stated closed day, which no card lists. */
  readonly isClosedDayCall?: (prediction: ArrivalPrediction) => boolean;
}

/**
 * Keep a decoded station snapshot across the 15-second client poll cadence.
 * An interval of 12s ensures client polls always revalidate with fresh data.
 */
/** The seeded stop list changes with a reseed, so each isolate keeps its answer for a while. */
const NETWORK_STOPS_TTL_MS = 10 * 60 * 1000;
const networkStopMemo = new WeakMap<
  NonNullable<GenericStationsSourceOptions["getNetworkStopIds"]>,
  { readonly at: number; readonly stops: Promise<readonly string[]> }
>();
async function networkStopIds(
  lookup: GenericStationsSourceOptions["getNetworkStopIds"],
  now: () => number,
): Promise<readonly string[]> {
  if (!lookup) return [];
  const known = networkStopMemo.get(lookup);
  if (known && now() - known.at < NETWORK_STOPS_TTL_MS) return known.stops;
  const stops = Effect.runPromise(lookup());
  networkStopMemo.set(lookup, { at: now(), stops });
  // A failed lookup is retried on the next read instead of being kept.
  stops.catch(() => networkStopMemo.delete(lookup));
  return stops;
}
/** Every feed stop whose departures the station's card lists, platforms first. */
function cardStopIds(station: SchematicStationIndexEntry): readonly string[] {
  return station.departureStopIds
    ? [...station.platformIds, ...station.departureStopIds]
    : station.platformIds;
}

export const STATION_FEED_CACHE_TTL_MS = 12_000;
export const STATION_FEED_FAILURE_TTL_MS = STATION_FEED_CACHE_TTL_MS;
export const STATION_FEED_FETCH_ATTEMPTS = 3;
/** San Diego refuses reads within 150 ms of another, so quicker retries could all be refused. */
export const STATION_FEED_RETRY_DELAY_MS = 400;
export const STATION_DEPARTURES_CONCURRENCY = 4;
/** How long a complete read stays available to an isolate whose own read is refused. */
const STATION_LAST_GOOD_TTL_MS = 5 * 60_000;
/** How long a stop's live times outlast its failed reads where the timetable can replace them. */
const OUTAGE_LAST_GOOD_MS = 3 * 60_000;
/** How old a complete read may be to stand in, unmarked, for a feed that is empty for a moment. */
const MOMENTARY_EMPTY_MAX_AGE_MS = 45_000;
const MOMENTARY_EMPTY_RETRY_MS = 1_000;
const READ_AT_HEADER = "x-schematic-read-at";

type StationArrivals = ReadonlyMap<string, readonly ArrivalPrediction[]>;
type StationTripFeed = Extract<
  RealtimeFeedConfig,
  { kind: "station_trip_updates" | "trip_updates" }
>;
type StationArrivalsResult = {
  readonly byStop: StationArrivals;
  readonly stale: boolean;
  /** Which boards the timetable fills, because no trip feed was read. */
  readonly timetableFills?: "all" | "blank";
  /** Stops whose list may lack a call the feed didn't place. */
  readonly unplacedStopIds?: ReadonlySet<string>;
  /** Whether a partial read allows an earlier read's call to stay. */
  readonly retains?: (prediction: ArrivalPrediction) => boolean;
  /** A partial read that is a whole board itself, so an earlier one isn't added to it. */
  readonly replaces?: boolean;
  /** Stops a partial read answered in full, so nothing from an earlier read is added there. */
  readonly readStopIds?: ReadonlySet<string>;
  /** The only feeds a partial read lacks, so stations none of them covers stay current. */
  readonly unreadFeeds?: readonly StationTripFeed[];
  readonly namedTripIds?: KeptArrivals["namedTripIds"];
  readonly listedThrough?: KeptArrivals["listedThrough"];
  readonly withdrawn?: KeptArrivals["withdrawn"];
  /** The alerts that cancel trips were not read, so no timetable row can be trusted to run. */
  readonly cancellationsUnread?: boolean;
};
type StationArrivalsState = {
  readonly byStop: StationArrivals;
  readonly namedTripIds?: KeptArrivals["namedTripIds"];
  readonly listedThrough?: KeptArrivals["listedThrough"];
  readonly withdrawn?: KeptArrivals["withdrawn"];
  readonly cancellationsUnread?: boolean;
  readonly unplacedStopIds?: ReadonlySet<string>;
  readonly generatedAt: number;
  readonly stale?: boolean;
  readonly unreadFeeds?: StationArrivalsResult["unreadFeeds"];
  /** When the oldest calls held were read. */
  readonly oldestReadAt?: number;
};
/** One trip-feed read for every mode of an agency, since only the grouping after it differs. */
export interface SharedStationArrivals {
  cache?: ReturnType<typeof createSwrFeedCache<StationArrivalsState>>;
}

function feedsCover(
  feeds: readonly Parameters<typeof feedMatchesScope>[0][],
  stopIds: Iterable<string>,
): boolean {
  const scope = { stopIds: new Set(stopIds) };
  return feeds.some((feed) => feedMatchesScope(feed, scope));
}

/** An old position can't show a vehicle still waiting, so no kept call outlives its time. */
function withoutDepartureHolds(arrivals: StationArrivals): StationArrivals {
  return new Map(
    [...arrivals].map(([stopId, calls]) => [
      stopId,
      calls.map((call) => ({ ...call, departureHold: undefined })),
    ]),
  );
}

function filterStationArrivals(
  arrivals: StationArrivals,
  keep: (prediction: ArrivalPrediction) => boolean,
): StationArrivals {
  return new Map([...arrivals].map(([stopId, predictions]) => [stopId, predictions.filter(keep)]));
}

/**
 * The row for the same bus, or -1. Several buses can run one trip id at once, as on a frequency
 * timetable, but a row naming no vehicle may be any of them.
 */
function sameBusIndex(
  rows: readonly ArrivalPrediction[],
  { vehicleId, predictedTime }: ArrivalPrediction,
): number {
  const gap = (row: ArrivalPrediction) => Math.abs(row.predictedTime - predictedTime);
  let nearest = -1;
  for (const [index, row] of rows.entries()) {
    if (row.vehicleId === vehicleId) return index;
    if (vehicleId && row.vehicleId) continue;
    if (nearest < 0 || gap(row) < gap(rows[nearest]!)) nearest = index;
  }
  return nearest;
}

/** Retain last-good trips absent from an incomplete read; current estimates win by identity. */
function mergeStationArrivals(
  previous: StationArrivals,
  current: StationArrivals,
): StationArrivals {
  const byStop = new Map<string, Map<string, ArrivalPrediction[]>>();
  const add = (source: StationArrivals) => {
    for (const [stopId, predictions] of source) {
      const byIdentity = byStop.get(stopId) ?? new Map<string, ArrivalPrediction[]>();
      for (const prediction of predictions) {
        // The sequence keeps a loop trip's visits to one stop apart.
        const identity = `${prediction.tripId}\u0000${prediction.routeId}\u0000${prediction.directionId}\u0000${prediction.stopSequence}`;
        const rows = byIdentity.get(identity) ?? [];
        const index = sameBusIndex(rows, prediction);
        // A read without vehicles can't tell a tracked trip, so its kept live time stands.
        if (index >= 0 && prediction.isTimetabled && !rows[index]!.isTimetabled) continue;
        if (index < 0) rows.push(prediction);
        else {
          const vehicleId = prediction.vehicleId ?? rows[index]!.vehicleId;
          rows[index] = vehicleId ? { ...prediction, vehicleId } : prediction;
        }
        byIdentity.set(identity, rows);
      }
      byStop.set(stopId, byIdentity);
    }
  };
  add(previous);
  add(current);
  return new Map(
    [...byStop].map(([stopId, predictions]) => [stopId, [...predictions.values()].flat()]),
  );
}

function settleWithConcurrency<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
): Promise<PromiseSettledResult<T>[]> {
  return Effect.runPromise(
    Effect.all(
      tasks.map((task) =>
        Effect.tryPromise({ try: task, catch: (reason) => reason }).pipe(
          Effect.match({
            onSuccess: (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
            onFailure: (reason): PromiseSettledResult<T> => ({ status: "rejected", reason }),
          }),
        ),
      ),
      { concurrency },
    ),
  );
}

/** Furthest relevant stop per trip, so trips ending at a terminus drop out. */
function furthestStopSequences(
  arrivalsByStop: StationArrivals,
  matchesRoute: (routeId: string | undefined) => boolean,
): ReadonlyMap<string, number> {
  const furthest = new Map<string, number>();
  for (const predictions of arrivalsByStop.values()) {
    for (const prediction of predictions) {
      // Zero is the decoder's sentinel for feeds that do not carry stop
      // sequence evidence (for example, per-station JSON departures). Do not
      // let those predictions acquire a synthetic "trip ends here" result.
      if (prediction.stopSequence <= 0 || !matchesRoute(prediction.routeId)) continue;
      const previous = furthest.get(prediction.tripId) ?? -1;
      if (prediction.stopSequence > previous) {
        furthest.set(prediction.tripId, prediction.stopSequence);
      }
    }
  }
  return furthest;
}

function railTerminalForDirection(
  routeId: string | undefined,
  directionId: 0 | 1,
  lineSequences: Readonly<Record<string, readonly string[]>> | undefined,
  stations: readonly SchematicStationIndexEntry[],
): string | undefined {
  if (!routeId || !lineSequences) return undefined;
  const sequence =
    lineSequences[routeId] ??
    Object.entries(lineSequences).find(([id]) => routeIdsMatch(routeId, id))?.[1];
  const terminalId = directionId === 0 ? sequence?.[0] : sequence?.at(-1);
  if (!terminalId) return undefined;
  const terminalKey = terminalId.trim().toLowerCase();
  return stations.find(
    (station) => (station.schematicId ?? station.id).trim().toLowerCase() === terminalKey,
  )?.name;
}

interface TerminusConfig {
  readonly departingDirectionId: 0 | 1;
  readonly departingLabel: string;
  readonly departingGeneratedLabel?: GeneratedBearingLabel;
  readonly terminatingDirectionId: 0 | 1;
}

/** The line a station is first or last on, or undefined when it is neither. */
function lineEndingAt(
  station: SchematicStationIndexEntry,
  lineId: string,
  lineSequences: Readonly<Record<string, readonly string[]>> | undefined,
):
  | { readonly sequence: readonly string[]; readonly isFirst: boolean; readonly isLast: boolean }
  | undefined {
  if (!lineSequences) return undefined;
  const schematicKey = (station.schematicId ?? station.id).trim().toLowerCase();
  const sequence =
    lineSequences[lineId] ??
    Object.entries(lineSequences).find(([k]) => routeIdsMatch(lineId, k))?.[1];
  if (!sequence || sequence.length < 2) return undefined;
  const isFirst = sequence[0].trim().toLowerCase() === schematicKey;
  const isLast = sequence[sequence.length - 1].trim().toLowerCase() === schematicKey;
  return isFirst || isLast ? { sequence, isFirst, isLast } : undefined;
}

/**
 * Resolves the valid departing direction and non-departing terminating direction
 * for a station when it is at the start or end of an ordered schematic line sequence.
 * At a terminus, departures head into the line toward the adjacent station;
 * terminating arrivals from the line cannot depart in that direction.
 */
function resolveTerminusConfig(
  station: SchematicStationIndexEntry,
  lineId: string,
  lineSequences: Readonly<Record<string, readonly string[]>> | undefined,
  allStations: readonly SchematicStationIndexEntry[],
  directionLiterals: Readonly<Record<string, string>> | undefined,
  routeType: SurfaceRouteType | undefined,
  routeInterpretation?: RouteInterpretationConfig,
): TerminusConfig | undefined {
  const end = lineEndingAt(station, lineId, lineSequences);
  if (!end || !lineSequences) return undefined;
  const { sequence, isFirst, isLast } = end;

  if (routeType === "rail") {
    // In rail networks (e.g. GO Transit), line sequences run from outer terminals (index 0)
    // to the central terminal (index length-1, Union).
    // Outbound (direction 0) heads away from Union to outer terminals.
    // Inbound (direction 1) heads toward Union.
    const departingDirectionId: 0 | 1 = isLast ? 0 : 1;
    const terminatingDirectionId: 0 | 1 = isLast ? 1 : 0;
    const terminalName = railTerminalForDirection(
      lineId,
      departingDirectionId,
      lineSequences,
      allStations,
    );
    const generatedLabel: GeneratedBearingLabel =
      departingDirectionId === 0 ? "outbound" : "inbound";
    const configuredLabel =
      departingDirectionId === 0 ? directionLiterals?.outbound : directionLiterals?.inbound;
    const departingLabel = terminalName
      ? `→ ${terminalName}`
      : (configuredLabel ?? generatedDirectionLabelText(generatedLabel));
    return {
      departingDirectionId,
      departingLabel,
      ...(!terminalName && configuredLabel === undefined
        ? { departingGeneratedLabel: generatedLabel }
        : {}),
      terminatingDirectionId,
    };
  }

  const adjacentKey = (isFirst ? sequence[1] : sequence[sequence.length - 2]).trim().toLowerCase();
  const adjacent = allStations.find(
    (s) => (s.schematicId ?? s.id).trim().toLowerCase() === adjacentKey,
  );
  if (!adjacent) return undefined;

  const inferenceMode =
    (lineId ? routeInterpretation?.directionInference?.routeOverrides?.[lineId] : undefined) ??
    routeInterpretation?.directionInference?.default;
  const invertNorthSouth = isNorthSouthDirectionIdsInverted(lineId, routeInterpretation);

  const dLat = adjacent.lat - station.lat;
  const dLon = adjacent.lon - station.lon;
  const isNorthSouth =
    inferenceMode === "north-south"
      ? true
      : inferenceMode === "east-west"
        ? false
        : Math.abs(dLat) >= Math.abs(dLon * Math.cos((station.lat * Math.PI) / 180));

  let departingDirectionId: 0 | 1;
  let rawDepartingDirection: string;

  if (isNorthSouth) {
    if (dLat < 0) {
      departingDirectionId = invertNorthSouth ? 0 : 1;
      rawDepartingDirection = "southbound";
    } else {
      departingDirectionId = invertNorthSouth ? 1 : 0;
      rawDepartingDirection = "northbound";
    }
  } else {
    if (dLon < 0) {
      departingDirectionId = 1;
      rawDepartingDirection = "westbound";
    } else {
      departingDirectionId = 0;
      rawDepartingDirection = "eastbound";
    }
  }

  const terminatingDirectionId: 0 | 1 = departingDirectionId === 0 ? 1 : 0;
  const { label: departingLabel, generatedLabel: departingGeneratedLabel } =
    resolveStationDirection(
      rawDepartingDirection,
      departingDirectionId,
      directionLiterals,
      routeType,
      inferenceMode,
      invertNorthSouth,
    );

  return {
    departingDirectionId,
    departingLabel,
    ...(departingGeneratedLabel ? { departingGeneratedLabel } : {}),
    terminatingDirectionId,
  };
}

type EdgeCache = Pick<Cache, "match" | "put">;

function getEdgeCache(): EdgeCache | undefined {
  const cacheStorage = (
    globalThis as typeof globalThis & {
      caches?: CacheStorage & { readonly default?: EdgeCache };
    }
  ).caches;
  return cacheStorage?.default;
}

/** A cached read holds only its own stops; hashed because a full network outgrows a URL. */
async function stopSetKey(stopIds: ReadonlySet<string>): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([...stopIds].sort())),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function edgeCacheKey(
  agencyId: string,
  feeds: readonly RealtimeFeedConfig[],
  stopIds: ReadonlySet<string>,
): Promise<Request> {
  const url = new URL("https://schematic-edge-cache.invalid/station-trip-updates");
  url.searchParams.set("agency", agencyId);
  url.searchParams.set("feeds", JSON.stringify(feeds));
  url.searchParams.set("stops", await stopSetKey(stopIds));
  return new Request(url);
}

async function readEdgeCachedArrivals(
  agencyId: string,
  feeds: readonly RealtimeFeedConfig[],
  stopIds: ReadonlySet<string>,
  maxAgeMs: number,
): Promise<KeptArrivals | undefined> {
  const cache = getEdgeCache();
  if (!cache) return undefined;
  const response = await cache.match(await edgeCacheKey(agencyId, feeds, stopIds));
  if (!response) return undefined;
  const readAt = Number(response.headers.get(READ_AT_HEADER));
  if (!(Date.now() - readAt < maxAgeMs)) return undefined;
  return parseStationArrivals(await response.text());
}

/** A complete read as the caches hold it. */
interface KeptArrivals {
  readonly byStop: StationArrivals;
  /** Every trip the feed names, cancelled ones included, where a board or the timetable adds to it. */
  readonly namedTripIds?: ReadonlySet<string>;
  /** The last stop sequence listed for a trip, past which the timetable lists its calls. */
  readonly listedThrough?: ReadonlyMap<string, number>;
  /**
   * The trips and calls the feed says will not run, as `decodeStationTripUpdates` keys them, and
   * the trains an alert's wording cancels, as `trainKey` does.
   */
  readonly withdrawn?: ReadonlySet<string>;
}

type StationCalls = readonly (readonly [string, readonly ArrivalPrediction[]])[];

function serializeStationArrivals(kept: KeptArrivals): string {
  const { byStop, namedTripIds, listedThrough, withdrawn } = kept;
  const calls: StationCalls = [...byStop];
  return JSON.stringify(
    namedTripIds
      ? {
          calls,
          namedTripIds: [...namedTripIds],
          listedThrough: [...(listedThrough ?? [])],
          withdrawn: [...(withdrawn ?? [])],
        }
      : calls,
  );
}

function parseStationArrivals(text: string): KeptArrivals | undefined {
  const read = JSON.parse(text) as
    | StationCalls
    | {
        readonly calls: StationCalls;
        readonly namedTripIds: readonly string[];
        readonly listedThrough?: readonly (readonly [string, number])[];
        readonly withdrawn?: readonly string[];
      };
  if ("calls" in read)
    return {
      byStop: new Map(read.calls),
      namedTripIds: new Set(read.namedTripIds),
      listedThrough: new Map(read.listedThrough),
      withdrawn: new Set(read.withdrawn),
    };
  return Array.isArray(read) ? { byStop: new Map(read) } : undefined;
}

async function writeEdgeCachedArrivals(
  agencyId: string,
  feeds: readonly RealtimeFeedConfig[],
  stopIds: ReadonlySet<string>,
  { calls, readAt }: StationRead,
): Promise<void> {
  const cache = getEdgeCache();
  if (!cache) return;
  await cache.put(
    await edgeCacheKey(agencyId, feeds, stopIds),
    new Response(calls, {
      headers: {
        "Cache-Control": `public, max-age=${STATION_LAST_GOOD_TTL_MS / 1_000}`,
        "Content-Type": "application/json",
        [READ_AT_HEADER]: String(readAt),
      },
    }),
  );
}

function resolveStationDirection(
  rawDirection: string | undefined,
  predictionDirectionId: number | undefined,
  directionLiterals: Readonly<Record<string, string>> | undefined,
  routeType: SurfaceRouteType | undefined,
  inferenceMode?: "east-west" | "north-south",
  invertNorthSouth = false,
): {
  directionId: 0 | 1;
  label: string;
  generatedLabel?: GeneratedBearingLabel;
  /** False when nothing stated a direction, so the index alone decided the bucket. */
  stated: boolean;
} {
  let directionId: 0 | 1;
  let label: string | undefined;
  let generatedLabel: GeneratedBearingLabel | undefined;

  if (rawDirection === "outbound") {
    directionId = 0;
    if (directionLiterals?.outbound !== undefined) label = directionLiterals.outbound;
    else {
      label = generatedDirectionLabelText("outbound");
      generatedLabel = "outbound";
    }
  } else if (rawDirection === "inbound") {
    directionId = 1;
    if (directionLiterals?.inbound !== undefined) label = directionLiterals.inbound;
    else {
      label = generatedDirectionLabelText("inbound");
      generatedLabel = "inbound";
    }
  } else {
    const canonical = rawDirection ? directionLabelFor(rawDirection) : "";
    // A stated compass word decides the index, from the one place that fact
    // lives. When the word states no direction, the feed's own prediction index
    // is all there is to go on.
    directionId =
      directionIdForLabel(canonical, inferenceMode === "north-south" && invertNorthSouth) ??
      (predictionDirectionId === 0 ? 0 : 1);

    if (canonical) {
      const word = canonical.slice(0, -"bound".length).toLowerCase();
      const boundWord = `${word}bound`;
      const configuredLabel =
        rawDirection === boundWord
          ? (directionLiterals?.[boundWord] ?? directionLiterals?.[word])
          : directionLiterals?.[word];
      if (configuredLabel !== undefined) label = configuredLabel;
      else {
        label = canonical;
        generatedLabel = directionSemanticForCanonicalLabel(canonical);
      }
    }
  }

  if (!label) {
    let fallbackLabel: GeneratedBearingLabel;
    let configuredLabel: string | undefined;
    if (routeType === "rail") {
      fallbackLabel = directionId === 0 ? "outbound" : "inbound";
      configuredLabel =
        directionId === 0 ? directionLiterals?.outbound : directionLiterals?.inbound;
    } else if (inferenceMode === "east-west") {
      fallbackLabel = directionId === 0 ? "eastbound" : "westbound";
      configuredLabel = directionId === 0 ? directionLiterals?.east : directionLiterals?.west;
    } else if (inferenceMode === "north-south") {
      const northboundDirectionId: 0 | 1 = invertNorthSouth ? 1 : 0;
      const isNorthbound = directionId === northboundDirectionId;
      fallbackLabel = isNorthbound ? "northbound" : "southbound";
      configuredLabel = isNorthbound ? directionLiterals?.north : directionLiterals?.south;
    } else {
      // A direction index carries no bearing; only the trip's own headsign can name it.
      return { directionId, label: "", stated: false };
    }
    label = configuredLabel ?? generatedDirectionLabelText(fallbackLabel);
    generatedLabel = configuredLabel === undefined ? fallbackLabel : undefined;
  }

  return { directionId, label, ...(generatedLabel ? { generatedLabel } : {}), stated: true };
}

/** Whether an entity's own word, not its number, gives the direction. */
const statesDirection = (word: string | undefined): boolean =>
  word === "inbound" || word === "outbound" || (!!word && directionLabelFor(word) !== "");

const STATION_DEPARTURES_STOP_PLACEHOLDER = "{stopId}";
const STATION_DEPARTURES_TIMEOUT_MS = 8_000;

/** The time zone of a feed whose boards also list the block's next timetabled departures. */
function nextDeparturesZone(feed: RealtimeFeedConfig): string | undefined {
  if (feed.kind !== "trip_updates") return undefined;
  if (feed.nextBlockDepartures) return feed.nextBlockDepartures.timeZone;
  return feed.loneCallJoin?.listsNextDepartures ? feed.loneCallJoin.timeZone : undefined;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const result = String(value).trim();
  return result.length > 0 ? result : undefined;
}

function parseStationDepartureMinutes(value: unknown): readonly number[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  return values
    .map((entry) => {
      if (typeof entry === "string" && entry.trim().length === 0) return Number.NaN;
      return typeof entry === "string" || typeof entry === "number" ? Number(entry) : Number.NaN;
    })
    .filter((minutes) => Number.isFinite(minutes) && minutes >= 0);
}

/** Decodes a per-stop JSON departures response into the shared arrival shape. */
function decodeStationDeparturesJson(
  body: unknown,
  stopId: string,
  now: () => number,
  directionLiterals: Readonly<Record<string, string>> | undefined,
  routeType: SurfaceRouteType | undefined,
  lineIds: readonly string[] | undefined,
): readonly ArrivalPrediction[] {
  if (!Array.isArray(body)) throw new Error("Station departures response was not an array");
  const baseNow = now();
  const arrivals: ArrivalPrediction[] = [];

  for (const [entryIndex, value] of body.entries()) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    const routeId = trimmedString(entry.line);
    if (!routeId || (lineIds?.length && !lineIds.some((id) => routeIdsMatch(routeId, id)))) {
      continue;
    }

    const directionText = trimmedString(entry.directionText);
    const rawDirection = directionText
      ?.match(/\b(?:north|south|east|west)bound\b/i)?.[0]
      .toLowerCase();
    const directionValue = Number(entry.direction);
    const predictionDirectionId =
      directionValue === 0 || directionValue === 1 ? (directionValue as 0 | 1) : undefined;
    const { directionId } = resolveStationDirection(
      rawDirection,
      predictionDirectionId,
      directionLiterals,
      routeType,
    );
    const headsign = directionText?.match(/\b(?:to|towards)\s+(.+)$/i)?.[1]?.trim();

    for (const [predictionIndex, minutes] of parseStationDepartureMinutes(
      entry.nextTrains,
    ).entries()) {
      // A second past each minute keeps a due train in the future and a full minute from the next.
      const predictedTime = baseNow + minutes * 60_000 + 1_000;
      arrivals.push({
        tripId: `station-${stopId}-${routeId}-${directionId}-${entryIndex}-${predictionIndex}`,
        routeId,
        directionId,
        stopSequence: 0,
        stopId,
        predictedTime,
        delaySeconds: 0,
        scheduleRelationship: "SCHEDULED",
        isRealtime: true,
        rawEntityId: `station-${stopId}|${rawDirection ?? directionId}`,
        ...(rawDirection ? { directionAuthoritative: true } : {}),
        ...(headsign ? { headsign } : {}),
      });
    }
  }

  return arrivals;
}

/** The source of an agency whose whole network is read as one document. */
function createNetworkStationsSource(
  opts: GenericStationsSourceOptions,
): StationsSource | undefined {
  const networkFeed = resolveNetworkDocumentFeed(opts.feeds);
  if (
    networkFeed?.kind === "ferry_sailing_boards" ||
    networkFeed?.kind === "ferry_vessel_sailings"
  ) {
    if (opts.routeType !== undefined && opts.routeType !== "ferry") {
      throw new Error("ferry sailing boards require ferry station service");
    }
    return networkFeed.kind === "ferry_sailing_boards"
      ? createFerrySailingStationsSource({ ...opts, feed: networkFeed })
      : createVesselSailingsStationsSource({ ...opts, feed: networkFeed });
  }
  if (networkFeed?.kind === "zenbus")
    return createZenbusStationsSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "tsimobile") {
    if (opts.routeType !== undefined && opts.routeType !== "rail") {
      throw new Error("tsimobile requires rail station service");
    }
    return createTsimobileStationsSource({ ...opts, feed: networkFeed });
  }
  if (networkFeed?.kind === "station_timetables")
    return createStationTimetablesStationsSource({ ...opts, feed: networkFeed });
  if (networkFeed?.kind === "train_map") {
    if (opts.routeType !== undefined && opts.routeType !== "rail") {
      throw new Error("train_map requires rail station service");
    }
    return createTrainMapStationsSource({ ...opts, feed: networkFeed });
  }
  return undefined;
}

function markUnknownBoards(
  source: StationsSource,
  timetableHasEnded: () => boolean,
): StationsSource {
  const mark = Effect.map((cards: readonly NearbyStationArrival[]) => {
    const isBlank = (card: NearbyStationArrival) => !card.arrivals.some(isListedArrivalGroup);
    return cards.some(isBlank) && timetableHasEnded()
      ? cards.map((card) => (isBlank(card) ? { ...card, arrivalsStale: true } : card))
      : cards;
  });
  return {
    fetchNearby: (query) => mark(source.fetchNearby(query)),
    fetchSaved: (query) => mark(source.fetchSaved(query)),
    fetchByIds: (query) => mark(source.fetchByIds(query)),
  };
}

/** Builds the Core station panel from a schematic-declared geographic index. */
export function createGenericStationsSource(options: GenericStationsSourceOptions): StationsSource {
  const opts = withPublishedRouteIds(options);
  const networkSource = createNetworkStationsSource(opts);
  if (networkSource)
    return opts.timetableHasEnded
      ? markUnknownBoards(networkSource, opts.timetableHasEnded)
      : networkSource;
  const samsara = opts.feeds.find((feed) => feed.kind === "samsara_boards");
  const cityway = opts.feeds.find((feed) => feed.kind === "cityway");
  const peakTransit = opts.feeds.find((feed) => feed.kind === "peak_transit");
  const buswhere = opts.feeds.find((feed) => feed.kind === "buswhere");
  const swiv = opts.feeds.find((feed) => feed.kind === "cadavl_swiv");
  const passio = opts.feeds.find((feed) => feed.kind === "passio");
  const passioBoards = opts.feeds.find((feed) => feed.kind === "passio_boards");
  // Two cards can share a stop, so a stop's routes are those of every card holding it.
  const passioRoutesByStop = new Map<string, Set<string>>();
  if (passioBoards)
    for (const station of opts.stations)
      for (const stopId of station.departureRouteIds ? cardStopIds(station) : [])
        passioRoutesByStop.set(
          stopId,
          new Set([
            ...(passioRoutesByStop.get(stopId) ?? []),
            ...(station.departureRouteIds ?? []),
          ]),
        );
  const passioStopLocations = new Map(
    passioBoards
      ? opts.stations.flatMap((station) => cardStopIds(station).map((id) => [id, station] as const))
      : [],
  );
  const readPassioVehicles = async () =>
    (
      await Effect.runPromise(
        fetchTrackedTripIds(
          opts.feeds.filter((feed) => feed.kind === "vehicle_positions"),
          {
            fetch: opts.fetch,
            getSecret: opts.getSecret,
            devProxyOrigin: opts.devProxyOrigin,
            getRoutesForTrips: opts.getRoutesForTrips,
            restrictToSeededTrips: opts.restrictToSeededTrips,
            fixMaxAgeMs: trackedFixMaxAgeMs(opts.feeds),
            attempts: 1,
            timeoutMs: 4_000,
          },
          opts.now ?? Date.now,
        ),
      )
    ).vehicles;
  const hubup = opts.feeds.find((feed) => feed.kind === "hubup");
  const tripspark = opts.feeds.find((feed) => feed.kind === "tripspark");
  const infoweb = opts.feeds.find((feed) => feed.kind === "infoweb");
  const coachTracker = opts.feeds.find((feed) => feed.kind === "coachtracker_boards");
  const arrivalPages = opts.feeds.find((feed) => feed.kind === "arrival_pages");
  const routeStopEtas = opts.feeds.find((feed) => feed.kind === "route_stop_etas");
  const rtPredictions = opts.feeds.find((feed) => feed.kind === "rt_predictions");
  const webwatch = opts.feeds.find((feed) => feed.kind === "webwatch");
  const bustime = opts.feeds.find((feed) => feed.kind === "bustime");
  const connexionz = opts.feeds.find((feed) => feed.kind === "connexionz");
  const connexionzBoards = opts.feeds.find((feed) => feed.kind === "connexionz_boards");
  const transloc = opts.feeds.find((feed) => feed.kind === "transloc");
  const downtowner = opts.feeds.find((feed) => feed.kind === "downtowner");
  const etaspot = opts.feeds.find((feed) => feed.kind === "etaspot");
  const etaspotBoards = opts.feeds.find((feed) => feed.kind === "etaspot_boards");
  const openTripPlanner = opts.feeds.find((feed) => feed.kind === "opentripplanner");
  const swiftly = opts.feeds.find((feed) => feed.kind === "swiftly");
  const stopBoard =
    connexionz ??
    infoweb ??
    coachTracker ??
    arrivalPages ??
    routeStopEtas ??
    rtPredictions ??
    webwatch ??
    swiv ??
    transloc ??
    passioBoards ??
    etaspot ??
    buswhere;
  const requestTimeoutMs =
    stopBoard && "requestTimeoutMs" in stopBoard ? stopBoard.requestTimeoutMs : undefined;
  const listsOutageTimetable = stopBoard?.timetableDuringOutage === true;
  const now = opts.now ?? (() => Date.now());
  const stationTripFeeds = opts.feeds.filter(
    (feed): feed is Extract<RealtimeFeedConfig, { kind: "station_trip_updates" }> =>
      feed.kind === "station_trip_updates",
  );
  const stationDepartureFeeds = opts.feeds.filter(
    (feed): feed is Extract<RealtimeFeedConfig, { kind: "station_departures" }> =>
      feed.kind === "station_departures",
  );
  const boardsAddTrips = stationDepartureFeeds.some((feed) => feed.addsToTripFeed);
  // Tmix needs no per-station feed declaration: one `tmix_anyride` feed
  // answers departures for every stop the schematic indexes.
  const tmixFeeds = opts.feeds.filter(
    (feed): feed is Extract<RealtimeFeedConfig, { kind: "tmix_anyride" }> =>
      feed.kind === "tmix_anyride",
  );
  const tripFeeds: readonly StationTripFeed[] =
    stationTripFeeds.length > 0
      ? stationTripFeeds
      : opts.feeds.filter(
          (feed): feed is Extract<RealtimeFeedConfig, { kind: "trip_updates" }> =>
            feed.kind === "trip_updates",
        );
  // NextBus beside another arrival feed only backs up the surface read.
  const nextbus =
    tripFeeds.length === 0 && stationDepartureFeeds.length === 0
      ? opts.feeds.find((feed) => feed.kind === "nextbus")
      : undefined;
  const timetableFeed = tripFeeds.find(
    (feed) => feed.kind === "trip_updates" && feed.untrackedTrips === "timetable",
  );
  // `drop` lists its own untracked trips, at the times it compared them with.
  const listsUntracked =
    timetableFeed?.kind === "trip_updates" &&
    timetableFeed.scheduleOnlyPredictions === "drop-untracked";
  const untrackedRouteIds =
    timetableFeed?.kind === "trip_updates" && timetableFeed.untrackedTripRouteIds
      ? new Set(timetableFeed.untrackedTripRouteIds)
      : undefined;
  const timetableRouteIds = new Set(
    tripFeeds.flatMap((feed) =>
      feed.kind === "trip_updates" ? (feed.timetableRouteIds ?? []) : [],
    ),
  );
  const trainNotices =
    timetableFeed?.kind === "trip_updates" ? timetableFeed.cancelledTrainNotices : undefined;
  const listsTripOutage = tripFeeds.some(
    (feed) =>
      feed.kind === "trip_updates" &&
      (feed.timetableDuringOutage ||
        // Notices fail with the feed, and only they say which of its trains are cancelled.
        (feed.untrackedTrips === "timetable" && !feed.cancelledTrainNotices)),
  );
  // A board never read has nothing else to show. One that hides the timetable's trips stays empty.
  const listsUnreadTimetable = tripFeeds.every(
    (feed) =>
      feed.kind !== "trip_updates" ||
      (!feed.cancelsOnlyInAlerts && !feed.cancelledTrainNotices && feed.untrackedTrips !== "hide"),
  );
  const keepsTripNames =
    boardsAddTrips || listsTripOutage || timetableFeed !== undefined || timetableRouteIds.size > 0;
  const declaredPlatformIds = new Set(
    opts.stations.flatMap((station) => [
      station.id,
      ...(station.schematicId ? [station.schematicId] : []),
      ...cardStopIds(station),
    ]),
  );
  const relevantStopIds = declaredPlatformIds.size > 0 ? declaredPlatformIds : undefined;
  // A stop join reads the timetable of every route it is given, so it takes only the cards' own.
  const cardRouteIds = new Set(opts.stations.flatMap((station) => station.departureRouteIds ?? []));
  const joinRouteIds = opts.stations.every((station) => station.departureRouteIds)
    ? new Set([
        ...cardRouteIds,
        ...Object.entries(opts.routeLineMap ?? {}).flatMap(([raw, id]) =>
          cardRouteIds.has(id) ? raw : [],
        ),
      ])
    : undefined;

  const sharedReads = tripFeeds.some(
    (feed) =>
      (feed.kind === "trip_updates" || feed.kind === "station_trip_updates") && feed.sharedLastGood,
  )
    ? opts.sharedReads
    : undefined;
  const shareRead = async (read: StationRead): Promise<void> => {
    if (!sharedReads) return;
    await Effect.runPromise(sharedReads.write(await stopSetKey(declaredPlatformIds), read)).catch(
      (cause) => logger.warn(`${opts.agencyId} station read could not be shared`, { cause }),
    );
  };
  // The Cache API is local to a data centre, so one the operator always refuses never fills its own.
  const readSharedArrivals = async (): Promise<KeptArrivals | undefined> => {
    if (!sharedReads) return undefined;
    try {
      const read = await Effect.runPromise(sharedReads.read(await stopSetKey(declaredPlatformIds)));
      if (!read || Date.now() - read.readAt >= STATION_LAST_GOOD_TTL_MS) return undefined;
      return parseStationArrivals(read.calls);
    } catch (cause) {
      logger.warn(`${opts.agencyId} shared station read unavailable`, { cause });
      return undefined;
    }
  };

  /** The latest read, which still says what not to list while the trip feed is down. */
  let latestCancellations: CancelledTrips | undefined;
  let lastComplete: (KeptArrivals & { readonly readAt: number }) | undefined;
  const readTripFeeds = Effect.gen(function* () {
    if (opts.stations.length === 0) {
      return { byStop: new Map() as StationArrivals, stale: false } satisfies StationArrivalsResult;
    }
    if (tripFeeds.length === 0) {
      // Per-station feeds (declared departures, or Tmix's per-stop GetCalls)
      // serve this path below, so a missing bulk trip feed is not a failure
      // for them. Returning empty rather than failing keeps the shared cache
      // warm and the stale flag off; `getStationArrivals` owns the real data.
      if (
        stationDepartureFeeds.length > 0 ||
        tmixFeeds.length > 0 ||
        swiftly !== undefined ||
        tripspark !== undefined ||
        infoweb !== undefined ||
        coachTracker !== undefined ||
        arrivalPages !== undefined ||
        routeStopEtas !== undefined ||
        rtPredictions !== undefined ||
        webwatch !== undefined ||
        bustime !== undefined ||
        connexionz !== undefined ||
        samsara !== undefined ||
        cityway !== undefined ||
        buswhere !== undefined ||
        peakTransit !== undefined ||
        swiv !== undefined ||
        passio !== undefined ||
        passioBoards !== undefined ||
        hubup !== undefined ||
        transloc !== undefined ||
        downtowner !== undefined ||
        etaspot !== undefined ||
        nextbus !== undefined ||
        openTripPlanner !== undefined
      ) {
        return {
          byStop: new Map() as StationArrivals,
          stale: false,
        } satisfies StationArrivalsResult;
      }
      return yield* Effect.fail(
        new StationsError({
          agencyId: opts.agencyId,
          message: `Missing trip_updates feed for ${opts.agencyId}`,
        }),
      );
    }
    const usesStaticPredictions = tripFeeds.some(
      (feed) =>
        feed.predictionTimeSource === "static-with-delay" || feed.stopIdAliases || joinsStops(feed),
    );
    const edgeCached = usesStaticPredictions
      ? undefined
      : yield* Effect.promise(() =>
          readEdgeCachedArrivals(
            opts.agencyId,
            tripFeeds,
            declaredPlatformIds,
            STATION_FEED_CACHE_TTL_MS,
          ).catch(() => undefined),
        );
    if (edgeCached) {
      return { ...edgeCached, stale: false } satisfies StationArrivalsResult;
    }
    const hostLimiter = tripFeeds.some((feed) => feed.kind === "trip_updates" && feed.readsInTurn)
      ? createHostConcurrencyLimiter(1)
      : undefined;
    const trackedTrips = yield* Effect.cached(
      fetchTrackedTripIds(
        opts.feeds
          .filter((feed) => feed.kind === "vehicle_positions")
          .filter((feed) => feedMatchesScope(feed, { stopIds: relevantStopIds })),
        {
          fetch: opts.fetch,
          getSecret: opts.getSecret,
          devProxyOrigin: opts.devProxyOrigin,
          getRoutesForTrips: opts.getRoutesForTrips,
          restrictToSeededTrips: opts.restrictToSeededTrips,
          fixMaxAgeMs: trackedFixMaxAgeMs(tripFeeds),
          // A lost vehicle read hides tracked departures, so it retries like the trip read.
          attempts: STATION_FEED_FETCH_ATTEMPTS,
          retryDelayMs: STATION_FEED_RETRY_DELAY_MS,
          timeoutMs: 8_000,
          hostLimiter,
        },
        now,
      ),
    );
    const [{ usable, firstError }, cancelledTrips, vehicleRead, cancelledTrains] =
      yield* Effect.all(
        [
          fetchDecodedFeeds(
            tripFeeds
              .filter((feed) => feedMatchesScope(feed, { stopIds: relevantStopIds }))
              .map((tripFeed) => ({
                url: tripFeed.url,
                auth: tripFeed.auth,
                devProxyPrefix: tripFeed.devProxyPrefix,
                format: tripFeed.format,
                accept: tripFeed.accept,
                decode: (body: Uint8Array) =>
                  Effect.flatMap(gtfsRealtimeBytes(tripFeed, body), (bytes) =>
                    resolveFeedTrips(bytes, tripFeed, {
                      ...opts,
                      now,
                      stopIds: relevantStopIds,
                    }).pipe(
                      // A feed with no decodable entities throws; keep that a typed
                      // feed failure rather than a defect that aborts every feed.
                      Effect.bind("trackedTripIds", () =>
                        dropsScheduleOnlyPredictions(tripFeed)
                          ? trackedTrips.pipe(Effect.map((read) => read.tripIds))
                          : Effect.succeed(undefined),
                      ),
                      Effect.bind("trackedVehicles", () =>
                        dropsScheduleOnlyPredictions(tripFeed)
                          ? trackedTrips.pipe(
                              Effect.map((read) =>
                                trackedVehicleIds(
                                  read.vehicles,
                                  now(),
                                  trackedFixMaxAgeMs(tripFeeds),
                                ),
                              ),
                            )
                          : Effect.succeed(undefined),
                      ),
                      Effect.bind("vehicleSequences", () =>
                        keepsSkippedOrigin(tripFeed)
                          ? trackedTrips.pipe(
                              Effect.map((read) =>
                                vehicleStopSequences(
                                  read.vehicles,
                                  now(),
                                  trackedFixMaxAgeMs(tripFeeds),
                                ),
                              ),
                            )
                          : Effect.succeed(undefined),
                      ),
                      Effect.flatMap(
                        ({
                          tripRoutes,
                          staticTripIds,
                          trackedTripIds,
                          trackedVehicles,
                          vehicleSequences,
                        }) =>
                          prepareScheduledPredictions(bytes, {
                            ...tripFeed,
                            trackedTripIds,
                            trackedVehicleIds: trackedVehicles,
                            vehicleStopSequences: vehicleSequences,
                            readAt: now(),
                            stopLocations: tripFeed.completeTripUpdates
                              ? new Map(
                                  opts.stations.flatMap((station) =>
                                    cardStopIds(station).map((id) => [id, station] as const),
                                  ),
                                )
                              : undefined,
                            routeInterpretation: opts.routeInterpretation,
                            tripRoutes,
                            staticTripIds,
                            getScheduledStopTimes: opts.getScheduledStopTimes,
                            getSourceAgencyScope: opts.getSourceAgencyScope,
                            stopIds: relevantStopIds,
                            ...(joinsStops(tripFeed) ? { routeIds: joinRouteIds } : {}),
                          }).pipe(
                            Effect.flatMap((predictionOptions) =>
                              Effect.try(() => {
                                const unroutedTripIds = new Set<string>();
                                const withdrawn = new Set<string>();
                                const unnamed = new Set<string>();
                                const named: string[] = [];
                                const lastListed = new Map<string, number>();
                                const listsPastLast =
                                  tripFeed.kind === "trip_updates" &&
                                  tripFeed.untrackedCallsAfterLast;
                                const decoded = decodeStationTripUpdates(
                                  bytes,
                                  relevantStopIds,
                                  tripRoutes,
                                  predictionOptions,
                                  (tripId) => unroutedTripIds.add(tripId),
                                  boardsAddTrips ||
                                    listsTripOutage ||
                                    listsUntracked ||
                                    timetableRouteIds.size > 0
                                    ? (key) => withdrawn.add(key)
                                    : undefined,
                                  listsUntracked ? (tripId) => unnamed.add(tripId) : undefined,
                                  keepsTripNames ? (tripId) => named.push(tripId) : undefined,
                                  listsPastLast
                                    ? (tripId, sequence) =>
                                        lastListed.set(
                                          tripId,
                                          Math.max(sequence, lastListed.get(tripId) ?? 0),
                                        )
                                    : undefined,
                                );
                                // A timetable-only route's trips count as unnamed, so the
                                // timetable lists them.
                                const arrivals = decoded.filter((call) => {
                                  if (!timetableRouteIds.has(staticRouteId(call.routeId)))
                                    return true;
                                  unnamed.add(call.tripId);
                                  return false;
                                });
                                return {
                                  // A shared feed's other trips belong to other agencies.
                                  unroutedTripIds: opts.restrictToSeededTrips
                                    ? undefined
                                    : unroutedTripIds,
                                  cutShort: isCutShort(bytes),
                                  listedTripIds: nextDeparturesZone(tripFeed)
                                    ? new Set([
                                        ...feedTripIds(bytes),
                                        ...(staticTripIds?.values() ?? []),
                                      ])
                                    : undefined,
                                  namedTripIds: keepsTripNames
                                    ? timetableTripIds(named, tripFeed, staticTripIds)?.filter(
                                        (id) => !unnamed.has(id),
                                      )
                                    : undefined,
                                  listedThrough: listsPastLast ? lastListed : undefined,
                                  withdrawn,
                                  arrivals: opts.restrictToSeededTrips
                                    ? selectSeededTrips(arrivals, tripRoutes, opts.routeIdClaims)
                                    : arrivals,
                                  unplacedStopIds: predictionOptions.unplacedStopIds,
                                  feed: tripFeed,
                                  graceMs: departureGraceMs(tripFeed),
                                  // Deferred: only a partial read needs a second walk of the feed.
                                  callStatus: () =>
                                    readStationCallStatus(bytes, tripRoutes, predictionOptions),
                                };
                              }),
                            ),
                          ),
                      ),
                    ),
                  ),
                isCutShort: (decoded: { readonly cutShort: boolean }) => decoded.cutShort,
                mapError: (cause: unknown) =>
                  cause instanceof TransportFailure
                    ? new StationsError({
                        agencyId: opts.agencyId,
                        message: "Station trip feed unavailable",
                        cause,
                      })
                    : new StationsError({
                        agencyId: opts.agencyId,
                        message: cause instanceof Error ? cause.message : String(cause),
                        cause,
                      }),
              })),
            {
              fetch: opts.fetch,
              getSecret: opts.getSecret,
              devProxyOrigin: opts.devProxyOrigin,
              // The TTC subway host intermittently resets Worker-originated
              // connections. A short bounded retry avoids turning one transport
              // blip into a panel-wide Last known state.
              attempts: STATION_FEED_FETCH_ATTEMPTS,
              retryDelayMs: STATION_FEED_RETRY_DELAY_MS,
              timeoutMs: 8_000,
              hostLimiter,
              waitsWhenRefused: async () => (await lastGoodArrivals()).neverRead === true,
            },
          ),
          // Read alongside the trip feed, so cancellations add no round trip.
          fetchCancelledTripIds(
            cancelledTripsSources(tripFeeds),
            { fetch: opts.fetch, getSecret: opts.getSecret, devProxyOrigin: opts.devProxyOrigin },
            opts.now ?? (() => Date.now()),
          ),
          // Started here so the vehicle read overlaps the trip read that waits on it.
          tripFeeds.some(
            (feed) =>
              dropsScheduleOnlyPredictions(feed) ||
              departureGraceMs(feed) !== undefined ||
              keepsSkippedOrigin(feed) ||
              nextDeparturesZone(feed) !== undefined,
          )
            ? trackedTrips
            : Effect.succeed(undefined),
          timetableFeed && trainNotices
            ? cancelledTrainNumbers(
                { ...timetableFeed, url: trainNotices.url },
                {
                  fetch: opts.fetch,
                  getSecret: opts.getSecret,
                  devProxyOrigin: opts.devProxyOrigin,
                },
              )
            : Effect.succeed(undefined),
        ],
        { concurrency: 4 },
      );
    const { tripIds: cancelledTripIds } = cancelledTrips;
    latestCancellations = cancelledTrips;
    if (usable.length === 0) {
      return yield* Effect.fail(
        firstError ??
          new StationsError({
            agencyId: opts.agencyId,
            message: `No usable trip_updates feed for ${opts.agencyId}`,
          }),
      );
    }
    const byStop = new Map<string, ArrivalPrediction[]>();
    for (const feed of usable) {
      const arrivals = withDepartureHold(
        dropCancelledTrips(feed.arrivals, cancelledTripIds),
        vehicleRead?.vehicles ?? [],
        feed.graceMs,
      );
      for (const prediction of arrivals) {
        if (!prediction.stopId) continue;
        const values = byStop.get(prediction.stopId) ?? [];
        values.push(prediction);
        byStop.set(prediction.stopId, values);
      }
    }
    for (const { feed, arrivals, listedTripIds, cutShort } of usable) {
      const timeZone = nextDeparturesZone(feed);
      // Trips past a cut could be listed twice, once from each source.
      if (!timeZone || !listedTripIds || !opts.getBlockRuns || cutShort) continue;
      const tracked = trackedTripIds(
        vehicleRead?.vehicles ?? [],
        now(),
        trackedFixMaxAgeMs(tripFeeds),
      );
      const blockRouteIds =
        feed.kind === "trip_updates" ? feed.nextBlockDepartures?.routeIds : undefined;
      const departures = yield* nextBlockDepartures({
        // A trolley can drop its position while its trip still names it and predicts its calls.
        running: new Map(
          [
            ...(vehicleRead?.vehicles ?? []).filter(({ tripId }) => tripId && tracked.has(tripId)),
            ...arrivals.filter(({ vehicleId }) => vehicleId),
          ].flatMap(({ tripId, routeId }) =>
            tripId && routeId && (!blockRouteIds || blockRouteIds.includes(routeId))
              ? [[tripId, routeId] as const]
              : [],
          ),
        ),
        listed: listedTripIds,
        lookup: opts.getBlockRuns,
        timeZone,
        stopIds: declaredPlatformIds,
        now: now(),
      }).pipe(
        // The board keeps the feed's own departures.
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logger.warn(`${opts.agencyId} next block departures could not be read`, {
              agencyId: opts.agencyId,
              cause: String(cause),
            });
            return [];
          }),
        ),
      );
      for (const departure of dropCancelledTrips(departures, cancelledTripIds))
        byStop.set(departure.stopId!, [...(byStop.get(departure.stopId!) ?? []), departure]);
    }
    // Without positions a held call falls back to its grace window, so only dropping needs them.
    const vehiclesFailed =
      vehicleRead?.failed === true && tripFeeds.some(dropsScheduleOnlyPredictions);
    // A cut-off trip feed is read only up to the cut, so its remaining trips count as unread.
    const cutShort = usable.some((read) => read.cutShort);
    // Trips the stored timetable lacks reach no card, so "no departures" would be false.
    const unrouted = mostlyUnrouted(
      new Set(
        usable.flatMap(({ arrivals }) =>
          arrivals.flatMap(({ tripId, isRealtime }) => (isRealtime ? tripId : [])),
        ),
      ),
      new Set(usable.flatMap(({ unroutedTripIds }) => [...(unroutedTripIds ?? [])])),
    );
    if (unrouted)
      logger.warn(`${opts.agencyId} live trips are mostly missing from the stored timetable`, {
        agencyId: opts.agencyId,
      });
    // Unread notices could cancel a train the board lists from the timetable.
    const noticesFailed = cancelledTrains?.failed === true;
    const partial =
      firstError !== undefined || vehiclesFailed || cutShort || unrouted || noticesFailed;
    const unreadFeeds = tripFeeds.filter(
      (tripFeed) => !usable.some((read) => read.feed === tripFeed && !read.cutShort),
    );
    let retains: StationArrivalsResult["retains"];
    if (partial) {
      let statuses: ReturnType<typeof readStationCallStatus>[] | undefined;
      retains = (call) => {
        if (cancelledTripIds.has(call.tripId)) return false;
        // Built on the first check, so a cold isolate with no retained rows skips the walk.
        statuses ??= usable.map((feed) => feed.callStatus());
        return (
          !statuses.some((status) => status.withdraws(call)) &&
          // An unlisted trip is gone only when no unread trip feed could still list it.
          (feedsCover(unreadFeeds, call.stopId ? [call.stopId] : []) ||
            statuses.some((status) => status.lists(call)))
        );
      };
    }
    // One feed whose trips can't be told from the timetable's leaves the whole list unknown.
    const namesTrips = keepsTripNames && usable.every((read) => read.namedTripIds);
    const namedTripIds = namesTrips
      ? new Set(usable.flatMap((read) => [...(read.namedTripIds ?? [])]))
      : undefined;
    const listedThrough = namesTrips
      ? new Map(usable.flatMap((read) => [...(read.listedThrough ?? [])]))
      : undefined;
    const withdrawn = keepsTripNames
      ? new Set([
          ...cancelledTripIds,
          ...cancelledTrips.withheld,
          ...usable.flatMap((read) => [...read.withdrawn]),
          ...(cancelledTrains?.trains ?? []),
        ])
      : undefined;
    const cancellationsUnread = timetableFeed !== undefined && cancelledTrips.failed;
    if (!partial && !cancellationsUnread) {
      const read = {
        calls: serializeStationArrivals({ byStop, namedTripIds, listedThrough, withdrawn }),
        readAt: Date.now(),
      };
      lastComplete = { byStop, namedTripIds, listedThrough, withdrawn, readAt: read.readAt };
      yield* Effect.promise(() =>
        Promise.all([
          writeEdgeCachedArrivals(opts.agencyId, tripFeeds, declaredPlatformIds, read).catch(
            () => undefined,
          ),
          shareRead(read),
        ]),
      );
    } else if (firstError !== undefined || cutShort) {
      logger.warn(`${opts.agencyId} station trip feeds are partial`, {
        agencyId: opts.agencyId,
        hasUsableFeed: true,
      });
    }
    return {
      byStop: byStop as StationArrivals,
      stale: partial,
      unplacedStopIds: new Set(usable.flatMap((feed) => [...(feed.unplacedStopIds ?? [])])),
      retains,
      namedTripIds,
      listedThrough,
      withdrawn,
      cancellationsUnread,
      unreadFeeds: vehiclesFailed || unrouted || noticesFailed ? undefined : unreadFeeds,
    } satisfies StationArrivalsResult;
  });

  // Its age counts from the original read, so standing in for one failure never extends it.
  const readRecentArrivals = async (): Promise<KeptArrivals | undefined> =>
    lastComplete && Date.now() - lastComplete.readAt < MOMENTARY_EMPTY_MAX_AGE_MS
      ? lastComplete
      : readEdgeCachedArrivals(
          opts.agencyId,
          tripFeeds,
          declaredPlatformIds,
          MOMENTARY_EMPTY_MAX_AGE_MS,
        ).catch(() => undefined);
  const emptiesAreMomentary =
    tripFeeds.length > 0 && tripFeeds.every((feed) => feed.emptyTripUpdates === "momentary");
  const refreshArrivals = readTripFeeds.pipe(
    Effect.catch((error) =>
      emptiesAreMomentary && error.cause instanceof EmptyTripFeedError
        ? Effect.promise(readRecentArrivals).pipe(
            Effect.flatMap((recent) =>
              recent
                ? Effect.succeed<StationArrivalsResult>({
                    ...recent,
                    byStop: withoutDepartureHolds(recent.byStop),
                    stale: false,
                  })
                : Effect.sleep(MOMENTARY_EMPTY_RETRY_MS).pipe(Effect.andThen(readTripFeeds)),
            ),
          )
        : Effect.fail(error),
    ),
  );

  let arrivalsCache!: ReturnType<typeof createSwrFeedCache<StationArrivalsState>>;
  // Another isolate's complete read is at least as new as this one's, and a new isolate has none.
  const lastGoodArrivals = async (): Promise<
    Pick<StationArrivalsState, "byStop" | "withdrawn"> & { readonly neverRead?: boolean }
  > => {
    const kept =
      (await readEdgeCachedArrivals(
        opts.agencyId,
        tripFeeds,
        declaredPlatformIds,
        STATION_LAST_GOOD_TTL_MS,
      ).catch(() => undefined)) ?? (await readSharedArrivals());
    if (kept) return { ...kept, byStop: withoutDepartureHolds(kept.byStop) };
    const { byStop, withdrawn, generatedAt } = arrivalsCache.peek();
    const age = Date.now() - generatedAt;
    // The timetable replaces old live times, but not one the feed has cancelled.
    return {
      byStop: listsTripOutage && age >= OUTAGE_LAST_GOOD_MS ? new Map() : byStop,
      withdrawn: age < TIMETABLE_HORIZON_MS ? withdrawn : undefined,
      neverRead: generatedAt === 0,
    };
  };
  arrivalsCache =
    opts.sharedArrivals?.cache ??
    createSwrFeedCache<StationArrivalsState>({
      label: `${opts.agencyId} station trip updates`,
      ttlMs: STATION_FEED_CACHE_TTL_MS,
      initialState: { byStop: new Map(), generatedAt: 0 },
      expiryPolicy: "join-refresh",
      onRefreshFailure: "throw",
      failureTtlMs: STATION_FEED_FAILURE_TTL_MS,
      refresh: async () => {
        const refreshed = await Effect.runPromise(refreshArrivals);
        const previous = refreshed.stale ? (await lastGoodArrivals()).byStop : new Map();
        const retained = refreshed.retains
          ? filterStationArrivals(previous, refreshed.retains)
          : previous;
        return {
          // Partial results are useful now, but a missing feed must not erase its last-good trips.
          byStop: refreshed.stale
            ? mergeStationArrivals(retained, refreshed.byStop)
            : refreshed.byStop,
          unplacedStopIds: refreshed.unplacedStopIds,
          namedTripIds: refreshed.namedTripIds,
          listedThrough: refreshed.listedThrough,
          withdrawn: refreshed.withdrawn,
          cancellationsUnread: refreshed.cancellationsUnread,
          generatedAt: Date.now(),
          stale: refreshed.stale,
          unreadFeeds: refreshed.unreadFeeds,
        };
      },
    });

  if (opts.sharedArrivals) opts.sharedArrivals.cache = arrivalsCache;

  const getArrivals = Effect.tryPromise({
    try: () => arrivalsCache.get(),
    catch: (cause) => cause,
  }).pipe(
    Effect.map(
      ({
        byStop,
        stale,
        unplacedStopIds,
        namedTripIds,
        listedThrough,
        withdrawn,
        cancellationsUnread,
        unreadFeeds,
      }): StationArrivalsResult => ({
        byStop,
        namedTripIds,
        listedThrough,
        withdrawn,
        cancellationsUnread,
        stale: stale === true,
        unplacedStopIds,
        unreadFeeds,
      }),
    ),
    // Station identity is useful even when a provider's live feed is not
    // configured. Keep the last good predictions, or an empty map on the
    // first request, and mark the card honestly.
    Effect.catch(() =>
      Effect.promise(lastGoodArrivals).pipe(
        Effect.map(({ byStop, withdrawn, neverRead }): StationArrivalsResult => ({
          byStop,
          withdrawn: new Set([...(withdrawn ?? []), ...(latestCancellations?.withheld ?? [])]),
          stale: true,
          timetableFills: latestCancellations?.failed
            ? undefined
            : listsTripOutage
              ? "all"
              : neverRead && listsUnreadTimetable
                ? "blank"
                : undefined,
        })),
      ),
    ),
  );

  const stationDepartureCaches = new Map<
    string,
    ReturnType<typeof createSwrFeedCache<StationArrivalsState>>
  >();

  const requestedPlatformIds = (
    feed: Extract<RealtimeFeedConfig, { kind: "station_departures" }>,
    station: SchematicStationIndexEntry,
  ): readonly string[] => {
    const { departurePlatformIds, skippedStopIds, requestStopIdPattern } = feed;
    const stopIds = station.platformIds.filter((id) => !skippedStopIds?.includes(id));
    // A rail feed has no ID for the bus bays of a shared station.
    const known = (wanted: readonly string[]) => {
      if (!requestStopIdPattern) return wanted;
      const pattern = new RegExp(requestStopIdPattern, "u");
      const matching = wanted.filter((id) => pattern.test(id));
      return matching.length > 0 ? matching : wanted;
    };
    if (!departurePlatformIds) return known(stopIds);
    const listed = stopIds.filter((id) => departurePlatformIds.includes(id));
    if (listed.length > 0 || feed.addsToTripFeed) return known(listed);
    // The end of a line with no listed platform had its platform renumbered, so ask everywhere.
    return feed.lineIds?.some((id) => lineEndingAt(station, id, opts.lineSequences))
      ? known(stopIds)
      : [];
  };

  const feedsForStation = (
    station: SchematicStationIndexEntry,
  ): readonly Extract<RealtimeFeedConfig, { kind: "station_departures" }>[] =>
    stationDepartureFeeds.filter(
      (feed) =>
        requestedPlatformIds(feed, station).length > 0 &&
        (!feed.lineIds?.length ||
          feed.lineIds.some((feedLineId) =>
            departureLines(station).some((stationLineId) =>
              routeIdsMatch(feedLineId, stationLineId),
            ),
          )),
    );

  /**
   * Departures for one station from Tmix's per-stop `GetCalls`, keyed by the
   * GTFS platform id the query used.
   */
  const fetchTmixStationCalls = async (
    station: SchematicStationIndexEntry,
    feeds: readonly Extract<RealtimeFeedConfig, { kind: "tmix_anyride" }>[],
  ): Promise<StationArrivalsResult> => {
    return Effect.runPromise(
      fetchTmixStationArrivals({
        agencyId: opts.agencyId,
        platformIds: station.platformIds,
        feeds,
        fetch: opts.fetch,
        devProxyOrigin: opts.devProxyOrigin,
        getSecret: opts.getSecret,
        project: (call, stopId) =>
          inferTmixCallDirection(call, {
            directionTermini: station.directionTermini,
            stopId,
          }),
      }).pipe(
        Effect.map(({ byStop, partial }) => ({ byStop, stale: partial })),
        Effect.mapError(
          (cause) =>
            new StationsError({
              agencyId: opts.agencyId,
              message: `Tmix departure feed unavailable for ${station.id}`,
              cause,
            }),
        ),
      ),
    );
  };

  const tmixFeedsForStation = (
    station: SchematicStationIndexEntry,
  ): readonly Extract<RealtimeFeedConfig, { kind: "tmix_anyride" }>[] =>
    tmixFeeds.filter(
      (feed) =>
        !feed.lineIds?.length ||
        feed.lineIds.some((feedLineId) =>
          departureLines(station).some((stationLineId) => routeIdsMatch(feedLineId, stationLineId)),
        ),
    );

  const fetchStationDepartures = async (
    station: SchematicStationIndexEntry,
    feeds: readonly Extract<RealtimeFeedConfig, { kind: "station_departures" }>[],
  ): Promise<StationArrivalsResult> => {
    let partial = false;
    const requests = feeds.flatMap((feed) => {
      const stopIds = requestedPlatformIds(feed, station);
      if (
        feed.departurePlatformIds &&
        !stopIds.some((id) => feed.departurePlatformIds!.includes(id))
      )
        logger.warn(`${opts.agencyId} departure platforms are not in the station's stops`, {
          agencyId: opts.agencyId,
          stationId: station.id,
        });
      const batch = feed.stopBatch && fetchMappedStopDepartures(opts, feed, stopIds);
      return stopIds.map((stopId) => async () => {
        const batched = (await batch)?.get(stopId);
        if (batched?.status === "rejected") throw batched.reason;
        if (batched) return { stopId, predictions: batched.value };
        if (feed.addsToTripFeed) {
          const added = await fetchAddedDepartures(opts, feed, stopId);
          partial ||= added.partial;
          return { stopId, predictions: added.predictions };
        }
        if (feed.responseMapping && feed.method !== "POST")
          return {
            stopId,
            predictions: await fetchMappedStationDepartures(opts, feed, stopId, (id) =>
              opts.stations
                .filter((entry) => entry.platformIds.includes(id))
                .flatMap(departureLines),
            ),
          };
        const templateUrl = feed.url;
        const requestUrl = templateUrl.replaceAll(
          STATION_DEPARTURES_STOP_PLACEHOLDER,
          encodeURIComponent(stopId),
        );
        const date = new Intl.DateTimeFormat("en-CA", {
          timeZone: feed.dateTimezone ?? "UTC",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(now()));
        const bodyTemplate = feed.bodyTemplate;
        if (
          requestUrl === templateUrl &&
          !Object.values(bodyTemplate ?? {}).some((value) =>
            value.includes(STATION_DEPARTURES_STOP_PLACEHOLDER),
          )
        ) {
          throw new Error("Station departures request is missing the {stopId} placeholder");
        }
        const requestBody = bodyTemplate
          ? JSON.stringify(
              Object.fromEntries(
                Object.entries(bodyTemplate).map(([key, value]) => [
                  key,
                  value
                    .replaceAll(STATION_DEPARTURES_STOP_PLACEHOLDER, stopId)
                    .replaceAll("{date}", date),
                ]),
              ),
            )
          : undefined;

        const { usable, firstError } = await Effect.runPromise(
          fetchDecodedFeeds(
            [
              {
                url: requestUrl,
                auth: feed.auth,
                devProxyPrefix: feed.devProxyPrefix,
                format: "json",
                method: feed.method ?? "GET",
                // A string body defaults to text/plain, which some servers answer with an empty board.
                ...(requestBody
                  ? { body: requestBody, headers: { "Content-Type": "application/json" } }
                  : {}),
                decode: (bytes) =>
                  Effect.try({
                    try: () => {
                      const body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
                      return {
                        stopId,
                        predictions: feed.responseMapping
                          ? decodeMappedStationDepartures(
                              body,
                              stopId,
                              feed.responseMapping,
                              feed.lineIds,
                              now(),
                              undefined,
                              feed.liveWithinMinutes,
                            )
                          : decodeStationDeparturesJson(
                              body,
                              stopId,
                              now,
                              opts.directionLiterals,
                              opts.routeType,
                              feed.lineIds,
                            ),
                      };
                    },
                    catch: (cause) => cause,
                  }),
                mapError: (cause) => cause,
              },
            ],
            {
              fetch: opts.fetch,
              getSecret: opts.getSecret,
              devProxyOrigin: opts.devProxyOrigin,
              attempts: 1,
              timeoutMs: STATION_DEPARTURES_TIMEOUT_MS,
            },
          ),
        );
        const departure = usable[0];
        if (departure === undefined) {
          throw firstError ?? new Error("Station departures response was not usable");
        }
        return departure;
      });
    });
    const requestStopIds = feeds.flatMap((feed) => requestedPlatformIds(feed, station));
    const results = await settleWithConcurrency(requests, STATION_DEPARTURES_CONCURRENCY);
    const byStop = new Map<string, ArrivalPrediction[]>();
    const readStopIds = new Set(requestStopIds);
    // A sibling stop that lists buses proves the service is up, so an empty board is a quiet stop.
    const isAnswering = results.some((result) => result?.status === "fulfilled");
    const quietStopIds: string[] = [];
    let failedRequests = 0;
    for (const [index, result] of results.entries()) {
      if (result?.status === "rejected") {
        if (isAnswering && result.reason instanceof EmptyBoardError) {
          quietStopIds.push(requestStopIds[index]!);
          continue;
        }
        failedRequests += 1;
        readStopIds.delete(requestStopIds[index]!);
        continue;
      }
      if (result?.status !== "fulfilled") continue;
      const values = byStop.get(result.value.stopId) ?? [];
      values.push(...result.value.predictions);
      byStop.set(result.value.stopId, values);
    }
    // The publisher answers alike for a stop it renumbered, so the log is how one is found.
    if (quietStopIds.length > 0) {
      logger.info(`${opts.agencyId} stop boards are empty beside others that list buses`, {
        agencyId: opts.agencyId,
        stationId: station.id,
        stopIds: quietStopIds,
      });
    }
    if (failedRequests > 0) {
      logger.warn(`${opts.agencyId} station departures are partial`, {
        agencyId: opts.agencyId,
        failedRequests,
        totalRequests: requests.length,
      });
    }
    return { byStop, stale: failedRequests > 0 || partial, readStopIds };
  };

  /** A board the timetable can stand in for keeps its live times only while they are recent. */
  const lastGood = (state: StationArrivalsState): StationArrivalsState =>
    listsOutageTimetable && Date.now() - (state.oldestReadAt ?? 0) >= OUTAGE_LAST_GOOD_MS
      ? { ...state, byStop: new Map() }
      : state;

  const getStationArrivals = (
    station: SchematicStationIndexEntry,
  ): Effect.Effect<StationArrivalsResult> => {
    const feeds = feedsForStation(station);
    const tmix = tmixFeedsForStation(station);
    if (
      (feeds.length === 0 &&
        tmix.length === 0 &&
        !samsara &&
        !cityway &&
        !buswhere &&
        !peakTransit &&
        !swiv &&
        !passio &&
        !passioBoards &&
        !hubup &&
        !swiftly &&
        !transloc &&
        !downtowner &&
        !etaspot &&
        !etaspotBoards &&
        !nextbus &&
        !openTripPlanner &&
        !bustime &&
        !connexionz &&
        !connexionzBoards &&
        !tripspark &&
        !infoweb &&
        !coachTracker &&
        !arrivalPages &&
        !routeStopEtas &&
        !rtPredictions &&
        !webwatch) ||
      station.platformIds.length === 0
    ) {
      return Effect.succeed({ byStop: new Map(), stale: false });
    }

    const cacheKey = `${station.id}:${[...feeds, ...tmix].map((feed) => feed.url).join("|")}`;
    let cache = stationDepartureCaches.get(cacheKey);
    if (!cache) {
      const ownReads = new Set<string>();
      cache = createSwrFeedCache<StationArrivalsState>({
        label: `${opts.agencyId} station departures ${station.id}`,
        ttlMs: STATION_FEED_CACHE_TTL_MS,
        initialState: { byStop: new Map(), generatedAt: 0 },
        expiryPolicy: "join-refresh",
        onRefreshFailure: "throw",
        failureTtlMs: STATION_FEED_FAILURE_TTL_MS,
        refresh: async () => {
          const last = lastGood(cache!.peek());
          let previous = last.byStop;
          let refreshed: StationArrivalsResult;
          if (
            samsara ||
            cityway ||
            buswhere ||
            peakTransit ||
            swiv ||
            passio ||
            passioBoards ||
            hubup ||
            swiftly ||
            transloc ||
            downtowner ||
            etaspot ||
            etaspotBoards ||
            nextbus ||
            openTripPlanner ||
            bustime ||
            connexionz ||
            connexionzBoards ||
            tripspark ||
            infoweb ||
            coachTracker ||
            arrivalPages ||
            routeStopEtas ||
            rtPredictions ||
            webwatch
          ) {
            const arrivalOptions = {
              ...opts,
              requestTimeoutMs,
              stopIds: new Set(station.platformIds),
              routeIds: new Set(station.departureRouteIds),
            };
            const result = await (samsara
              ? fetchSamsaraBoards(samsara, arrivalOptions)
              : cityway
                ? fetchCitywayArrivals(cityway, arrivalOptions)
                : buswhere
                  ? fetchBusWhere(buswhere, arrivalOptions)
                  : peakTransit
                    ? fetchPeakTransit(peakTransit, arrivalOptions)
                    : passio
                      ? fetchPassioArrivals(passio, arrivalOptions)
                      : passioBoards
                        ? fetchPassioBoardArrivals(passioBoards, {
                            ...arrivalOptions,
                            stopIds: new Set(cardStopIds(station)),
                            stationStopIds: opts.stations.map(cardStopIds),
                            routesByStop: passioRoutesByStop,
                            stopLocations: passioStopLocations,
                            getVehicles: readPassioVehicles,
                            // Every card asks for the same stops, so they share one upstream read.
                            requestStopIds: new Set([
                              ...opts.stations.flatMap(cardStopIds),
                              ...(passioBoards.collapseStackedCalls
                                ? // Without the neighbours a stack stays visible; the cards still read.
                                  await networkStopIds(
                                    opts.getNetworkStopIds,
                                    opts.now ?? Date.now,
                                  ).catch(() => [])
                                : []),
                            ]),
                          })
                        : hubup
                          ? fetchHubupArrivals(hubup, arrivalOptions)
                          : tripspark
                            ? fetchTripSparkArrivals(tripspark, {
                                ...arrivalOptions,
                                quickAfterMs: TRIPSPARK_QUICK_AFTER_MS,
                                getRouteTerminals: opts.getRouteTerminals,
                              })
                            : infoweb
                              ? fetchInfoWebArrivals(infoweb, arrivalOptions)
                              : coachTracker
                                ? fetchCoachTrackerArrivals(coachTracker, arrivalOptions)
                                : arrivalPages
                                  ? fetchArrivalPages(arrivalPages, arrivalOptions)
                                  : bustime
                                    ? fetchBusTimeArrivals(bustime, arrivalOptions)
                                    : connexionz
                                      ? fetchConnexionzArrivals(connexionz, arrivalOptions)
                                      : connexionzBoards
                                        ? fetchConnexionzBoardCalls(connexionzBoards, {
                                            ...arrivalOptions,
                                            stopIds: new Set(cardStopIds(station)),
                                            listed: [
                                              ...(
                                                await Effect.runPromise(getArrivals)
                                              ).byStop.values(),
                                            ].flat(),
                                          })
                                        : transloc
                                          ? fetchTranslocArrivals(transloc, arrivalOptions)
                                          : downtowner
                                            ? fetchDowntownerArrivals(downtowner, {
                                                ...arrivalOptions,
                                                stopIds: new Set(cardStopIds(station)),
                                              })
                                            : etaspot
                                              ? fetchEtaSpotArrivals(etaspot, {
                                                  ...arrivalOptions,
                                                  stopIds: new Set(cardStopIds(station)),
                                                })
                                              : etaspotBoards
                                                ? fetchEtaSpotBoardCalls(etaspotBoards, {
                                                    ...arrivalOptions,
                                                    stopIds: new Set(cardStopIds(station)),
                                                    requestStopIds: new Set(
                                                      opts.stations.flatMap(cardStopIds),
                                                    ),
                                                    listed: [
                                                      ...(
                                                        await Effect.runPromise(getArrivals)
                                                      ).byStop.values(),
                                                    ].flat(),
                                                  })
                                                : nextbus
                                                  ? fetchNextBusStationArrivals(nextbus, {
                                                      ...arrivalOptions,
                                                      stopIds: new Set(cardStopIds(station)),
                                                    })
                                                  : openTripPlanner
                                                    ? fetchOpenTripPlannerArrivals(
                                                        openTripPlanner,
                                                        {
                                                          ...arrivalOptions,
                                                          stopIds: new Set(cardStopIds(station)),
                                                        },
                                                      )
                                                    : swiv
                                                      ? fetchSwivArrivals(swiv, arrivalOptions)
                                                      : routeStopEtas
                                                        ? fetchRouteStopEtas(
                                                            routeStopEtas,
                                                            arrivalOptions,
                                                          )
                                                        : rtPredictions
                                                          ? fetchRtPredictions(
                                                              rtPredictions,
                                                              arrivalOptions,
                                                            )
                                                          : webwatch
                                                            ? fetchWebWatchArrivals(
                                                                webwatch,
                                                                arrivalOptions,
                                                              )
                                                            : fetchSwiftlyArrivals(
                                                                swiftly!,
                                                                arrivalOptions,
                                                              ));
            const byStop = new Map<string, ArrivalPrediction[]>();
            for (const arrival of result.arrivals) {
              const rows = byStop.get(arrival.stopId!) ?? [];
              rows.push(arrival);
              byStop.set(arrival.stopId!, rows);
            }
            refreshed = {
              byStop,
              stale: result.partial || ("lacksTimes" in result && result.lacksTimes === true),
              replaces: "replaces" in result && result.replaces === true,
              withdrawn:
                "withdrawn" in result ? (result.withdrawn as ReadonlySet<string>) : undefined,
            };
          } else if (tmix.length > 0 && feeds.length > 0) {
            const [tmixResult, feedResult] = await Promise.allSettled([
              fetchTmixStationCalls(station, tmix),
              fetchStationDepartures(station, feeds),
            ]);
            if (tmixResult.status === "rejected" && feedResult.status === "rejected") {
              throw tmixResult.reason;
            }
            const merged = new Map<string, readonly ArrivalPrediction[]>(
              tmixResult.status === "fulfilled" ? tmixResult.value.byStop : [],
            );
            if (feedResult.status === "fulfilled") {
              for (const [stopId, preds] of feedResult.value.byStop) {
                const existing = merged.get(stopId) ?? [];
                merged.set(stopId, [...existing, ...preds]);
              }
            }
            refreshed = {
              byStop: merged,
              stale:
                tmixResult.status === "rejected" ||
                feedResult.status === "rejected" ||
                (tmixResult.status === "fulfilled" && tmixResult.value.stale) ||
                (feedResult.status === "fulfilled" && feedResult.value.stale),
            };
          } else if (tmix.length > 0) {
            refreshed = await fetchTmixStationCalls(station, tmix);
          } else {
            refreshed = await fetchStationDepartures(station, feeds);
            const batched = feeds.filter((feed) => feed.stopBatch);
            if (batched.length === feeds.length) {
              const stopIds = new Set(station.platformIds);
              if (!refreshed.stale)
                await writeEdgeCachedArrivals(opts.agencyId, batched, stopIds, {
                  calls: JSON.stringify([...refreshed.byStop]),
                  readAt: Date.now(),
                }).catch(() => undefined);
              else {
                // The edge copy can be older than this isolate's own read of a stop, even an empty
                // one, so it only stands in at stops never read here.
                const shared = await readEdgeCachedArrivals(
                  opts.agencyId,
                  batched,
                  stopIds,
                  STATION_LAST_GOOD_TTL_MS,
                ).catch(() => undefined);
                const unseen = [...(shared?.byStop ?? [])].filter(
                  ([stopId]) => !ownReads.has(stopId),
                );
                previous = new Map([...previous, ...unseen]);
              }
            }
          }
          const { readStopIds } = refreshed;
          for (const stopId of readStopIds ?? []) ownReads.add(stopId);
          if (readStopIds)
            previous = new Map([...previous].filter(([stopId]) => !readStopIds.has(stopId)));
          const isMerged = refreshed.stale && !refreshed.replaces;
          return {
            // Keep the last complete platform predictions when this refresh lost a request.
            byStop: isMerged ? mergeStationArrivals(previous, refreshed.byStop) : refreshed.byStop,
            generatedAt: Date.now(),
            stale: refreshed.stale,
            withdrawn:
              isMerged && last.withdrawn
                ? new Set([...last.withdrawn, ...(refreshed.withdrawn ?? [])])
                : refreshed.withdrawn,
            // Repeated partial reads must not renew the calls kept from a complete one.
            oldestReadAt: isMerged && previous.size > 0 ? last.oldestReadAt : Date.now(),
          };
        },
      });
      stationDepartureCaches.set(cacheKey, cache);
    }

    return Effect.tryPromise({
      try: () => cache!.get(),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(
        ({ byStop, stale, withdrawn }) =>
          ({ byStop, stale: stale === true, withdrawn }) satisfies StationArrivalsResult,
      ),
      Effect.catch(() =>
        Effect.succeed({
          byStop: lastGood(cache!.peek()).byStop,
          withdrawn: cache!.peek().withdrawn,
          stale: true,
        } satisfies StationArrivalsResult),
      ),
    );
  };

  const hidesRunningTrips = opts.feeds.some(
    (feed) =>
      feed.kind === "trip_updates" &&
      (feed.scheduleOnlyPredictions === "drop-undelayed-trips" ||
        (feed.scheduleOnlyPredictions === "drop-untracked" && feed.untrackedTrips !== "timetable")),
  );
  const normalizeRouteId = (routeId?: string): string | undefined => {
    if (!routeId) return undefined;
    const stripped = wholeRouteIds.has(routeId)
      ? routeId
      : routeId.slice(routeId.lastIndexOf("-") + 1).trim();
    const canonical = opts.routeLineMap?.[routeId] ?? opts.routeLineMap?.[stripped] ?? stripped;
    // Vendor labels can name a canonical route which itself belongs to a shared
    // schematic corridor. Cards compare corridor identities, while the surface
    // realtime adapter keeps the first translation as the canonical route ID.
    return opts.routeLineMap?.[canonical] ?? canonical;
  };
  const canonicalDepartureRouteIds = new Set(
    opts.stations.flatMap((station) => station.departureRouteIds ?? []),
  );
  // IDs a card lists are whole, dashes and all.
  const wholeRouteIds = new Set(
    opts.stations.flatMap(({ lines, departureRouteIds = [] }) => [...lines, ...departureRouteIds]),
  );
  const isKnownRoute = knownRouteTest(opts.stations, opts.routeLineMap);
  const isPartnerRoute = partnerRouteTest(opts.feeds);
  const stationByStop = new Map<string, SchematicStationIndexEntry>();
  for (const station of opts.stations)
    for (const stopId of station.platformIds)
      if (!stationByStop.has(stopId)) stationByStop.set(stopId, station);
  const foldName = (name: string) =>
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const sameName = (a: string, b: string) => foldName(a) === foldName(b);
  /** Every name the operator may sign a route by, to tell its own name from a destination. */
  const routeNamesFor = (routeId: string | undefined): readonly (string | undefined)[] => [
    routeId,
    opts.lineMetadata?.find(({ id }) => id === routeId)?.name,
  ];
  /** Whether a static sign gives no destination or bearing: it is blank or "*", "Inbound" or a trip label. */
  const isPlaceless = (
    { headsign: sign, routeShortName }: TripTerminal,
    routeId: string | undefined,
  ): boolean => {
    const names = [routeShortName, ...routeNamesFor(routeId)];
    // "Fictional Exchange to Route 81" reads as bound for "Route 81".
    return (
      !sign ||
      !/[\p{L}\p{N}]/u.test(sign) ||
      /^(?:in|out)bound$/i.test(scheduledHeadsignDirection(sign, routeId, routeShortName)) ||
      isTripLabel(sign, names) ||
      isTripLabel(parseHeadsign(sign).destination, names)
    );
  };
  /** A trip's end as a rider names it: its terminal station, scheduled headsign, or last stop. */
  const scheduledDestinationFor = (
    terminal: TripTerminal | undefined,
    station: SchematicStationIndexEntry,
    routeId: string | undefined,
    isUnlabelled: boolean,
    stopNames: ReadonlyMap<string, string>,
  ): string | undefined => {
    if (!terminal) return undefined;
    const end = stationByStop.get(terminal.stopId);
    if (end && end.id !== station.id) return end.name;
    if (isUnsignedLoop(terminal, routeId)) return undefined;
    const headsign = isPlaceless(terminal, routeId)
      ? undefined
      : scheduledHeadsignDestination(terminal.headsign, routeId, terminal.routeShortName);
    if (!end && isUnlabelled && endsUnnamed(terminal, routeId))
      return stopNames.get(terminal.stopId);
    if (!end || (headsign && !sameName(headsign, station.name))) return headsign;
    // The trip calls at two of this station's stops, so its last stop is all a blank row can name.
    const isBlank =
      isUnlabelled &&
      !scheduledHeadsignDirection(terminal.headsign, routeId, terminal.routeShortName);
    return isBlank && !closesPattern(terminal) ? station.name : undefined;
  };
  /** Whether a trip runs a closed pattern back to the stop or station it left. */
  const closesPattern = (terminal: TripTerminal): boolean => {
    if (!terminal.patternEnds) return false;
    const hubOf = (stopId: string) => stationByStop.get(stopId)?.id ?? `stop:${stopId}`;
    // The pattern must close too: a feed without direction ids files return trips under one pattern.
    const [first, last] = terminal.patternEnds.map(hubOf);
    return first === last && first === hubOf(terminal.stopId);
  };
  /** Whether neither the drawing nor the feed names where the trip goes. */
  const endsUnnamed = (terminal: TripTerminal, routeId: string | undefined): boolean =>
    isPlaceless(terminal, routeId) &&
    !stationByStop.has(terminal.stopId) &&
    !closesPattern(terminal);
  /**
   * Where a bus on a known pattern or single-ended route goes, for a row nothing else names.
   * A call that may or may not be the last one here gives no answer, so the row stays blank.
   */
  const sharedEndFor = (
    prediction: ArrivalPrediction,
    terminals: ReadonlyMap<string, TripTerminal> | undefined,
    routeTerminal: RouteTerminal | undefined,
    station: SchematicStationIndexEntry,
    routeId: string | undefined,
    stopNames: ReadonlyMap<string, string>,
  ): { readonly destination?: string; readonly loops?: true } => {
    const { pattern } = prediction;
    const end = pattern
      ? terminals?.get(pattern.tripId)
      : prediction.endsWithRoute
        ? routeTerminal
        : undefined;
    if (!end) return {};
    const isCircuit = !pattern && routeTerminal!.isCircuit && isPlaceless(end, routeId);
    if (isCircuit || isUnsignedLoop(end, routeId)) return { loops: true };
    if (!closesPattern(end) && stationByStop.get(end.stopId)?.id === station.id) {
      const isAtEndStop = prediction.stopId === end.stopId;
      const isLastCall = pattern
        ? pattern.stopSequence === undefined
          ? undefined
          : pattern.stopSequence >= end.stopSequence
        : isAtEndStop && routeTerminal!.callsAtEnd > 1
          ? undefined
          : isAtEndStop;
      if (isLastCall === undefined) return {};
      return isLastCall ? { destination: station.name } : { loops: true };
    }
    return { destination: scheduledDestinationFor(end, station, routeId, true, stopNames) };
  };
  /** The added trip's last listed stop; naming this station says the trip goes no further. */
  const addedDestinationFor = (
    { addedTripEnd: end }: ArrivalPrediction,
    station: SchematicStationIndexEntry,
    stopNames: ReadonlyMap<string, string>,
  ): string | undefined => {
    if (!end) return undefined;
    const endStation = stationByStop.get(end.stopId);
    if (endStation?.id === station.id && !end.isThisCall) return undefined;
    return endStation?.name ?? stopNames.get(end.stopId);
  };
  /** An added trip that leaves this station and comes back to end at it. */
  const isAddedLoop = (
    { addedTripEnd: end }: ArrivalPrediction,
    station: SchematicStationIndexEntry,
  ): boolean =>
    end !== undefined && !end.isThisCall && stationByStop.get(end.stopId)?.id === station.id;
  /** A loop whose sign is blank, says nothing, or repeats the name of the station it returns to. */
  const isUnsignedLoop = (
    terminal: TripTerminal | undefined,
    routeId: string | undefined,
  ): boolean => {
    if (!terminal || !closesPattern(terminal)) return false;
    const hub = stationByStop.get(terminal.stopId);
    return (
      isPlaceless(terminal, routeId) ||
      isUninformativeLoopSign(terminal.headsign!) ||
      (hub !== undefined && sameName(terminal.headsign!, hub.name))
    );
  };
  const staticRouteId = (routeId: string): string => {
    if (canonicalDepartureRouteIds.has(routeId)) return routeId;
    const canonical = opts.routeLineMap?.[routeId];
    if (canonical && canonicalDepartureRouteIds.has(canonical)) return canonical;
    return opts.staticRouteIdField === "short_name"
      ? (normalizeRouteId(routeId) ?? routeId)
      : routeId;
  };

  const getArrivalsForStations = (
    stations: readonly SchematicStationIndexEntry[],
  ): Effect.Effect<
    {
      readonly byStop: StationArrivals;
      readonly terminalsByRoute: ReadonlyMap<string, ReadonlyMap<string, TripTerminal>>;
      readonly directionsByRoute: ReadonlyMap<string, ReadonlyMap<string, number>>;
      readonly stopNames: ReadonlyMap<string, string>;
      readonly routeTerminals: ReadonlyMap<string, RouteTerminal>;
      readonly routeNumber: (routeId: string) => string | undefined;
      readonly staleStationIds: ReadonlySet<string>;
    },
    StationsError
  > =>
    Effect.gen(function* () {
      const tripArrivals = yield* getArrivals;
      const stationResults = yield* Effect.all(
        stations.map((station) => getStationArrivals(station)),
      );
      // A nested operator board owns its returned stops, including empty boards.
      // Bulk trip predictions must not reintroduce cancelled or removed calls.
      const authoritativeFeedsByStop = new Map<string, typeof stationDepartureFeeds>();
      stations.forEach((station, index) => {
        const mappedFeeds = feedsForStation(station).filter(
          (feed) => feed.responseMapping && !feed.addsToTripFeed,
        );
        for (const stopId of stationResults[index]?.byStop.keys() ?? []) {
          const existing = authoritativeFeedsByStop.get(stopId) ?? [];
          authoritativeFeedsByStop.set(stopId, [...existing, ...mappedFeeds]);
        }
      });
      // Where the operator lists what leaves a terminal, the bulk feed's calls there are arrivals
      // or second copies. An empty or failed board leaves them in place.
      const listedLinesByStop = new Map<string, Set<string>>();
      stations.forEach((station, index) => {
        const board = stationResults[index]?.byStop;
        const listed = feedsForStation(station)
          .flatMap((feed) =>
            feed.departurePlatformIds && !feed.addsToTripFeed
              ? requestedPlatformIds(feed, station)
              : [],
          )
          .flatMap((stopId) => board?.get(stopId) ?? [])
          .filter((prediction) => prediction.predictedTime > now())
          .map((prediction) => normalizeRouteId(prediction.routeId) ?? prediction.routeId);
        if (listed.length === 0) return;
        for (const stopId of cardStopIds(station))
          listedLinesByStop.set(
            stopId,
            new Set([...(listedLinesByStop.get(stopId) ?? []), ...listed]),
          );
      });
      // Read at the merge, so a trip the feed has just named replaces its row at once.
      const namedTripIds = boardsAddTrips
        ? new Set([
            ...(tripArrivals.namedTripIds ?? []),
            ...[...tripArrivals.byStop.values()].flat().map(({ tripId }) => tripId),
          ])
        : undefined;
      const feedCalls = new Map<string, ArrivalPrediction[]>();
      const stationByKerb = new Map<string, SchematicStationIndexEntry>();
      if (boardsAddTrips) {
        for (const call of [...tripArrivals.byStop.values()].flat())
          if (call.scheduleRelationship !== "SKIPPED")
            feedCalls.set(call.tripId, [...(feedCalls.get(call.tripId) ?? []), call]);
        for (const station of stations)
          for (const stopId of cardStopIds(station)) stationByKerb.set(stopId, station);
      }
      // A board may still list a train the trip feed has sent on, and a rider can still catch it.
      const outlastsFeed = (row: ArrivalPrediction, stopId: string): boolean => {
        const station = stationByKerb.get(stopId);
        const readAt = now();
        if (!station || row.predictedTime <= readAt) return false;
        const kerbs = cardStopIds(station);
        const { withdrawn } = tripArrivals;
        if (
          withdrawn?.has(row.tripId) ||
          kerbs.some((id) => withdrawn?.has(`${row.tripId}\u0000${id}`))
        )
          return false;
        const calls = feedCalls.get(row.tripId) ?? [];
        const here = calls.filter((call) => kerbs.includes(call.stopId ?? ""));
        if (
          here.some(
            (call) =>
              call.isDelayed ||
              call.predictedTime > readAt ||
              awaitsDeparture(call, station, readAt),
          )
        )
          return false;
        if (here.length === 0) return true;
        // A later stop the feed also puts in the past places the train beyond this station.
        const leftAt = Math.max(...here.map((call) => call.predictedTime));
        return !calls.some(
          (call) => !call.isDelayed && call.predictedTime > leftAt && call.predictedTime <= readAt,
        );
      };
      const byStop = new Map<string, ArrivalPrediction[]>();
      const staleStationIds = new Set<string>();
      if (tripArrivals.stale) {
        for (const station of stations) {
          const unread = tripArrivals.unreadFeeds;
          if (!unread || feedsCover(unread, cardStopIds(station))) staleStationIds.add(station.id);
        }
      }
      for (const station of stations)
        if (cardStopIds(station).some((stopId) => tripArrivals.unplacedStopIds?.has(stopId)))
          staleStationIds.add(station.id);
      stations.forEach((station, index) => {
        if (stationResults[index]?.stale) staleStationIds.add(station.id);
      });
      const unrouted = unknownRoutes(
        [...tripArrivals.byStop.values()]
          .flat()
          .filter(({ isRealtime, routeId }) => isRealtime && !isPartnerRoute(routeId)),
        isKnownRoute,
      );
      if (unrouted) {
        for (const station of stations) staleStationIds.add(station.id);
        logger.warn(`${opts.agencyId} live trips are mostly on unknown routes`, {
          agencyId: opts.agencyId,
          routeIds: unrouted.slice(0, 8),
        });
      }
      const keepPrediction = (routeId: string): boolean =>
        opts.predictionFilter ? opts.predictionFilter(routeId) : true;
      for (const result of [tripArrivals, ...stationResults]) {
        for (const [stopId, predictions] of result.byStop) {
          for (const prediction of predictions) {
            if (!keepPrediction(prediction.routeId)) continue;
            if (opts.isClosedDayCall?.(prediction)) continue;
            if (
              result !== tripArrivals &&
              namedTripIds?.has(prediction.tripId) &&
              !outlastsFeed(prediction, stopId)
            )
              continue;
            if (
              result === tripArrivals &&
              listedLinesByStop
                .get(stopId)
                ?.has(normalizeRouteId(prediction.routeId) ?? prediction.routeId)
            )
              continue;
            if (
              result === tripArrivals &&
              authoritativeFeedsByStop
                .get(stopId)
                ?.some(
                  (feed) =>
                    !feed.lineIds?.length ||
                    feed.lineIds.some((id) => routeIdsMatch(id, prediction.routeId)),
                )
            )
              continue;
            const values = byStop.get(stopId) ?? [];
            values.push(prediction);
            byStop.set(stopId, values);
          }
        }
      }
      // Without a current list of trips, a cancelled one could pass for scheduled, so none is added.
      const callsAt = opts.getScheduledStopTimes?.callsAt;
      const isUntrackedRoute = (id: string) =>
        timetableFeed !== undefined && (untrackedRouteIds?.has(id) ?? true);
      if (tripArrivals.cancellationsUnread) {
        for (const station of stations)
          if ((station.departureRouteIds ?? station.lines).some(isUntrackedRoute))
            staleStationIds.add(station.id);
      } else if (
        (timetableFeed || timetableRouteIds.size > 0) &&
        callsAt &&
        tripArrivals.namedTripIds
      ) {
        const timetabled = yield* untrackedTripCalls({
          named: tripArrivals.namedTripIds,
          listedThrough: tripArrivals.listedThrough,
          withdrawn: tripArrivals.withdrawn,
          tripNumberPattern: trainNotices?.tripNumberPattern,
          callsAt,
          routeIds: [
            ...new Set(stations.flatMap((entry) => entry.departureRouteIds ?? entry.lines)),
          ].filter((id) => timetableRouteIds.has(id) || isUntrackedRoute(id)),
          stopIds: new Set(stations.flatMap(cardStopIds)),
          now: now(),
        }).pipe(
          // The board keeps the feed's own departures, marked as incomplete.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logger.warn(`${opts.agencyId} timetable for untracked trips could not be read`, {
                agencyId: opts.agencyId,
                cause: String(cause),
              });
              for (const station of stations) staleStationIds.add(station.id);
              return [];
            }),
          ),
        );
        for (const call of timetabled)
          if (
            keepPrediction(call.routeId) &&
            !opts.isClosedDayCall?.(call) &&
            // A vehicle's next departure is already listed, though the feed doesn't name its trip.
            !byStop.get(call.stopId)?.some(({ tripId }) => tripId === call.tripId)
          )
            byStop.set(call.stopId, [...(byStop.get(call.stopId) ?? []), call]);
      }
      // Another source may have answered for a board whose trip feed failed.
      const isBlank = (station: SchematicStationIndexEntry) =>
        cardStopIds(station).every((stopId) => !byStop.get(stopId)?.length);
      const isUnread = (station: SchematicStationIndexEntry, index: number) =>
        tripArrivals.timetableFills === "all" ||
        (tripArrivals.timetableFills === "blank" && isBlank(station)) ||
        (listsOutageTimetable && stationResults[index]?.stale === true);
      const listsUnnamed =
        stopBoard && "untrackedTrips" in stopBoard && stopBoard.untrackedTrips === "timetable";
      const boardRouteIds =
        stopBoard && "untrackedTripRouteIds" in stopBoard
          ? stopBoard.untrackedTripRouteIds
          : undefined;
      const filled = listsUnnamed ? stations : stations.filter(isUnread);
      if (callsAt && filled.length > 0) {
        const calls = yield* callsAt(
          [...new Set(filled.flatMap((entry) => entry.departureRouteIds ?? entry.lines))].filter(
            (id) =>
              timetableRouteIds.has(id) ||
              ((untrackedRouteIds?.has(id) ?? true) && (boardRouteIds?.includes(id) ?? true)),
          ),
          new Set(filled.flatMap(cardStopIds)),
        ).pipe(
          // The board keeps its live times, marked as incomplete.
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              logger.warn(`${opts.agencyId} timetable for stop boards could not be read`, {
                agencyId: opts.agencyId,
                cause: String(cause),
              });
              for (const station of filled) staleStationIds.add(station.id);
              return [];
            }),
          ),
        );
        const withdrawn = new Set(
          [tripArrivals, ...stationResults].flatMap((read) => [...(read.withdrawn ?? [])]),
        );
        const unreadStops = new Set(stations.filter(isUnread).flatMap(cardStopIds));
        const readAt = now();
        // Passio's boards can leave out a bus still waiting to start its trip.
        const starts = new Set(
          stopBoard?.kind === "passio_boards"
            ? calls
                .filter(({ first }) => first)
                .map(({ tripId, stopId }) => `${tripId}\u0000${stopId}`)
            : [],
        );
        for (const call of unlistedCalls([...byStop.values()].flat(), calls, readAt, {
          mislabelsLaps: stopBoard?.kind === "passio_boards",
        })) {
          if (withdrawn.has(call.tripId) || withdrawn.has(`${call.tripId}\u0000${call.stopId}`))
            continue;
          // A stop that was read would still list a late bus.
          if (
            call.predictedTime <= readAt &&
            !unreadStops.has(call.stopId) &&
            !starts.has(`${call.tripId}\u0000${call.stopId}`)
          )
            continue;
          if (keepPrediction(call.routeId) && !opts.isClosedDayCall?.(call))
            byStop.set(call.stopId, [...(byStop.get(call.stopId) ?? []), call]);
        }
      }
      // The live source lists nothing and no timetable says whether that is right. A trip feed that
      // lists buses elsewhere is working, so its empty board stands.
      const listsNothing = (calls: StationArrivals) =>
        [...calls.values()].every((rows) => rows.length === 0);
      if (listsNothing(tripArrivals.byStop)) {
        const unknown = stations.filter(
          (station, index) => listsNothing(stationResults[index]!.byStop) && isBlank(station),
        );
        if (unknown.length > 0 && opts.timetableHasEnded?.())
          for (const station of unknown) staleStationIds.add(station.id);
      }
      const terminalsByRoute = new Map<string, ReadonlyMap<string, TripTerminal>>();
      const directionsByRoute = new Map<string, ReadonlyMap<string, number>>();
      const wantedStops = new Set(
        stations.flatMap((station) => [
          ...cardStopIds(station),
          station.id,
          station.schematicId ?? station.id,
        ]),
      );
      const unnamedEnds = new Set<string>();
      for (const [stopId, predictions] of byStop) {
        if (!wantedStops.has(stopId)) continue;
        for (const { addedTripEnd } of predictions)
          if (addedTripEnd && !stationByStop.has(addedTripEnd.stopId))
            unnamedEnds.add(addedTripEnd.stopId);
      }
      if (opts.getTripTerminals || opts.getDirectionsForTrips) {
        const tripsByRoute = new Map<string, Set<string>>();
        for (const [stopId, predictions] of byStop) {
          if (!wantedStops.has(stopId)) continue;
          for (const prediction of predictions) {
            const routeId = staticRouteId(prediction.routeId);
            if (!routeId) continue;
            const ids = tripsByRoute.get(routeId) ?? new Set<string>();
            const tripId = staticTripIdOf(prediction);
            if (prediction.pattern) ids.add(prediction.pattern.tripId);
            if (tripId !== undefined) ids.add(tripId);
            if (ids.size > 0) tripsByRoute.set(routeId, ids);
          }
        }
        const factsUnavailable = (cause: unknown) =>
          new StationsError({
            agencyId: opts.agencyId,
            message: "Static trip boarding facts unavailable",
            cause,
          });
        // A hub's routes read one by one can spend the whole request's query budget.
        if (opts.warmTripFacts)
          yield* opts
            .warmTripFacts(new Map([...tripsByRoute].map(([routeId, ids]) => [routeId, [...ids]])))
            .pipe(Effect.mapError(factsUnavailable));
        yield* Effect.forEach(
          [...tripsByRoute],
          ([routeId, ids]) =>
            // Sequential: direction lookups reuse the D1 rows terminals just loaded.
            Effect.all({
              terminals:
                opts.getTripTerminals?.(routeId, [...ids]) ??
                Effect.succeed(new Map<string, TripTerminal>()),
              directions:
                opts.getDirectionsForTrips?.(routeId, [...ids]) ??
                Effect.succeed(new Map<string, number>()),
            }).pipe(
              Effect.mapError(factsUnavailable),
              Effect.tap(({ terminals, directions }) =>
                Effect.sync(() => {
                  terminalsByRoute.set(routeId, terminals);
                  directionsByRoute.set(routeId, directions);
                }),
              ),
            ),
          { concurrency: 4 },
        );
      }
      const wholeRouteIds = new Set<string>();
      for (const [stopId, predictions] of byStop)
        if (wantedStops.has(stopId))
          for (const prediction of predictions)
            if (prediction.endsWithRoute) wholeRouteIds.add(staticRouteId(prediction.routeId));
      // A failed read leaves these rows as the vendor named them.
      const routeTerminals: ReadonlyMap<string, RouteTerminal> =
        wholeRouteIds.size > 0 && opts.getRouteTerminals
          ? yield* opts
              .getRouteTerminals([...wholeRouteIds])
              .pipe(Effect.orElseSucceed(() => new Map()))
          : new Map();
      for (const [routeId, terminal] of routeTerminals)
        if (endsUnnamed(terminal, normalizeRouteId(routeId))) unnamedEnds.add(terminal.stopId);
      for (const [routeId, terminals] of terminalsByRoute)
        for (const terminal of terminals.values())
          if (endsUnnamed(terminal, normalizeRouteId(routeId))) unnamedEnds.add(terminal.stopId);
      // A failed name read leaves rows unlabelled rather than failing the board.
      const stopNames: ReadonlyMap<string, string> =
        unnamedEnds.size > 0 && opts.getStopNames
          ? yield* opts.getStopNames([...unnamedEnds]).pipe(Effect.orElseSucceed(() => new Map()))
          : new Map();
      const routeNumber = yield* readSharedLineNumbers(opts, normalizeRouteId, now);
      return {
        byStop,
        terminalsByRoute,
        directionsByRoute,
        stopNames,
        routeTerminals,
        routeNumber,
        staleStationIds,
      };
    });

  // An agency can map hundreds of routes, and a board asks this of every station it lists.
  const feedRouteByLine = new Map<string, string>();
  for (const [feedRouteId, line] of Object.entries(opts.routeLineMap ?? {}))
    if (!feedRouteByLine.has(line)) feedRouteByLine.set(line, feedRouteId);
  const departureLines = (station: SchematicStationIndexEntry): readonly string[] => {
    const routes = station.departureRouteIds ?? station.lines;
    return [
      ...new Set(
        routes
          .filter((id) => opts.predictionFilter?.(feedRouteByLine.get(id) ?? id) ?? true)
          .map((id) => normalizeRouteId(id) ?? id),
      ),
    ];
  };
  const servesStation = (station: SchematicStationIndexEntry): boolean =>
    !opts.predictionFilter || departureLines(station).length > 0;

  type LineCard = {
    readonly lineId?: string;
    readonly name?: string;
    readonly takes?: (routeId: string) => boolean;
    /** Holds a named line's other routes, and is listed only when one is due. */
    readonly isRest?: boolean;
  };
  const lineCards = (station: SchematicStationIndexEntry): readonly LineCard[] => {
    const lines = opts.splitByLine ? departureLines(station) : [];
    if (lines.length === 0) return [{}];
    return lines.flatMap((lineId): LineCard[] => {
      const named = opts.namedRoutes?.get(lineId);
      if (!named) return [{ lineId }];
      return [
        ...[...new Set(named.values())].map((name) => ({
          lineId,
          name,
          takes: (routeId: string) => named.get(routeId) === name,
        })),
        { lineId, takes: (routeId: string) => !named.has(routeId), isRest: true },
      ];
    });
  };
  const attach = (
    station: SchematicStationIndexEntry,
    arrivalsByStop: StationArrivals,
    lat: number,
    lon: number,
    arrivalsStale: boolean,
    terminalsByRoute: ReadonlyMap<string, ReadonlyMap<string, TripTerminal>>,
    directionsByRoute: ReadonlyMap<string, ReadonlyMap<string, number>>,
    stopNames: ReadonlyMap<string, string>,
    routeTerminals: ReadonlyMap<string, RouteTerminal>,
    routeNumber: (routeId: string) => string | undefined,
    { lineId, name, takes }: LineCard,
  ): NearbyStationArrival => {
    // Static terminals decide boarding whenever a lookup is supplied, including
    // branches and short turns at intermediate schematic stations. Unknown
    // trips retain their feed direction. The schematic/sequence fallback below
    // serves sources without a static trip lookup.
    // A trip that ends at a line terminus is an arrival, never a departure:
    // no revenue track runs beyond it, so its platform predictions would
    // otherwise render as departures for a direction that does not leave.
    // Terminus detection rides the schematic sequences (first/last id), and
    // each trip's furthest stop sequence distinguishes an arrival into the
    // turnaround from a departure leaving it. Terminating arrivals never render
    // under the terminating direction; when a route turns around with no active
    // departing trips in the feed yet, they populate that valid direction.
    const terminusLines = lineId ? [lineId] : station.lines;
    const terminusConfigs = new Map<string, TerminusConfig>();
    for (const id of terminusLines) {
      const config = resolveTerminusConfig(
        station,
        id,
        opts.lineSequences,
        opts.stations,
        opts.directionLiterals,
        opts.routeType,
        opts.routeInterpretation,
      );
      if (config) {
        terminusConfigs.set(id, config);
      }
    }

    const tripFurthestSequence =
      terminusConfigs.size > 0
        ? furthestStopSequences(arrivalsByStop, (routeId) => {
            const normalizedRouteId = normalizeRouteId(routeId);
            return lineId ? routeIdsMatch(normalizedRouteId, lineId) : true;
          })
        : undefined;

    const getTerminusConfigForRoute = (routeId?: string): TerminusConfig | undefined => {
      if (terminusConfigs.size === 0) return undefined;
      if (lineId) return terminusConfigs.get(lineId);
      if (!routeId) return undefined;
      for (const [id, config] of terminusConfigs.entries()) {
        if (routeIdsMatch(routeId, id)) return config;
      }
      return undefined;
    };

    type DepartureBucket = {
      directionId: 0 | 1;
      label: string;
      generatedLabel?: GeneratedBearingLabel;
      directionName: string;
      lineId?: string;
      /** The buses' own number, when other numbers share the line. */
      routeNumber?: string;
      headsign?: string;
      times: number[];
      /** Times at least one tracked vehicle is due at. */
      trackedTimes: Set<number>;
      /** Those of them the source gives as live, which decides only how each is drawn. */
      liveTimes: Set<number>;
      hasDelayed?: true;
      /**
       * Every prediction in this bucket had its direction inferred rather than
       * read from the operator. Drives the headsign preference below.
       */
      directionInferred: boolean;
      headsignPreferred: boolean;
      /** Only a vendor's own direction number is known, so the direction names no terminal. */
      isUnplaced?: true;
      /** Where the trips go by the static schedule, for rows the feed leaves unnamed. */
      scheduledDestination?: string;
      /** The bare direction the trips' own signs state, when they name no place. */
      signedDirection?: string;
      /** Every trip in this bucket is an unsigned loop. */
      loops?: boolean;
    };
    const grouped = new Map<string, DepartureBucket>();
    const turnaroundArrivals = new Map<
      string,
      {
        readonly time: number;
        readonly isTimetabled?: boolean;
        readonly isLive: boolean;
        readonly isDelayed?: boolean;
        readonly routeNumber: string | undefined;
        /** The timetable says the trip ends here, so any listed row for the line outranks it. */
        readonly endsByTimetable?: true;
        /** Nothing says the trip ends here, so only another live row for the line outranks it. */
        readonly isAssumedArrival?: boolean;
        readonly listedDeparture?: true;
      }[]
    >();
    // Metros and trams turn back within minutes; a commuter train or bus may go out of service.
    const turnsBack = (routeId: string | undefined) =>
      opts.routeType === "subway" ||
      opts.routeType === "streetcar" ||
      opts.turnaroundLineIds?.some((line) => routeIdsMatch(routeId, line)) === true;

    const stopKeys = [
      ...cardStopIds(station),
      station.id,
      ...(station.schematicId ? [station.schematicId] : []),
    ];
    const seenPredictionKeys = new Set<string>();
    const listedTripTimes = new Map<string, number[]>();
    const isStillDue = (prediction: ArrivalPrediction, readAt: number) =>
      prediction.scheduleRelationship !== "SKIPPED" &&
      // A delayed call's time is when it was read, so a kept one ages out.
      (prediction.isDelayed
        ? readAt - prediction.predictedTime <= DELAYED_CALL_MAX_AGE_MS
        : prediction.predictedTime > readAt || awaitsDeparture(prediction, station, readAt));
    const rows = stopKeys
      .flatMap((stopKey) => arrivalsByStop.get(stopKey) ?? [])
      .sort((first, second) => first.predictedTime - second.predictedTime);
    const namedTripTimes = new Map<string, number[]>();
    const dueRows = rows.filter((row) => isStillDue(row, now()));
    const copies = timetabledCopies(dueRows);
    for (const { tripId, vehicleId, predictedTime } of dueRows)
      if (tripId && vehicleId)
        namedTripTimes.set(tripId, [...(namedTripTimes.get(tripId) ?? []), predictedTime]);
    // A row naming no vehicle is the same visit as one that does, whichever comes first.
    const stationPredictions = rows.filter((row) => {
      const { tripId, vehicleId, predictedTime } = row;
      if (copies.has(row)) return false;
      return (
        vehicleId ||
        !namedTripTimes.get(tripId)?.some((time) => Math.abs(predictedTime - time) < SAME_VISIT_MS)
      );
    });

    const terminalOf = (prediction: ArrivalPrediction) =>
      staticTripFact(terminalsByRoute.get(staticRouteId(prediction.routeId)), prediction);
    const terminating = terminatingPredictions(stationPredictions, terminalOf);

    for (const prediction of stationPredictions) {
      const predKey = `${prediction.tripId}:${prediction.predictedTime}:${prediction.stopSequence}`;
      if (seenPredictionKeys.has(predKey)) continue;
      seenPredictionKeys.add(predKey);

      const normalizedRouteId = normalizeRouteId(prediction.routeId);
      if (lineId) {
        if (!routeIdsMatch(normalizedRouteId, lineId)) continue;
      } else if (
        departureLines(station).length > 0 &&
        !departureLines(station).some((l) => routeIdsMatch(normalizedRouteId, l))
      ) {
        continue;
      }
      if (takes && !takes(prediction.routeId)) continue;
      if (!isStillDue(prediction, now())) continue;

      const targetRouteId = normalizedRouteId ?? prediction.routeId;
      if (terminating.has(prediction)) {
        if (turnsBack(targetRouteId) && getTerminusConfigForRoute(targetRouteId)) {
          const routeKey = lineId ?? targetRouteId;
          const times = turnaroundArrivals.get(routeKey) ?? [];
          times.push({
            time: prediction.predictedTime,
            isTimetabled: prediction.isTimetabled,
            isLive: isDrawnLive(prediction),
            isDelayed: prediction.isDelayed,
            routeNumber: routeNumber(prediction.routeId),
            endsByTimetable: true,
          });
          turnaroundArrivals.set(routeKey, times);
        }
        continue;
      }
      const terminal = prediction.isOnwardTripUnknown ? undefined : terminalOf(prediction);
      const inferenceMode =
        (targetRouteId
          ? opts.routeInterpretation?.directionInference?.routeOverrides?.[targetRouteId]
          : undefined) ?? opts.routeInterpretation?.directionInference?.default;
      const invertNorthSouth = targetRouteId
        ? isNorthSouthDirectionIdsInverted(targetRouteId, opts.routeInterpretation)
        : false;

      // Direction vocabulary resolves via resolveStationDirection (agency directionLiterals
      // override canonical label per word, falling back to routeType direction defaults).
      const rawDirection = prediction.rawEntityId?.split("|").at(-1)?.trim().toLowerCase();
      const joinedDirection = staticTripFact(
        directionsByRoute.get(staticRouteId(prediction.routeId)),
        prediction,
      );
      let { directionId, label, generatedLabel, stated } = resolveStationDirection(
        rawDirection,
        joinedDirection ?? prediction.directionId,
        opts.directionLiterals,
        opts.routeType,
        inferenceMode,
        invertNorthSouth,
      );

      // The number is no direction, so a word drawn from it would be a guess.
      const isUnplaced =
        joinedDirection === undefined &&
        isVendorDirectionCode(prediction.directionId) &&
        !statesDirection(rawDirection);
      if (isUnplaced) {
        label = "";
        generatedLabel = undefined;
        stated = false;
      }

      const terminus = getTerminusConfigForRoute(normalizedRouteId ?? prediction.routeId);
      const furthestStopSequence = tripFurthestSequence?.get(prediction.tripId);
      const hasSequenceEvidence =
        prediction.stopSequence > 0 ||
        prediction.statedZeroSequence === true ||
        furthestStopSequence !== undefined;
      const tripEndsAtStation =
        furthestStopSequence !== undefined && furthestStopSequence <= prediction.stopSequence;
      const isAmbiguousTerminusDeparture =
        terminus !== undefined &&
        tripEndsAtStation &&
        directionId === terminus.departingDirectionId;
      // Without per-trip sequence evidence, topology plus direction is the
      // only available terminal signal. Never let a sequence-less platform
      // feed's zero sentinel masquerade as a one-stop trip; treat its
      // terminating-direction prediction as an arrival and preserve the
      // existing turnaround fallback if no departure is present.
      const sequenceLessTerminatingArrival =
        terminus !== undefined &&
        !hasSequenceEvidence &&
        directionId === terminus.terminatingDirectionId;
      if (
        // Gate on the resolved fact for this trip, not on whether a lookup
        // was injected. Presence of the callback says nothing about whether
        // it answered: an unseeded table returns nothing, and gating on
        // presence would disable this handling agency-wide and re-render a
        // terminating arrival as a departure to its own terminal.
        prediction.directionAuthoritative !== true &&
        prediction.isTerminalCall === undefined &&
        terminal === undefined &&
        joinedDirection === undefined &&
        terminus &&
        ((tripEndsAtStation && !isAmbiguousTerminusDeparture) || sequenceLessTerminatingArrival)
      ) {
        // Terminating arrival at a line terminus: trains/buses arrive and turn around.
        // Never render this under the terminating direction (e.g. Northbound at Finch).
        // Stash for turnaround fallback if no departing trips exist in the feed.
        const routeKey = lineId ?? normalizedRouteId ?? prediction.routeId ?? "default";
        const times = turnaroundArrivals.get(routeKey) ?? [];
        times.push({
          time: prediction.predictedTime,
          isTimetabled: prediction.isTimetabled,
          isLive: isDrawnLive(prediction),
          isDelayed: prediction.isDelayed,
          routeNumber: routeNumber(prediction.routeId),
          isAssumedArrival: prediction.stopSequence === 0 && prediction.statedZeroSequence !== true,
          listedDeparture: prediction.listedDeparture,
        });
        turnaroundArrivals.set(routeKey, times);
        continue;
      }

      // At a line terminus, an outgoing departure can only depart into the line
      // in the valid departing direction.
      if (
        // Gate on the resolved fact for this trip, not on whether a lookup
        // was injected. Presence of the callback says nothing about whether
        // it answered: an unseeded table returns nothing, and gating on
        // presence would disable this handling agency-wide and re-render a
        // terminating arrival as a departure to its own terminal.
        prediction.directionAuthoritative !== true &&
        prediction.isTerminalCall === undefined &&
        terminal === undefined &&
        joinedDirection === undefined &&
        terminus &&
        !tripEndsAtStation
      ) {
        directionId = terminus.departingDirectionId;
        label = terminus.departingLabel;
        generatedLabel = terminus.departingGeneratedLabel;
        stated = true;
      }

      // One visit across several kerbs lists once; a circuit's later pass stays.
      if (prediction.tripId) {
        const visitor = `${prediction.tripId}\u0000${prediction.vehicleId ?? ""}`;
        const listed = listedTripTimes.get(visitor) ?? [];
        if (listed.some((time) => prediction.predictedTime - time < SAME_VISIT_MS)) continue;
        listedTripTimes.set(visitor, [...listed, prediction.predictedTime]);
      }

      const predLineId =
        lineId ??
        station.lines.find((l) => routeIdsMatch(normalizedRouteId, l)) ??
        normalizedRouteId ??
        (station.lines.length === 1 ? station.lines[0] : undefined);

      // Trips sharing a service direction can head to different terminals
      // (both Lakeshore legs read northbound leaving Union). Bucket by
      // headsign so they never merge; labels stay plain unless buckets
      // actually collide.
      const sign = prediction.isHeadsignFallback && terminal ? undefined : prediction.headsign;
      const isSignedByRoute = sign !== undefined && isTripLabel(sign, routeNamesFor(targetRouteId));
      const liveDirection = bareDirection(sign ?? "");
      const headsign =
        sign && !isSignedByRoute && !liveDirection ? destinationName(sign) : undefined;
      const isKnownLoop =
        isUnsignedLoop(terminal, targetRouteId) ||
        rawDirection === "loop" ||
        (!terminal &&
          (isAddedLoop(prediction, station) ||
            ((prediction.runsWholeLine === true || isSignedByRoute) &&
              predLineId !== undefined &&
              opts.ringLineIds?.has(predLineId) === true)));
      const sharedEnd =
        headsign || label || terminal || isKnownLoop || prediction.isOnwardTripUnknown
          ? {}
          : sharedEndFor(
              prediction,
              terminalsByRoute.get(staticRouteId(prediction.routeId)),
              routeTerminals.get(staticRouteId(prediction.routeId)),
              station,
              targetRouteId,
              stopNames,
            );
      const loops = isKnownLoop || sharedEnd.loops === true;
      // A rail trip can end beyond the simplified drawing or turn short.
      const scheduledDestination =
        headsign || (label && opts.routeType !== "rail")
          ? undefined
          : (scheduledDestinationFor(terminal, station, targetRouteId, !label, stopNames) ??
            // Naming this station says the trip ends here, which is all that is known of the bus.
            (prediction.isOnwardTripUnknown
              ? station.name
              : terminal
                ? undefined
                : (addedDestinationFor(prediction, station, stopNames) ?? sharedEnd.destination)));
      const signedDirection =
        headsign || label || scheduledDestination || loops
          ? ""
          : liveDirection ||
            scheduledHeadsignDirection(terminal?.headsign, targetRouteId, terminal?.routeShortName);
      const number = routeNumber(prediction.routeId);
      const key = JSON.stringify([
        predLineId,
        number,
        directionId,
        label,
        headsign ?? scheduledDestination ?? signedDirection,
      ]);
      const group = grouped.get(key) ?? {
        directionId,
        label,
        ...(generatedLabel ? { generatedLabel } : {}),
        directionName: label,
        lineId: predLineId,
        routeNumber: number,
        headsign,
        times: [],
        trackedTimes: new Set(),
        liveTimes: new Set(),
        directionInferred: prediction.directionInferred === true,
        headsignPreferred: prediction.headsignPreferred === true || !stated,
        ...(isUnplaced && !stated ? { isUnplaced: true as const } : {}),
        ...(scheduledDestination ? { scheduledDestination } : {}),
        ...(signedDirection ? { signedDirection } : {}),
        loops: true,
      };
      group.loops &&= loops;
      if (prediction.isDelayed) group.hasDelayed = true;
      else {
        group.times.push(prediction.predictedTime);
        if (!prediction.isTimetabled) group.trackedTimes.add(prediction.predictedTime);
        if (isDrawnLive(prediction)) group.liveTimes.add(prediction.predictedTime);
      }
      grouped.set(key, group);
    }

    // Turnaround fallback: if a route terminates and turns around, but no active departing
    // trips are present in the feed yet, the terminating arrivals become the departures in
    // the valid departing direction so departures are not lost.
    for (const [id, terminus] of terminusConfigs.entries()) {
      const listed = [...grouped.values()].filter(
        (group) => !group.lineId || routeIdsMatch(group.lineId, id),
      );
      const departures = listed.filter(
        (group) => group.directionId === terminus.departingDirectionId,
      );
      const hasTracked = departures.some(
        (group) => group.trackedTimes.size > 0 || group.hasDelayed === true,
      );
      if (!hasTracked) {
        const routeKey = lineId ?? id;
        const times = turnaroundArrivals.get(routeKey);
        for (const turnaround of times ?? []) {
          const { time, isTimetabled, routeNumber: number, endsByTimetable } = turnaround;
          if (endsByTimetable && listed.length > 0) continue;
          // A timetable arrival is no departure, unless Core dashed a departure the source listed.
          const isListedArrival = !isTimetabled || turnaround.listedDeparture;
          if (departures.length > 0 && !(isListedArrival && turnaround.isAssumedArrival)) continue;
          const key = JSON.stringify([
            id,
            number,
            terminus.departingDirectionId,
            terminus.departingLabel,
            "",
          ]);
          const group = grouped.get(key) ?? {
            directionId: terminus.departingDirectionId,
            label: terminus.departingLabel,
            ...(terminus.departingGeneratedLabel
              ? { generatedLabel: terminus.departingGeneratedLabel }
              : {}),
            directionName: terminus.departingLabel,
            lineId: id,
            routeNumber: number,
            times: [],
            trackedTimes: new Set(),
            liveTimes: new Set(),
            // Turnaround buckets reuse schematic topology, which *did* establish
            // the direction, so this is a real direction and not an inference.
            directionInferred: false,
            headsignPreferred: false,
          };
          // A delayed arrival has no time to hand to the departure.
          if (turnaround.isDelayed) group.hasDelayed = true;
          else {
            group.times.push(time);
            if (!isTimetabled) group.trackedTimes.add(time);
            if (turnaround.isLive) group.liveTimes.add(time);
          }
          grouped.set(key, group);
        }
      }
    }
    // Numbers already tell shared-line rows apart, so only differing destinations collide.
    const familyDestinations = new Map<string, Set<string>>();
    for (const group of grouped.values()) {
      const family = `${group.lineId ?? ""}:${group.directionId}:${group.label}`;
      const destinations = familyDestinations.get(family) ?? new Set();
      destinations.add(group.headsign ?? group.scheduledDestination ?? group.signedDirection ?? "");
      familyDestinations.set(family, destinations);
    }

    const isTransfer = !lineId && departureLines(station).length > 1;

    const directionRank = (directionName: string): number => {
      const lower = directionName.toLowerCase();
      if (lower.includes("north")) return 0;
      if (lower.includes("south")) return 1;
      if (lower.includes("west")) return 2;
      if (lower.includes("east")) return 3;
      if (lower.includes("outbound")) return 4;
      if (lower.includes("inbound")) return 5;
      return 6;
    };

    const arrivals: NearbyStationArrivalGroup[] = [...grouped.values()]
      .map((group) => {
        const isPastTimetable = (time: number) => time <= now() && !group.trackedTimes.has(time);
        // Only the newest timetable time already past is kept, so the next trips stay on the board.
        const lastPast = Math.max(...group.times.filter(isPastTimetable));
        const times = listedDepartureTimes(
          group.times.filter((time) => !isPastTimetable(time) || time === lastPast),
          group.trackedTimes,
          3,
        );
        const collides =
          (familyDestinations.get(`${group.lineId ?? ""}:${group.directionId}:${group.label}`)
            ?.size ?? 0) > 1;
        // A named destination replaces the direction word outright. Rail
        // headsigns are useful even when they do not split a direction; other
        // modes use them only to distinguish colliding direction buckets.
        //
        // The third case is the one that is not about splitting buckets at all.
        // When the feed published no direction and the adapter inferred
        // `directionId` from other evidence, the direction word on screen is
        // *our* claim, not the operator's — so the operator's own headsign
        // outranks it. Absent `directionInferred` (every GTFS-RT feed) this
        // reduces to `routeType === "rail" || collides`, which is the
        // pre-existing rule unchanged.
        const terminal = station.directionTermini?.[group.label.toLowerCase()];
        const railDestination =
          opts.routeType === "rail" && !group.isUnplaced
            ? railTerminalForDirection(
                group.lineId ?? lineId,
                group.directionId,
                opts.lineSequences,
                opts.stations,
              )
            : undefined;
        const liveDestination =
          opts.routeType === "rail" ||
          collides ||
          group.directionInferred ||
          group.headsignPreferred
            ? group.headsign
            : undefined;
        const destination =
          liveDestination ?? group.scheduledDestination ?? terminal ?? railDestination;
        const isLoop = !destination && !group.label && group.loops === true;
        // The sign's word goes through the agency's own direction names, as a live one does.
        const signed =
          !destination && group.signedDirection
            ? resolveStationDirection(
                group.signedDirection.toLowerCase(),
                group.directionId,
                opts.directionLiterals,
                opts.routeType,
              )
            : undefined;
        const generatedLabel = signed?.generatedLabel ?? group.generatedLabel;
        const isTerminalDeparture =
          getTerminusConfigForRoute(group.lineId)?.departingDirectionId === group.directionId;
        return {
          directionId: group.directionId,
          label: destination
            ? `→ ${destination}`
            : isLoop
              ? generatedDirectionLabelText("loop")
              : signed?.label || group.signedDirection || group.label,
          ...(!destination && generatedLabel ? { generatedLabel } : {}),
          ...(isLoop ? { isLoop } : {}),
          times,
          hasDelayed: group.hasDelayed,
          timetabledTimes: dashedTimes(times, group.liveTimes),
          directionName: group.directionName,
          lineId: group.lineId,
          routeNumber: group.routeNumber,
          needsLineBadge:
            terminal !== undefined || isTerminalDeparture || group.routeNumber !== undefined,
        };
      })
      .filter(hasDepartures)
      .sort((a, b) => {
        if (isTransfer) {
          if (a.lineId && b.lineId && a.lineId !== b.lineId) {
            return a.lineId.localeCompare(b.lineId, undefined, { numeric: true });
          }
          const rankA = directionRank(a.directionName);
          const rankB = directionRank(b.directionName);
          if (rankA !== rankB) return rankA - rankB;
        }
        return (a.times[0] ?? Infinity) - (b.times[0] ?? Infinity);
      })
      .map((group) => ({
        directionId: group.directionId,
        label: group.label,
        ...(group.generatedLabel ? { generatedLabel: group.generatedLabel } : {}),
        ...(group.isLoop ? { isLoop: true } : {}),
        times: group.times,
        ...(group.hasDelayed ? { hasDelayed: true as const } : {}),
        ...(group.timetabledTimes.length > 0 ? { timetabledTimes: group.timetabledTimes } : {}),
        ...(group.lineId &&
        (isTransfer || group.needsLineBadge || opts.predictionFilter !== undefined)
          ? { lineId: group.lineId }
          : {}),
        ...(group.routeNumber ? { routeNumber: group.routeNumber } : {}),
      }));
    const distanceMeters = calculateHaversineMeters(lat, lon, station.lat, station.lon);
    return {
      id: lineId && opts.splitByLine ? `${station.id}:${lineId}` : station.id,
      stationName: station.name,
      lineIds: lineId ? [lineId] : departureLines(station),
      lineName: lineId ? (name ?? lineNameFor(lineId, opts.lineMetadata)) : undefined,
      agencyId: opts.agencyId,
      routeType: opts.routeType,
      lat: station.lat,
      lon: station.lon,
      distanceMeters,
      walkingMinutes: calculateWalkingMinutes(distanceMeters),
      arrivals,
      arrivalsStale: arrivalsStale ? true : undefined,
      // Dropped or never-predicted trips still run, so the card says only tracked
      // departures appear.
      ...(hidesRunningTrips || opts.livePredictions === false
        ? { livePredictionsOnly: true as const }
        : {}),
    };
  };

  const nearby = (lat: number, lon: number, radiusMeters: number) => {
    const stations = opts.stations
      .filter(servesStation)
      .map((station) => ({
        station,
        distance: calculateHaversineMeters(lat, lon, station.lat, station.lon),
      }))
      .filter(({ distance }) => distance <= radiusMeters)
      .sort((a, b) => a.distance - b.distance)
      .map(({ station }) => station);

    return getArrivalsForStations(stations).pipe(
      Effect.map(
        ({
          byStop,
          terminalsByRoute,
          directionsByRoute,
          stopNames,
          routeTerminals,
          routeNumber,
          staleStationIds,
        }) =>
          stations.flatMap((station) =>
            lineCards(station).flatMap((card) => {
              const listed = attach(
                station,
                byStop,
                lat,
                lon,
                staleStationIds.has(station.id),
                terminalsByRoute,
                directionsByRoute,
                stopNames,
                routeTerminals,
                routeNumber,
                card,
              );
              return card.isRest && listed.arrivals.length === 0 ? [] : [listed];
            }),
          ),
      ),
    );
  };

  return {
    fetchNearby: ({ lat, lon, radiusMeters }) => nearby(lat, lon, radiusMeters),
    fetchSaved: ({ stationNames, lat, lon }) => {
      const wanted = new Set(stationNames.map((name) => name.trim().toLowerCase()));
      const stations = opts.stations.filter(
        (station) => servesStation(station) && wanted.has(station.name.trim().toLowerCase()),
      );
      const refLat = lat ?? opts.stations[0]?.lat ?? 0;
      const refLon = lon ?? opts.stations[0]?.lon ?? 0;
      return getArrivalsForStations(stations).pipe(
        Effect.map(
          ({
            byStop,
            terminalsByRoute,
            directionsByRoute,
            stopNames,
            routeTerminals,
            routeNumber,
            staleStationIds,
          }) =>
            stations
              .flatMap((station) =>
                lineCards(station).flatMap((card) => {
                  const listed = attach(
                    station,
                    byStop,
                    refLat,
                    refLon,
                    staleStationIds.has(station.id),
                    terminalsByRoute,
                    directionsByRoute,
                    stopNames,
                    routeTerminals,
                    routeNumber,
                    card,
                  );
                  return card.isRest && listed.arrivals.length === 0 ? [] : [listed];
                }),
              )
              .sort((a, b) => a.distanceMeters - b.distanceMeters),
        ),
      );
    },
    fetchByIds: ({ stationIds, lat, lon }) => {
      // Callers pass map identity (schematic id, what the popover holds)
      // or card identity (index id, what panel cards hold after stripping
      // the `:lineId` split suffix). Both namespaces are unique per
      // agency, so match either side and answer with the index-keyed card
      // (all line splits when the manifest opts in). Unknown ids are a
      // legitimate empty, never an error.
      const wanted = new Set(stationIds.map((id) => id.trim()).filter((id) => id.length > 0));
      const stations = opts.stations.filter(
        (station) =>
          servesStation(station) &&
          (wanted.has((station.schematicId ?? station.id).trim()) || wanted.has(station.id.trim())),
      );
      const refLat = lat ?? opts.stations[0]?.lat ?? 0;
      const refLon = lon ?? opts.stations[0]?.lon ?? 0;
      return getArrivalsForStations(stations).pipe(
        Effect.map(
          ({
            byStop,
            terminalsByRoute,
            directionsByRoute,
            stopNames,
            routeTerminals,
            routeNumber,
            staleStationIds,
          }) =>
            stations
              .flatMap((station) =>
                lineCards(station).flatMap((card) => {
                  const listed = attach(
                    station,
                    byStop,
                    refLat,
                    refLon,
                    staleStationIds.has(station.id),
                    terminalsByRoute,
                    directionsByRoute,
                    stopNames,
                    routeTerminals,
                    routeNumber,
                    card,
                  );
                  return card.isRest && listed.arrivals.length === 0 ? [] : [listed];
                }),
              )
              .sort((a, b) => a.distanceMeters - b.distanceMeters),
        ),
      );
    },
  };
}
