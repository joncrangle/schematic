import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type {
  SourceAgencyScopeLookup,
  TripTerminal,
  TripTerminalLookup,
} from "~/domain/surface/boarding";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { nearestInstant } from "./boardClock";
import { readVendorDocument, type VendorOptions } from "./vendorDocument";
import { readRows } from "./vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "webwatch" }>;
interface Options extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  readonly getTripTerminals?: TripTerminalLookup;
}

const MINUTE = 60_000;
/** The tracker fails outright once an answer passes about 100 KB, which some 45 pairs can reach. */
const PAIRS_PER_REQUEST = 30;
const MAX_REQUESTS_PER_READ = 6;
const ROUTES_INTERVAL_SECONDS = 3600;
/** The tracker states when a bus reaches a layover stop, and the timetable when it leaves. */
const MAX_LAYOVER_MS = 15 * MINUTE;
/** How far past its minute a bus still listed is due now, not a leftover row. */
const DUE_MS = 2 * MINUTE;

const Text = Schema.NullOr(Schema.String);
const Routes = Schema.Struct({
  d: Schema.Array(Schema.Struct({ id: Schema.Number, abbr: Schema.String })),
});
const Times = Schema.Struct({
  d: Schema.Struct({
    errorMessage: Text,
    routeStops: Schema.Array(
      Schema.Struct({
        routeID: Schema.Number,
        stops: Schema.Array(
          Schema.Struct({
            directionID: Schema.Number,
            stopID: Schema.Number,
            crossings: Schema.NullOr(Schema.Array(Schema.Unknown)),
          }),
        ),
      }),
    ),
  }),
});
const Crossing = Schema.Struct({
  cancelled: Schema.Boolean,
  schedTime: Schema.String,
  schedPeriod: Schema.String,
  predTime: Text,
  predPeriod: Text,
});

interface Pair {
  readonly routeId: string;
  readonly stopId: string;
  readonly trackerRoute: number;
  readonly trackerStop: number;
  readonly calls: ScheduledCall[];
}
interface Estimate {
  readonly pair: Pair;
  readonly directionId: number | undefined;
  readonly scheduled: number;
  readonly predicted: number;
  readonly isCancelled: boolean;
}

function clock(time: string, period: string | null, timeZone: string, near: number): number {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})$/u.exec(time) ?? [];
  if (!hour || (period !== "am" && period !== "pm")) throw new Error("Unreadable stop time");
  const seconds = (Number(hour) % 12) * 3600 + Number(minute) * 60;
  return nearestInstant(seconds + (period === "pm" ? 43_200 : 0), timeZone, near);
}

async function readTimes(
  feed: Feed,
  options: Options,
  pairs: readonly Pair[],
): Promise<{ items: Estimate[]; partial: boolean }> {
  const interval = feed.pollIntervalSeconds ?? 30;
  // A direction that a route doesn't run answers with no times.
  const stops = pairs.flatMap(({ trackerRoute, trackerStop }) =>
    Object.keys(feed.directionIds).map((id) => ({
      routeID: trackerRoute,
      directionID: Number(id),
      stopID: trackerStop,
      timePointID: 0,
    })),
  );
  const { d: answer } = Schema.decodeUnknownSync(Times)(
    await readVendorDocument(options, new URL("GoogleMap.aspx/getStopTimes", feed.url).href, {
      interval,
      body: { stops },
    }),
  );
  if (answer.errorMessage) throw new Error("Tracker refused the stop times request");
  const now = (options.now ?? Date.now)();
  const byKey = new Map(pairs.map((pair) => [`${pair.trackerRoute}@${pair.trackerStop}`, pair]));
  const answered = new Set<Pair>();
  const rows = answer.routeStops.flatMap(({ routeID, stops: boards }) =>
    boards.flatMap(({ directionID, stopID, crossings }) => {
      const pair = byKey.get(`${routeID}@${stopID}`);
      if (!pair) return [];
      answered.add(pair);
      return (crossings ?? []).map((crossing) => ({ pair, directionID, crossing }));
    }),
  );
  if (!answered.size) throw new Error("Tracker answered for no stop it was asked about");
  const { items, partial } = readRows(rows, ({ pair, directionID, crossing }) => {
    const row = Schema.decodeUnknownSync(Crossing)(crossing);
    // Without a prediction the time is the timetable's own.
    if (!row.cancelled && row.predTime === null) return undefined;
    const scheduled = clock(row.schedTime, row.schedPeriod, feed.timeZone, now);
    const predicted =
      row.predTime === null
        ? scheduled
        : clock(row.predTime, row.predPeriod, feed.timeZone, scheduled);
    return {
      pair,
      directionId: feed.directionIds[String(directionID)],
      scheduled,
      isCancelled: row.cancelled,
      // Times are whole minutes, so a bus stays due until a read stops listing it.
      predicted: now - predicted < DUE_MS ? Math.max(predicted, now + interval * 1000) : predicted,
    };
  });
  return { items, partial: partial || answered.size < pairs.length };
}

/** The published calls that a crossing may be, closest first. */
const callsNear = ({ pair, scheduled, isCancelled }: Estimate) =>
  pair.calls
    .filter(
      ({ time }) =>
        time > scheduled - MINUTE &&
        // A canceled row must not take the call of a later bus that runs.
        time <= scheduled + (isCancelled ? MINUTE : MAX_LAYOVER_MS),
    )
    .sort((a, b) => a.time - b.time);

export async function fetchWebWatchArrivals(
  feed: Feed,
  options: Options & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean; withdrawn: ReadonlySet<string> }> {
  const withdrawn = new Set<string>();
  const wantedRoutes = [
    ...(options.routeIds?.size ? options.routeIds : (options.stopIdsByRoute?.keys() ?? [])),
  ];
  const stopIds = new Set([
    ...(options.stopIds ?? []),
    ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
  ]);
  if (!wantedRoutes.length || !stopIds.size) return { arrivals: [], partial: false, withdrawn };
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!lookup || !options.getSourceAgencyScope || !options.getTripTerminals)
    throw new Error("Static schedules unavailable");
  const [calls, { stopsByCode }, routes] = await Promise.all([
    Effect.runPromise(lookup(wantedRoutes, stopIds)),
    Effect.runPromise(options.getSourceAgencyScope()),
    readVendorDocument(options, new URL("MultiRoute.aspx/getRouteInfo", feed.url).href, {
      interval: ROUTES_INTERVAL_SECONDS,
      body: {},
    }).then((value) => Schema.decodeUnknownSync(Routes)(value).d),
  ]);
  if (!routes.length) throw new Error("Tracker lists no routes");
  const trackerRoutes = new Map(routes.map(({ id, abbr }) => [abbr, id]));
  const trackerStops = new Map(
    feed.stopIds
      ? Object.entries(feed.stopIds)
      : [...(stopsByCode ?? [])].flatMap(([code, ids]) =>
          /^\d+$/u.test(code) ? ids.map((id) => [id, Number(code)] as const) : [],
        ),
  );
  const byPair = new Map<string, Pair>();
  let partial = false;
  for (const call of calls) {
    const { routeId, stopId } = call;
    if (!(options.stopIdsByRoute?.get(routeId)?.has(stopId) ?? true)) continue;
    const trackerRoute = trackerRoutes.get(routeId);
    // The tracker follows no bus on a route it doesn't list.
    if (trackerRoute === undefined) continue;
    const trackerStop = trackerStops.get(stopId);
    if (trackerStop === undefined) {
      partial = true;
      continue;
    }
    const key = `${routeId}@${stopId}`;
    const pair = byPair.get(key) ?? { routeId, stopId, trackerRoute, trackerStop, calls: [] };
    pair.calls.push(call);
    byPair.set(key, pair);
  }
  const now = (options.now ?? Date.now)();
  const wait = (pair: Pair) => Math.min(...pair.calls.map(({ time }) => Math.abs(time - now)));
  const wanted = [...byPair.values()]
    .filter((pair) => pair.calls.some(({ boardable }) => boardable))
    .sort((a, b) => wait(a) - wait(b));
  // One request has gone to the route list.
  const budget = Math.floor((options.maxSubrequests ?? Infinity) - 1);
  const asked = wanted.slice(
    0,
    Math.max(0, Math.min(MAX_REQUESTS_PER_READ, budget)) * PAIRS_PER_REQUEST,
  );
  partial ||= asked.length < wanted.length;
  const batches = Array.from({ length: Math.ceil(asked.length / PAIRS_PER_REQUEST) }, (_, index) =>
    asked.slice(index * PAIRS_PER_REQUEST, (index + 1) * PAIRS_PER_REQUEST),
  );
  const estimates: Estimate[] = [];
  let failed = 0,
    cause: unknown;
  for (const result of await Promise.allSettled(
    batches.map((batch) => readTimes(feed, options, batch)),
  ))
    if (result.status === "fulfilled") {
      estimates.push(...result.value.items);
      partial ||= result.value.partial;
    } else {
      partial = true;
      failed++;
      cause = result.reason;
    }
  if (batches.length && failed === batches.length)
    throw new Error("Tracker stop times unavailable", { cause });
  const near = new Map(estimates.map((estimate) => [estimate, callsNear(estimate)]));
  // Only a stop with several calls close together needs the trips' directions to tell them apart.
  const doubtful = new Map<string, Set<string>>();
  for (const [{ pair }, nearby] of near)
    if (nearby.length > 1)
      doubtful.set(
        pair.routeId,
        new Set([...(doubtful.get(pair.routeId) ?? []), ...nearby.map(({ tripId }) => tripId)]),
      );
  const terminals = new Map<string, TripTerminal>();
  for (const [routeId, ids] of doubtful)
    for (const [tripId, terminal] of await Effect.runPromise(
      options.getTripTerminals(routeId, [...ids]),
    ))
      terminals.set(tripId, terminal);
  const taken = new Set<ScheduledCall>();
  const arrivals = estimates.flatMap((estimate): ArrivalPrediction[] => {
    const { pair, directionId, scheduled, predicted } = estimate;
    const { routeId, stopId } = pair;
    const call = near.get(estimate)!.find((entry) => {
      const direction = terminals.get(entry.tripId)?.directionId;
      return (
        !taken.has(entry) &&
        (direction === undefined || directionId === undefined || direction === directionId)
      );
    });
    if (call) taken.add(call);
    if (estimate.isCancelled) {
      if (call) withdrawn.add(call.tripId);
      return [];
    }
    if (call && !call.boardable) return [];
    return [
      {
        tripId: call?.tripId ?? `${feed.kind}:${routeId}:${stopId}:${directionId}:${scheduled}`,
        routeId,
        stopId,
        directionId: directionId ?? 0,
        directionInferred: true,
        stopSequence: call?.stopSequence ?? 0,
        predictedTime: predicted,
        delaySeconds: (predicted - scheduled) / 1000,
        scheduleRelationship: "SCHEDULED",
        isRealtime: true,
        ...(call ? {} : { isOnwardTripUnknown: true }),
      },
    ];
  });
  return { arrivals, partial, withdrawn };
}

/** Only stop times are read, so the fleet has no positions. */
export function createWebWatchRealtimeSource({
  feed,
  ...options
}: Options & { readonly feed: Feed }): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { arrivals, partial } = filter?.vehiclesOnly
            ? { arrivals: [], partial: false }
            : await fetchWebWatchArrivals(feed, { ...options, ...filter });
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: [],
            arrivals,
            partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Tracker stop times unavailable",
            cause,
          }),
      }),
  };
}
