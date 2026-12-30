import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { TripFactsWarmer, TripTerminal, TripTerminalLookup } from "~/domain/surface/boarding";
import { RealtimeError, type RealtimeSource } from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { routesByRawId, type RouteIdClaims } from "~/domain/surface/seededRouteIds";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { idSuffixStripper } from "~/infrastructure/gtfs/feedIdentity";
import { fetchDecodedFeeds, TransportFailure } from "../fetchDecodedFeeds";
import { createFeedPollingFetch } from "../feedPolling";
import { polledObservedAt } from "../polledResponse";
import { untrackedTripCalls } from "../untrackedTrips";

export type SwiftlyFeed = Extract<RealtimeFeedConfig, { kind: "swiftly" }>;
/** Every agency shares one rider key, so a request asks for as many stops as it can. */
const STOPS_PER_REQUEST = 50;
/** How far past its time a tracked vehicle still listed is due now, not a leftover row. */
const DUE_NOW_MS = 60_000;
/** How soon a trip must start for the vendor to list it with no vehicle. */
const UNTRACKED_REACH_MS = 60 * 60_000;

interface Options {
  readonly agencyId: string;
  readonly fetch: typeof fetch;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  readonly now?: () => number;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getTripTerminals?: TripTerminalLookup;
  readonly warmTripFacts?: TripFactsWarmer;
  readonly routeIdClaims?: RouteIdClaims;
}
const id = Schema.String;
const stopCode = Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])));
const direction = Schema.Literals(["0", "1"]);
const predictionSchema = Schema.Struct({
  time: Schema.Number,
  vehicleId: id,
  tripId: id,
  scheduleBased: Schema.optional(Schema.Boolean),
  departure: Schema.optional(Schema.Boolean),
  atEndOfTrip: Schema.optional(Schema.Boolean),
});
const predictionsSchema = Schema.Struct({
  predictionsData: Schema.Array(
    Schema.Struct({
      routeId: id,
      stopId: id,
      stopCode,
      destinations: Schema.Array(
        Schema.Struct({
          directionId: direction,
          headsign: id,
          predictions: Schema.Array(predictionSchema),
        }),
      ),
    }),
  ),
});
const vehiclesSchema = Schema.Struct({
  vehicles: Schema.Array(
    Schema.Struct({
      id,
      routeId: Schema.optional(Schema.NullOr(id)),
      tripId: Schema.optional(id),
      directionId: Schema.optional(Schema.NullOr(direction)),
      nextStopId: Schema.optional(id),
      loc: Schema.Struct({
        lat: Schema.Number,
        lon: Schema.Number,
        time: Schema.Number,
        heading: Schema.optional(Schema.Number),
      }),
    }),
  ),
});
const routesSchema = Schema.Struct({
  routes: Schema.Array(
    Schema.Struct({
      id,
      shortName: id,
      directions: Schema.Array(
        Schema.Struct({
          id: direction,
          stops: Schema.Array(
            Schema.Struct({
              id,
              code: stopCode,
            }),
          ),
        }),
      ),
    }),
  ),
});
const envelope = Schema.Struct({ success: Schema.Literal(true), data: Schema.Unknown });

/** Decoded route directories, which cost more to read again than the predictions they serve. */
const directories = new Map<string, { readonly observedAt: number; readonly value: unknown }>();

/** Share authenticated wire polls across station and surface consumers. */
async function poll<T>(
  feed: SwiftlyFeed,
  url: string,
  schema: Schema.Codec<T, unknown, never, never>,
  options: Options,
  ttlMs = Math.max(10, feed.pollIntervalSeconds ?? 10) * 1000,
  decoded?: Map<string, { readonly observedAt: number; readonly value: unknown }>,
): Promise<T> {
  const pollingFetch = createFeedPollingFetch(
    [{ ...feed, url, pollIntervalSeconds: ttlMs / 1000 }],
    { fetch: options.fetch, devProxyOrigin: options.devProxyOrigin },
  );
  let observedAt: number | undefined;
  const result = await Effect.runPromise(
    fetchDecodedFeeds(
      [
        {
          url,
          auth: feed.auth,
          format: "json",
          devProxyPrefix: feed.devProxyPrefix,
          decode: (bytes) =>
            Effect.try(() => {
              const held = decoded?.get(url);
              // The same answer from the publisher, so it decodes to the same value.
              if (held && held.observedAt === observedAt) return held.value as T;
              const value = Schema.decodeUnknownSync(schema)(
                Schema.decodeUnknownSync(envelope)(JSON.parse(new TextDecoder().decode(bytes)))
                  .data,
              );
              if (observedAt !== undefined) decoded?.set(url, { observedAt, value });
              return value;
            }),
          mapError: (cause) => cause,
        },
      ],
      {
        fetch: async (...request) => {
          const response = await pollingFetch(...request);
          observedAt = polledObservedAt(response);
          return response;
        },
        getSecret: options.getSecret,
        devProxyOrigin: options.devProxyOrigin,
        attempts: 1,
        timeoutMs: 8000,
      },
    ),
  );
  if (!result.usable.length) throw result.firstError;
  return result.usable[0];
}

/** Swiftly takes a stop id or code, and some agencies publish no codes. */
function askedName(stop: { readonly id: string; readonly code?: unknown }): string {
  return String(stop.code ?? stop.id);
}

/** Timetabled departures fall on whole minutes, while a held vehicle's estimate carries seconds. */
function isTimetableDeparture(p: Schema.Schema.Type<typeof predictionSchema>): boolean {
  return p.departure === true && p.scheduleBased !== true && p.time % 60 === 0;
}

/** The seeded id for a route the feed states, by the timetable's raw id or the seeded one. */
function scheduledRouteId(
  feed: SwiftlyFeed,
  { routeIdClaims }: Pick<Options, "routeIdClaims">,
): (routeId: string) => string {
  const strip = feed.stripRouteIdSuffixPattern
    ? idSuffixStripper(feed.stripRouteIdSuffixPattern)
    : (routeId: string) => routeId;
  const routes = routesByRawId(routeIdClaims);
  return (stated) => {
    const routeId = strip(stated);
    return routes.get(routeId) ?? routeId;
  };
}

/** The schedule's id for a stop the feed states. */
function scheduledStopId(feed: SwiftlyFeed, stop: { id: string; code?: unknown }): string {
  return (
    feed.stopIdOverrides?.[stop.id] ?? (feed.stopIdSource === "code" ? askedName(stop) : stop.id)
  );
}

/** The schedule's number for a direction the feed states. */
function scheduledDirection(feed: SwiftlyFeed, stated: "0" | "1"): number {
  return feed.directionsReversed ? 1 - Number(stated) : Number(stated);
}

function endpoint(feed: SwiftlyFeed, path: string): string {
  return `${feed.url.replace(/\/+$/, "")}/${path}`;
}
/**
 * Gives each estimate past the feed's `liveWithinMinutes` its own trip's timetable time. A trip with
 * no call still to come keeps its estimate. Neither is live.
 */
async function withTimetablePastLimit(
  { liveWithinMinutes }: SwiftlyFeed,
  options: Options,
  arrivals: ArrivalPrediction[],
  now: number,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  if (liveWithinMinutes === undefined) return { arrivals, partial: false };
  const limit = now + liveWithinMinutes * 60_000;
  const isFar = (row: ArrivalPrediction) => row.isRealtime && row.predictedTime > limit;
  const far = arrivals.filter(isFar);
  if (far.length === 0) return { arrivals, partial: false };
  const lookup = options.getScheduledStopTimes?.callsAt;
  let partial = lookup === undefined;
  const calls = new Map<string, ScheduledCall[]>();
  const keyOf = ({ tripId, stopId }: { readonly tripId: string; readonly stopId?: string }) =>
    JSON.stringify([tripId, stopId]);
  if (lookup)
    try {
      const routeIds = [...new Set(far.map((row) => row.routeId))];
      for (const call of await Effect.runPromise(
        lookup(routeIds, new Set(far.map((row) => row.stopId!))),
      ))
        if (call.time > now) calls.set(keyOf(call), [...(calls.get(keyOf(call)) ?? []), call]);
    } catch {
      partial = true;
    }
  return {
    arrivals: arrivals.map((row) => {
      if (!isFar(row)) return row;
      // A loop can call twice at one stop.
      const gap = ({ time }: ScheduledCall) => Math.abs(time - row.predictedTime);
      const [call] = [...(calls.get(keyOf(row)) ?? [])].sort((a, b) => gap(a) - gap(b));
      return {
        ...row,
        predictedTime: call?.time ?? row.predictedTime,
        isRealtime: false,
        isTimetabled: true,
      };
    }),
    partial,
  };
}

/** The vehicles with a current fix. */
async function readVehicles(feed: SwiftlyFeed, options: Options) {
  const { vehicles } = await poll(feed, endpoint(feed, "vehicles"), vehiclesSchema, options);
  const now = (options.now ?? Date.now)();
  return vehicles.filter(
    ({ loc }) =>
      Number.isFinite(loc.time) &&
      now - loc.time * 1000 <= 300_000 &&
      loc.time * 1000 <= now + 60_000 &&
      Math.abs(loc.lat) <= 90 &&
      Math.abs(loc.lon) <= 180,
  );
}

/** The schedule's id for a vehicle's next stop. Vehicles state no stop code to join on. */
function nextStopId(feed: SwiftlyFeed, stated: string | undefined): string | undefined {
  return feed.stopIdSource === "code" || !stated
    ? undefined
    : scheduledStopId(feed, { id: stated });
}

/**
 * Timetable calls under the trip's published sign and direction, which are the vendor's too, so a
 * board lists both in one row. A failed read leaves the board to name them.
 */
async function signedAsVendor(
  arrivals: readonly ArrivalPrediction[],
  { getTripTerminals, warmTripFacts }: Options,
): Promise<readonly ArrivalPrediction[]> {
  if (!getTripTerminals) return arrivals;
  const tripsByRoute = new Map<string, string[]>();
  for (const { routeId, tripId } of arrivals)
    tripsByRoute.set(routeId, [...(tripsByRoute.get(routeId) ?? []), tripId]);
  const trips = new Map<string, TripTerminal>();
  await Effect.runPromise(
    Effect.gen(function* () {
      if (warmTripFacts) yield* warmTripFacts(tripsByRoute);
      for (const [routeId, tripIds] of tripsByRoute)
        for (const [tripId, end] of yield* getTripTerminals(routeId, tripIds))
          trips.set(tripId, end);
    }),
  ).catch(() => undefined);
  return arrivals.map((row) => {
    const { headsign, directionId } = trips.get(row.tripId) ?? {};
    if (!headsign || directionId === undefined) return row;
    return {
      ...row,
      headsign,
      directionId,
      directionInferred: false,
      directionAuthoritative: true,
      headsignPreferred: true,
    };
  });
}

/**
 * The timetable's coming calls of trips the vendor names nowhere, never live. The vendor states no
 * cancellation, it only stops naming the trip. It also drops an untracked trip once its start
 * passes. So a trip yet to start is taken as cancelled where the vendor lists a later untracked one
 * of its route, and any other is listed. A vehicle's own trip keeps only the calls it has yet to make.
 */
async function unnamedTripCalls(
  feed: SwiftlyFeed,
  options: Options,
  input: {
    readonly named: ReadonlySet<string>;
    /** Trips the vendor lists with no vehicle. */
    readonly untracked: ReadonlySet<string>;
    readonly routeIds: readonly string[];
    readonly stopIds: ReadonlySet<string>;
    readonly now: number;
  },
): Promise<{ arrivals: readonly ArrivalPrediction[]; partial: boolean }> {
  const { callsAt, tripsBetween } = options.getScheduledStopTimes ?? {};
  if (!callsAt || !tripsBetween) return { arrivals: [], partial: true };
  const { named, untracked, routeIds, now } = input;
  try {
    const [vehicles, trips] = await Promise.all([
      readVehicles(feed, options).catch(() => undefined),
      Effect.runPromise(tripsBetween(routeIds, now, now + TIMETABLE_HORIZON_MS)),
    ]);
    const timed = trips.map((trip) => {
      const [first] = trip.calls;
      const seconds = first?.departure ?? first?.arrival;
      return { ...trip, start: seconds == null ? now : trip.startsAt + seconds * 1000 };
    });
    const coming = timed.filter(({ start }) => start > now && start <= now + UNTRACKED_REACH_MS);
    const listedUntil = new Map<string, number>();
    for (const { tripId, routeId, start } of coming)
      if (untracked.has(tripId))
        listedUntil.set(routeId, Math.max(listedUntil.get(routeId) ?? 0, start));
    const withdrawn = new Set(
      coming
        .filter(({ routeId, start }) => start < (listedUntil.get(routeId) ?? 0))
        .map(({ tripId }) => tripId),
    );
    /** The sequence of the call each vehicle makes next. */
    const reached = new Map<string, number>();
    for (const { tripId, nextStopId: stated } of vehicles ?? []) {
      if (!tripId) continue;
      const next = nextStopId(feed, stated);
      const [call] = timed
        .filter((trip) => trip.tripId === tripId)
        .flatMap(({ startsAt, calls }) =>
          calls
            .filter(({ stopId }) => stopId === next)
            .map(({ sequence, departure, arrival }) => ({
              sequence,
              // A loop can call twice at one stop, and the vehicle is due at the nearer call.
              gap: Math.abs(startsAt + (departure ?? arrival ?? 0) * 1000 - now),
            })),
        )
        .sort((a, b) => a.gap - b.gap);
      reached.set(tripId, call?.sequence ?? Infinity);
    }
    const arrivals = await Effect.runPromise(
      untrackedTripCalls({
        named,
        withdrawn,
        tripNumberPattern: undefined,
        callsAt,
        routeIds,
        stopIds: input.stopIds,
        now,
        lateMs: 0,
      }),
    );
    const ahead = arrivals.filter(
      ({ tripId, stopSequence }) => stopSequence >= (reached.get(tripId) ?? 0),
    );
    return { arrivals: await signedAsVendor(ahead, options), partial: vehicles === undefined };
  } catch {
    return { arrivals: [], partial: true };
  }
}

export async function fetchSwiftlyArrivals(
  feed: SwiftlyFeed,
  options: Options & {
    readonly stopIds: ReadonlySet<string>;
    readonly routeIds?: ReadonlySet<string>;
    readonly stopIdsByRoute?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly maxSubrequests?: number;
  },
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  if (options.maxSubrequests !== undefined && options.maxSubrequests <= 0)
    return { arrivals: [], partial: true };
  const directory = await poll(
    feed,
    endpoint(feed, "routes?verbose=true").replace("/real-time/", "/info/"),
    routesSchema,
    options,
    3600_000,
    directories,
  );
  const canonicalRoute = scheduledRouteId(feed, options);
  const routesByStop = new Map<string, Set<string>>();
  const askedAs = new Set<string>();
  // Where each asked direction starts, read only to learn which of its trips still wait there.
  const origins = new Set<string>();
  const listed = new Map(
    directory.routes.flatMap(({ directions }) =>
      directions.flatMap((entry) =>
        entry.stops.map((stop) => [scheduledStopId(feed, stop), stop] as const),
      ),
    ),
  );
  const ask = (routeId: string, stop: { readonly id: string; readonly code?: unknown }) => {
    const wanted = options.stopIdsByRoute?.get(routeId) ?? options.stopIds;
    const stopId = scheduledStopId(feed, stop);
    if (!wanted.has(stopId)) return false;
    const routes = routesByStop.get(stopId) ?? new Set();
    routesByStop.set(stopId, routes.add(routeId));
    askedAs.add(askedName(stop));
    return true;
  };
  for (const route of directory.routes) {
    const routeId = canonicalRoute(route.id);
    if (options.routeIds?.size && !options.routeIds.has(routeId)) continue;
    for (const { stops } of route.directions) {
      const asked = stops.filter((stop) => ask(routeId, stop));
      if (feed.originEstimates === "timetable-trip" && asked.length > 0)
        origins.add(askedName(stops[0]));
    }
  }
  // The directory keeps one of two routes that share a name, but predictions carry both. A stop
  // it lists for no route is left out, because the vendor refuses a request that names one.
  const listedRoutes = new Set(directory.routes.map(({ id }) => canonicalRoute(id)));
  for (const routeId of options.routeIds ?? [])
    if (!listedRoutes.has(routeId)) for (const stop of listed.values()) ask(routeId, stop);
  const stops = [...new Set([...[...askedAs].sort(), ...[...origins].sort()])];
  const batches = Array.from({ length: Math.ceil(stops.length / STOPS_PER_REQUEST) }, (_, index) =>
    stops.slice(index * STOPS_PER_REQUEST, (index + 1) * STOPS_PER_REQUEST),
  );
  const now = (options.now ?? Date.now)();
  // Ahead of the clock until the next poll, or a board would drop a vehicle still at the stop.
  const dueNow = now + Math.max(10, feed.pollIntervalSeconds ?? 10) * 1000;
  const listsUnnamed = feed.untrackedTrips === "timetable-unnamed";
  const listsUntracked = (routeId: string) =>
    feed.untrackedTrips !== undefined && (feed.untrackedTripRouteIds?.includes(routeId) ?? true);
  let budget = Math.max(0, Math.min(38, (options.maxSubrequests ?? 39) - 1));
  const named = new Set<string>();
  const untracked = new Set<string>();
  const read = (batch: readonly string[]) =>
    Effect.promise(async () => {
      // Every route at each stop comes back, whichever of them are wanted.
      const url = new URL(endpoint(feed, "predictions"));
      url.searchParams.set("stop", batch.join(","));
      try {
        const data = await poll(feed, url.toString(), predictionsSchema, options);
        const arrivals: ArrivalPrediction[] = [];
        const waitingTrips: string[] = [];
        for (const { destinations, ...stated } of data.predictionsData) {
          const routeId = canonicalRoute(stated.routeId);
          const stopId = scheduledStopId(feed, { id: stated.stopId, code: stated.stopCode });
          for (const { predictions } of destinations)
            for (const p of predictions) named.add(p.tripId);
          if (feed.originEstimates === "timetable-trip")
            for (const { predictions } of destinations)
              for (const p of predictions) if (isTimetableDeparture(p)) waitingTrips.push(p.tripId);
          if (!routesByStop.get(stopId)?.has(routeId)) continue;
          for (const { directionId, headsign, predictions } of destinations)
            for (const p of predictions) {
              const isUntracked =
                p.scheduleBased === true || p.vehicleId.endsWith("_schedBasedVehicle");
              if (isUntracked && !listsUntracked(routeId)) continue;
              if (isUntracked) untracked.add(p.tripId);
              if (p.atEndOfTrip === true && p.departure !== true) continue;
              const overdueMs = now - p.time * 1000;
              if (!Number.isFinite(p.time) || overdueMs > (isUntracked ? 0 : DUE_NOW_MS)) continue;
              const isTimetabled =
                isUntracked || (feed.originEstimates !== undefined && isTimetableDeparture(p));
              arrivals.push({
                tripId: p.tripId,
                routeId,
                stopId,
                // The vendor makes one up for a trip it doesn't track.
                ...(isUntracked ? {} : { vehicleId: p.vehicleId }),
                directionId: scheduledDirection(feed, directionId),
                stopSequence: 0,
                predictedTime: overdueMs > 0 ? dueNow : p.time * 1000,
                delaySeconds: 0,
                scheduleRelationship: "SCHEDULED",
                isRealtime: !isTimetabled,
                ...(isTimetabled ? { isTimetabled } : {}),
                departureConfirmed: p.departure === true,
                headsign,
                directionAuthoritative: true,
                headsignPreferred: true,
              });
            }
        }
        return { batch, arrivals, waitingTrips };
      } catch (cause) {
        return { batch, arrivals: [] as ArrivalPrediction[], waitingTrips: [] as string[], cause };
      }
    });
  const readAll = (asked: readonly (readonly string[])[]) => {
    const selected = asked.slice(0, budget);
    budget -= selected.length;
    return Effect.runPromise(Effect.forEach(selected, read, { concurrency: 4 }));
  };
  const first = await readAll(batches);
  // One stop the vendor has dropped fails its whole batch, so its neighbours are asked for alone.
  const refused = first.filter(
    ({ batch, cause }) =>
      batch.length > 1 && cause instanceof TransportFailure && cause.status === 400,
  );
  const results = [
    ...first.filter((result) => !refused.includes(result)),
    ...(await readAll(refused.flatMap(({ batch }) => batch.map((stop) => [stop])))),
  ];
  if (first.length && results.every((result) => result.cause !== undefined))
    throw (results[0] ?? first[0]).cause;
  const answered = new Set(
    results.flatMap(({ batch, cause }) => (cause === undefined ? batch : [])),
  );
  const waitingTrips = new Set(results.flatMap((result) => result.waitingTrips));
  const limited = await withTimetablePastLimit(
    feed,
    options,
    results
      .flatMap((result) => result.arrivals)
      .map((arrival) =>
        waitingTrips.has(arrival.tripId)
          ? { ...arrival, isRealtime: false, isTimetabled: true }
          : arrival,
      ),
    now,
  );
  // A stop whose read failed names no trips, so its live ones could pass for unnamed.
  const unanswered = new Set(
    [...listed].flatMap(([stopId, stop]) =>
      askedAs.has(askedName(stop)) && !answered.has(askedName(stop)) ? [stopId] : [],
    ),
  );
  const unnamed = listsUnnamed
    ? await unnamedTripCalls(feed, options, {
        named,
        untracked,
        routeIds: [...(options.routeIds?.size ? options.routeIds : listedRoutes)].filter(
          listsUntracked,
        ),
        stopIds: new Set([...options.stopIds].filter((stopId) => !unanswered.has(stopId))),
        now,
      })
    : { arrivals: [], partial: false };
  return {
    arrivals: [
      ...limited.arrivals,
      ...unnamed.arrivals.filter(({ routeId, stopId }) =>
        (options.stopIdsByRoute?.get(routeId) ?? options.stopIds).has(stopId!),
      ),
    ],
    partial: limited.partial || unnamed.partial || [...askedAs].some((stop) => !answered.has(stop)),
  };
}

export function createSwiftlyRealtimeSource(
  options: Options & { readonly feed: SwiftlyFeed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.max(0, Math.min(40, Math.floor(filter?.maxSubrequests ?? 40)));
          if (budget === 0)
            return {
              agencyId: options.agencyId,
              updatedAt: (options.now ?? Date.now)(),
              vehicles: [],
              arrivals: [],
              partial: true,
            };
          const routes = topology.routes.filter(
            (r) => !filter?.routeIds?.size || filter.routeIds.has(r.routeId),
          );
          const stopIds =
            filter?.stopIds ?? new Set(routes.flatMap((r) => r.stops.map((s) => s.id)));
          const [positions, predictions] = await Promise.allSettled([
            readVehicles(options.feed, options),
            fetchSwiftlyArrivals(options.feed, {
              ...options,
              stopIds,
              routeIds: new Set(routes.map((r) => r.routeId)),
              stopIdsByRoute: filter?.stopIdsByRoute,
              maxSubrequests: budget - 1,
            }),
          ]);
          if (positions.status === "rejected" && predictions.status === "rejected")
            throw positions.reason;
          const now = (options.now ?? Date.now)();
          const canonicalRoute = scheduledRouteId(options.feed, options);
          const vehicles: LiveVehiclePosition[] =
            positions.status === "fulfilled"
              ? positions.value.map((v) => ({
                  vehicleId: v.id,
                  routeId: canonicalRoute(v.routeId ?? ""),
                  tripId: v.tripId,
                  directionId: v.directionId ? scheduledDirection(options.feed, v.directionId) : 0,
                  latitude: v.loc.lat,
                  longitude: v.loc.lon,
                  timestamp: v.loc.time * 1000,
                  bearing: v.loc.heading,
                  stopId: nextStopId(options.feed, v.nextStopId),
                }))
              : [];
          return {
            agencyId: options.agencyId,
            updatedAt: now,
            vehicles,
            arrivals: predictions.status === "fulfilled" ? predictions.value.arrivals : [],
            partial:
              positions.status === "rejected" ||
              predictions.status === "rejected" ||
              predictions.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Swiftly realtime unavailable",
            cause,
          }),
      }),
  };
}
