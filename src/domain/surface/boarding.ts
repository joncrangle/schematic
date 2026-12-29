import type * as Effect from "effect/Effect";
import type { ArrivalPrediction } from "./types";

/** The final scheduled call of a static GTFS trip. */
export interface TripTerminal {
  readonly stopId: string;
  readonly stopSequence: number;
  /** The seeded direction group, read with the terminal at no extra query cost. */
  readonly directionId?: number;
  /** The destination the trip's sign states in the static feed, when it states one. */
  readonly headsign?: string;
  /** The public number of the trip's own route, which its sign may open with. */
  readonly routeShortName?: string;
  /** First and last stops of the direction's canonical pattern, which show whether it loops. */
  readonly patternEnds?: readonly [first: string, last: string];
  /** The trip ends with its direction's canonical pattern, which calls at that stop only then. */
  readonly isOnlyCallThere?: true;
}

export type TripTerminalLookup = (
  routeId: string,
  tripIds: readonly string[],
) => Effect.Effect<ReadonlyMap<string, TripTerminal>, unknown>;

/** Reads many routes' trips together, so the per-route lookups that follow answer from memory. */
export type TripFactsWarmer = (
  tripIdsByRoute: ReadonlyMap<string, readonly string[]>,
) => Effect.Effect<void, unknown>;

/** The one end every published trip of a route shares. */
export interface RouteTerminal extends TripTerminal {
  /** How often the route calls at its last stop, so a call there may not be the last. */
  readonly callsAtEnd: number;
  /** The route comes back to about where it began, though its last listed stop is another. */
  readonly isCircuit: boolean;
}
/** Leaves out routes whose trips end at different stops or run in more than one direction. */
export type RouteTerminalLookup = (
  routeIds: readonly string[],
) => Effect.Effect<ReadonlyMap<string, RouteTerminal>, unknown>;

export type TripDirectionLookup = (
  routeId: string,
  tripIds: readonly string[],
) => Effect.Effect<ReadonlyMap<string, number>, unknown>;

/** Static route identity for a trip whose realtime descriptor omits its route. */
export interface TripRoute {
  readonly routeId: string;
  readonly directionId: number;
  /** Outranks the feed's own `route_id`, for a feed declaring `routeIdSource: "trip"`. */
  readonly replacesFeedRoute?: true;
}
export type TripRouteLookup = (
  tripIds: readonly string[],
  /** Answer from the bundled trip index alone, for a refinement not worth a D1 read. */
  options?: { readonly indexedOnly?: boolean },
) => Effect.Effect<ReadonlyMap<string, TripRoute>, unknown>;

/** The static trip to read a prediction's facts from; a joined feed's own ID may name another trip. */
export function staticTripIdOf(
  prediction: Pick<ArrivalPrediction, "tripId" | "staticTripId">,
): string | undefined {
  return prediction.staticTripId === undefined
    ? prediction.tripId
    : (prediction.staticTripId ?? undefined);
}
/** What a trip lookup knows about a prediction's static trip. */
export function staticTripFact<V>(
  facts: ReadonlyMap<string, V> | undefined,
  prediction: Pick<ArrivalPrediction, "tripId" | "staticTripId">,
): V | undefined {
  const tripId = staticTripIdOf(prediction);
  return tripId === undefined ? undefined : facts?.get(tripId);
}

/** A vendor call that names its trip only by vehicle block and first scheduled departure. */
export interface BlockTripRequest {
  readonly routeId: string;
  readonly blockId: string;
  /** Seconds after the service day's start, as `stop_times.txt` counts them. */
  readonly startSeconds: number;
  /** Service date as `yyyyMMdd`. */
  readonly serviceDate: string;
  /** Reads the weekly pattern alone, for a trip whose date the calendar removed. */
  readonly ignoreCalendarRemovals?: true;
}
export interface BlockTrip {
  readonly tripId: string;
  readonly directionId: number;
}
/** Answers only calls matching exactly one trip in service that day, keyed by `blockTripKey`. */
export type BlockTripLookup = (
  requests: readonly BlockTripRequest[],
) => Effect.Effect<ReadonlyMap<string, BlockTrip>, unknown>;
/** One trip of a vehicle block, with where and when it first departs. */
export interface BlockRun {
  readonly tripId: string;
  readonly routeId: string;
  readonly directionId: number;
  /** Seconds after the service day's start, as `stop_times.txt` counts them. */
  readonly startSeconds: number;
  readonly firstStopId: string;
}
/** A trip and the one its vehicle runs next, if any. */
export interface BlockRunPair {
  readonly own: BlockRun;
  readonly lastStopId: string;
  readonly next?: BlockRun;
}
/** Keyed by trip ID. Each request names the trip's static route, which keeps the read indexed. */
export type BlockRunLookup = (
  routeByTrip: ReadonlyMap<string, string>,
) => Effect.Effect<ReadonlyMap<string, BlockRunPair>, unknown>;
export function blockTripKey(request: BlockTripRequest): string {
  return JSON.stringify([
    request.routeId,
    request.blockId,
    request.startSeconds,
    request.serviceDate,
  ]);
}

/**
 * Unknown trips stay visible. A canonical route shape cannot prove their end.
 *
 * The terminal is compared against the prediction's own stop, never against a
 * station's wider set of stops. A station groups its platforms under one
 * parent, so matching any platform in that group would silence a through
 * vehicle standing at a sibling platform the rider can still board.
 */
export function isTerminatingPrediction(
  prediction: ArrivalPrediction,
  terminal: TripTerminal | undefined,
): boolean {
  if (prediction.isOnwardTripUnknown) return false;
  if (prediction.isTerminalCall !== undefined) return prediction.isTerminalCall;
  if (prediction.departureConfirmed === true) return false;
  if (!terminal || terminal.stopId !== prediction.stopId) return false;
  // A loop may call at its terminal before its final lap. Feeds without
  // sequences still identify the terminal call by stop id.
  const hasNoSequence = prediction.stopSequence <= 0 && prediction.statedZeroSequence !== true;
  if (hasNoSequence || prediction.stopSequence >= terminal.stopSequence) return true;
  // A detour that drops stops renumbers the rest, so the final call's number falls short.
  return terminal.isOnlyCallThere === true && prediction.isLastListedCall === true;
}

/**
 * Every prediction that ends its trip here. A detoured trip can be listed twice under one trip
 * ID, once with renumbered calls, so a copy timed exactly as the final call is that same call.
 */
export function terminatingPredictions(
  predictions: readonly ArrivalPrediction[],
  terminalOf: (prediction: ArrivalPrediction) => TripTerminal | undefined,
): ReadonlySet<ArrivalPrediction> {
  const callKey = ({ tripId, stopId, predictedTime }: ArrivalPrediction) =>
    JSON.stringify([tripId, stopId, predictedTime]);
  const ending = new Set(
    predictions.filter((prediction) => isTerminatingPrediction(prediction, terminalOf(prediction))),
  );
  const endingCalls = new Set([...ending].map(callKey));
  for (const prediction of predictions) {
    if (prediction.departureConfirmed || prediction.isTerminalCall === false) continue;
    if (endingCalls.has(callKey(prediction))) ending.add(prediction);
  }
  return ending;
}

/** Seeded membership used to scope shared upstream alert selectors. */
export interface SourceAgencyScope {
  /** Absent when the manifest selects no source operator. */
  readonly agencyIds?: ReadonlySet<string>;
  /** Raw route IDs; when present, no other route's selector survives. */
  readonly includedRouteIds?: ReadonlySet<string>;
  readonly excludedRouteIds?: ReadonlySet<string>;
  readonly directionsByRoute?: ReadonlyMap<string, number>;
  readonly routesByShortName?: ReadonlyMap<string, readonly string[]>;
  readonly stopsByCode?: ReadonlyMap<string, readonly string[]>;
  readonly routeIds: ReadonlySet<string>;
  readonly stopIds: ReadonlySet<string>;
  /** Raw route IDs a selector may use for routes filed here by short name. */
  readonly routeIdClaims?: import("./seededRouteIds").RouteIdClaims;
}
export type SourceAgencyScopeLookup = () => Effect.Effect<
  Omit<SourceAgencyScope, "agencyIds" | "includedRouteIds" | "excludedRouteIds">,
  unknown
>;

/** Names of seeded stops, for trip ends no station covers. */
export type StopNameLookup = (
  stopIds: readonly string[],
) => Effect.Effect<ReadonlyMap<string, string>, unknown>;

/** Published short name of every seeded route, by route ID. */
export type RouteNameLookup = () => Effect.Effect<ReadonlyMap<string, string>, unknown>;

/** Every stop id the agency has seeded. */
export type NetworkStopLookup = () => Effect.Effect<readonly string[], unknown>;
