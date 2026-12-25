import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RouteInterpretationConfig } from "~/agencies/types";
import type { StaticSnapshot } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import type { RealtimeFetchOptions } from "~/domain/surface/realtimeSource";
import { parseNextBusPredictions, parseNextBusVehicles } from "~/domain/nextbus/parseRealtime";
import { classifyNextBusInBandError } from "~/domain/nextbus/parseRouteConfig";
import { fetchDecodedFeeds } from "./fetchDecodedFeeds";

const NEXTBUS_QUERY_CONCURRENCY = 8;
/** Above the most route and stop pairs one Nearby read was seen to need. */
const MAX_UNTIMED_QUERIES = 20;
/** How far two sources' times for one vehicle's same call may differ. */
const SAME_CALL_MS = 10 * 60_000;

export interface NextBusRealtimeSnapshot {
  readonly arrivals: readonly ArrivalPrediction[];
  readonly vehicles: readonly LiveVehiclePosition[];
  readonly arrivalsAvailable: boolean;
  readonly vehiclesAvailable: boolean;
}

export interface NextBusRealtimeOptions {
  readonly agencyId: string;
  readonly feeds: readonly RealtimeFeedConfig[];
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  readonly routeInterpretation?: RouteInterpretationConfig;
  readonly topology: StaticSnapshot;
  readonly fetchOptions?: RealtimeFetchOptions;
  readonly includeArrivals: boolean;
  readonly includeVehicles: boolean;
}

type NextBusJsonRequestResult<T> = {
  readonly usable: readonly T[];
  readonly firstError?: Error;
};

function nextBusUrl(
  baseUrl: string,
  command: string,
  params: Readonly<Record<string, string>>,
): string {
  const url = new URL(baseUrl);
  url.searchParams.set("command", command);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

function fetchNextBusJson<T>(
  feeds: readonly RealtimeFeedConfig[],
  command: string,
  params: Readonly<Record<string, string>>,
  decode: (payload: unknown) => T,
  options: Pick<NextBusRealtimeOptions, "fetch" | "getSecret" | "devProxyOrigin">,
): Effect.Effect<NextBusJsonRequestResult<T>, never> {
  return fetchDecodedFeeds(
    feeds.map((feed) => ({
      url: nextBusUrl(feed.url, command, params),
      auth: feed.auth,
      devProxyPrefix: feed.devProxyPrefix,
      format: feed.format,
      decode: (bytes: Uint8Array) =>
        Effect.try({
          try: () => decode(JSON.parse(new TextDecoder().decode(bytes)) as unknown),
          catch: (cause) => cause,
        }),
      mapError: (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
    })),
    {
      fetch: options.fetch,
      getSecret: options.getSecret,
      devProxyOrigin: options.devProxyOrigin,
    },
  );
}

type NextBusFeed = Extract<RealtimeFeedConfig, { kind: "nextbus" }>;

/** Every publisher tag for one of our IDs: two stop tags can share a stop. */
const tagsFor = (map: Readonly<Record<string, string>> | undefined, id: string) =>
  map ? Object.keys(map).filter((tag) => map[tag] === id) : [id];

/** The publisher's names for one of our route and stop pairs, if it knows both. */
function predictionParams(
  feed: NextBusFeed,
  routeId: string,
  stopId: string,
): readonly Readonly<Record<string, string>>[] {
  return tagsFor(feed.routeMap, routeId).flatMap((route) =>
    tagsFor(feed.stopMap, stopId).map((stop) => ({
      ...(feed.stopMap ? { s: stop } : { stopId: stop }),
      r: route,
    })),
  );
}

interface PredictionQuery {
  readonly stopId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly routes: readonly { readonly routeId: string; readonly routeTags?: readonly string[] }[];
}

/**
 * The requests that cover these route and stop pairs. `stopId` alone answers for every route at the
 * stop, so a stop with several routes costs one request. A stop tag needs its route.
 */
function predictionQueries(
  feed: NextBusFeed,
  pairs: readonly { readonly routeId: string; readonly stopId: string }[],
): readonly PredictionQuery[] {
  const routesByStop = new Map<string, Set<string>>();
  for (const { routeId, stopId } of pairs) {
    routesByStop.set(stopId, (routesByStop.get(stopId) ?? new Set<string>()).add(routeId));
  }
  return [...routesByStop].flatMap(([stopId, routeIds]): readonly PredictionQuery[] => {
    if (!feed.stopMap && routeIds.size > 1) {
      const routes = [...routeIds].flatMap((routeId) => {
        const routeTags = tagsFor(feed.routeMap, routeId);
        return routeTags.length ? [{ routeId, routeTags }] : [];
      });
      return routes.length ? [{ stopId, params: { stopId }, routes }] : [];
    }
    return [...routeIds].flatMap((routeId) =>
      predictionParams(feed, routeId, stopId).map((params) => ({
        stopId,
        params,
        routes: [{ routeId }],
      })),
    );
  });
}

const readPredictions = (
  payload: unknown,
  { stopId, routes }: PredictionQuery,
  input: { readonly now: number; readonly routeInterpretation?: RouteInterpretationConfig },
): readonly ArrivalPrediction[] =>
  routes.flatMap((route) => parseNextBusPredictions(payload, { ...input, ...route, stopId }));

/** One station card's predictions, for a network whose only arrival feed is NextBus. */
export async function fetchNextBusStationArrivals(
  feed: NextBusFeed,
  options: Pick<
    NextBusRealtimeOptions,
    "fetch" | "getSecret" | "devProxyOrigin" | "routeInterpretation"
  > & {
    readonly now?: () => number;
    readonly stopIds: ReadonlySet<string>;
    readonly routeIds: ReadonlySet<string>;
  },
): Promise<{ readonly arrivals: readonly ArrivalPrediction[]; readonly partial: boolean }> {
  const queries = predictionQueries(
    feed,
    [...options.routeIds].flatMap((routeId) =>
      [...options.stopIds].map((stopId) => ({ routeId, stopId })),
    ),
  );
  const results = await Effect.runPromise(
    Effect.all(
      queries.map((query) =>
        fetchNextBusJson(
          [feed],
          "predictions",
          query.params,
          (payload) =>
            // A card pairs each of its stops with each of its routes, and a final
            // refusal is how NextBus answers a stop the route does not call at.
            classifyNextBusInBandError(payload)?.retryable === false
              ? null
              : readPredictions(payload, query, {
                  now: (options.now ?? Date.now)(),
                  routeInterpretation: options.routeInterpretation,
                }),
          options,
        ),
      ),
      { concurrency: NEXTBUS_QUERY_CONCURRENCY },
    ),
  );
  const failed = results.filter((result) => result.usable.length === 0);
  const answers = results.flatMap((result) => result.usable).filter((answer) => answer !== null);
  // Refused at every pair means our IDs are out of date, not that no bus is due.
  if (queries.length > 0 && answers.length === 0) {
    throw failed[0]?.firstError ?? new Error("NextBus knows none of this card's stops");
  }
  return {
    arrivals: answers.flat(),
    partial: failed.length > 0,
  };
}

/**
 * Times the calls a trip feed lists without one, from the publisher's predictions for the same
 * vehicle at the same stop. A call it has no prediction for is left out.
 */
export function timeUntimedCalls(
  feed: NextBusFeed,
  untimed: readonly ArrivalPrediction[],
  options: Pick<
    NextBusRealtimeOptions,
    "fetch" | "getSecret" | "devProxyOrigin" | "routeInterpretation" | "now"
  > & {
    /** Calls the trip feed does time, so a vehicle's current trip isn't counted twice. */
    readonly timed: readonly ArrivalPrediction[];
  },
): Effect.Effect<{ readonly arrivals: readonly ArrivalPrediction[]; readonly partial: boolean }> {
  const groups = new Map<string, ArrivalPrediction[]>();
  for (const call of untimed) {
    if (!call.stopId) continue;
    const key = JSON.stringify([call.routeId, call.stopId]);
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  const asked = [...groups.values()].slice(0, MAX_UNTIMED_QUERIES);
  return Effect.all(
    asked.map((calls) => {
      const { routeId, stopId = "" } = calls[0]!;
      return Effect.all(
        predictionParams(feed, routeId, stopId).map((params) =>
          fetchNextBusJson(
            [feed],
            "predictions",
            params,
            (payload) =>
              // A final refusal means the publisher doesn't know the stop, not that it failed.
              classifyNextBusInBandError(payload)?.retryable === false
                ? []
                : parseNextBusPredictions(payload, { routeId, stopId, now: options.now() }),
            options,
          ),
        ),
      ).pipe(
        Effect.map((results) => {
          const predicted = results
            .flatMap((result) => result.usable.flat())
            .sort((left, right) => left.predictedTime - right.predictedTime);
          const arrivals = [...new Set(calls.map((call) => call.vehicleId))].flatMap(
            (vehicleId) => {
              const times = predicted.filter((row) => row.vehicleId === vehicleId);
              for (const call of options.timed) {
                if (call.vehicleId !== vehicleId || call.stopId !== stopId) continue;
                const gaps = times.map((row) => Math.abs(row.predictedTime - call.predictedTime));
                const nearest = Math.min(...gaps);
                if (nearest <= SAME_CALL_MS) times.splice(gaps.indexOf(nearest), 1);
              }
              return calls
                .filter((call) => call.vehicleId === vehicleId)
                .flatMap((call, index) => {
                  const predictedTime = times[index]?.predictedTime;
                  return predictedTime === undefined
                    ? []
                    : [
                        {
                          ...call,
                          isDelayed: undefined,
                          predictedTime,
                          scheduleRelationship: "SCHEDULED" as const,
                        },
                      ];
                });
            },
          );
          return { arrivals, failed: results.some((result) => result.usable.length === 0) };
        }),
      );
    }),
    { concurrency: NEXTBUS_QUERY_CONCURRENCY },
  ).pipe(
    Effect.map((answers) => ({
      arrivals: answers.flatMap((answer) => answer.arrivals),
      partial: groups.size > asked.length || answers.some((answer) => answer.failed),
    })),
  );
}

function routeIdsFor(
  topology: StaticSnapshot,
  options: RealtimeFetchOptions | undefined,
): readonly string[] {
  const requested = options?.routeIds;
  const ids = new Set<string>();
  for (const route of topology.routes) {
    if (!requested || requested.has(route.routeId)) ids.add(route.routeId);
  }
  for (const routeId of requested ?? []) ids.add(routeId);
  return [...ids];
}

function routeStopsFor(
  topology: StaticSnapshot,
  routeId: string,
  requestedStopIds: ReadonlySet<string>,
  stopIdsByRoute: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): readonly string[] {
  const routeScopedStopIds = stopIdsByRoute?.get(routeId);
  if (routeScopedStopIds) {
    return [...routeScopedStopIds].filter((stopId) => requestedStopIds.has(stopId));
  }

  const ids = new Set<string>();
  for (const route of topology.routes) {
    if (route.routeId !== routeId) continue;
    for (const stop of route.stops) {
      if (requestedStopIds.has(stop.id)) ids.add(stop.id);
    }
  }
  return [...ids];
}

/** Fetches a provider-declared NextBus realtime source without naming an agency. */
export function fetchNextBusRealtime(
  options: NextBusRealtimeOptions,
): Effect.Effect<NextBusRealtimeSnapshot, Error> {
  const nextBusFeeds = options.feeds.filter((feed) => feed.kind === "nextbus");
  const routeIds = routeIdsFor(options.topology, options.fetchOptions);
  const requestedStopIds = options.fetchOptions?.stopIds;

  const [nextBusFeed] = nextBusFeeds as readonly NextBusFeed[];
  const arrivalQueries =
    nextBusFeed && options.includeArrivals && requestedStopIds && requestedStopIds.size > 0
      ? predictionQueries(
          nextBusFeed,
          routeIds.flatMap((routeId) =>
            routeStopsFor(
              options.topology,
              routeId,
              requestedStopIds,
              options.fetchOptions?.stopIdsByRoute,
            ).map((stopId) => ({ routeId, stopId })),
          ),
        )
      : [];
  const vehicleQueries = options.includeVehicles
    ? routeIds.flatMap((routeId) =>
        tagsFor(nextBusFeed?.routeMap, routeId).map((tag) => ({ routeId, tag })),
      )
    : [];

  return Effect.gen(function* () {
    if (nextBusFeeds.length === 0) {
      return yield* Effect.fail(new Error(`Missing NextBus feed for ${options.agencyId}`));
    }
    if (arrivalQueries.length === 0 && vehicleQueries.length === 0) {
      return yield* Effect.fail(
        new Error(`NextBus realtime requires route or stop filters for ${options.agencyId}`),
      );
    }

    const arrivals = yield* Effect.all(
      arrivalQueries.map((query) =>
        fetchNextBusJson(
          nextBusFeeds,
          "predictions",
          query.params,
          (payload) =>
            readPredictions(payload, query, {
              now: options.now(),
              routeInterpretation: options.routeInterpretation,
            }),
          options,
        ).pipe(Effect.exit),
      ),
      { concurrency: NEXTBUS_QUERY_CONCURRENCY },
    );
    const vehicles = yield* Effect.all(
      vehicleQueries.map(({ routeId, tag }) =>
        fetchNextBusJson(
          nextBusFeeds,
          "vehicleLocations",
          { r: tag, t: "0" },
          (payload) =>
            parseNextBusVehicles(payload, {
              routeId,
              now: options.now(),
              routeInterpretation: options.routeInterpretation,
            }),
          options,
        ).pipe(Effect.exit),
      ),
      { concurrency: NEXTBUS_QUERY_CONCURRENCY },
    );

    // fetchDecodedFeeds returns transport/decode failures in firstError and
    // never fails its Effect. Reachability therefore means at least one
    // request produced a usable decoded result.
    const arrivalResults = arrivals.flatMap((exit) =>
      Exit.isSuccess(exit) && exit.value.usable.length > 0 ? [exit.value] : [],
    );
    const vehicleResults = vehicles.flatMap((exit) =>
      Exit.isSuccess(exit) && exit.value.usable.length > 0 ? [exit.value] : [],
    );
    const arrivalError = arrivals.flatMap((exit) =>
      Exit.isSuccess(exit) && exit.value.firstError ? [exit.value.firstError] : [],
    )[0];
    const vehicleError = vehicles.flatMap((exit) =>
      Exit.isSuccess(exit) && exit.value.firstError ? [exit.value.firstError] : [],
    )[0];

    if (options.includeArrivals && arrivalQueries.length > 0 && arrivalResults.length === 0) {
      return yield* Effect.fail(arrivalError ?? new Error("NextBus predictions unavailable"));
    }
    if (options.includeVehicles && vehicleQueries.length > 0 && vehicleResults.length === 0) {
      return yield* Effect.fail(vehicleError ?? new Error("NextBus vehicles unavailable"));
    }

    return {
      arrivals: arrivalResults.flatMap((result) => result.usable).flat(),
      vehicles: vehicleResults.flatMap((result) => result.usable).flat(),
      arrivalsAvailable:
        !options.includeArrivals || arrivalQueries.length === 0 || arrivalResults.length > 0,
      vehiclesAvailable:
        !options.includeVehicles || vehicleQueries.length === 0 || vehicleResults.length > 0,
    };
  });
}
