import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { TripFactsWarmer, TripTerminalLookup } from "~/domain/surface/boarding";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { nearestInstant } from "./boardClock";
import { pollBusTime } from "./bustime/bustimePoll";
import type { VendorOptions } from "./vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "route_stop_etas" }>;
interface Options extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getTripTerminals?: TripTerminalLookup;
  readonly warmTripFacts?: TripFactsWarmer;
}

const MINUTE = 60_000;
const CONCURRENCY = 6;
/** One fetch each, without the shared edge copy, so a large hub fits a request's budget. */
const MAX_REQUESTS_PER_READ = 28;
/** A route is asked about only while the timetable has it near the stop, however late it runs. */
const ASK_BEHIND_MS = 90 * MINUTE;
const ASK_AHEAD_MS = 75 * MINUTE;
/** The published calls that a live time may be, as it names no trip. */
const MAX_EARLY_MS = 10 * MINUTE;
const MAX_LATE_MS = 30 * MINUTE;

const Eta = Schema.optional(Schema.NullOr(Schema.String));
const Reply = Schema.Struct({
  ResultData: Schema.Tuple([
    Schema.Struct({ ETA1: Eta, ETA2: Eta, ETA3: Eta, stopid: Schema.String }),
  ]),
});

interface Pair {
  readonly routeId: string;
  readonly stopId: string;
  readonly calls: readonly ScheduledCall[];
}

/** When a live entry is due. A time marked `S` is the timetable's own, so it has none. */
function dueAt(entry: string, feed: Feed, observedAt: number): number | undefined {
  const [, text = "", source] = /^(.*)\|([RS])$/u.exec(entry) ?? [];
  if (source === "S") return undefined;
  const soonest = observedAt + (feed.pollIntervalSeconds ?? 30) * 1000;
  if (source === "R") {
    if (text === "DUE") return soonest;
    const minutes = /^(\d{1,3}) mins?$/u.exec(text)?.[1];
    if (minutes) return Math.max(soonest, observedAt + Number(minutes) * MINUTE);
    const [, hour, minute, half] = /^(\d{1,2}):(\d{2}) ([AP])M$/u.exec(text) ?? [];
    if (hour) {
      const seconds =
        (Number(hour) % 12) * 3600 + Number(minute) * 60 + (half === "P" ? 43_200 : 0);
      return Math.max(soonest, nearestInstant(seconds, feed.timeZone, observedAt));
    }
  }
  throw new Error("Unreadable stop estimate");
}

async function readPair(feed: Feed, options: Options, pair: Pair): Promise<number[]> {
  const url = new URL(feed.url);
  url.searchParams.set("getData", "getETA");
  url.searchParams.set("route_id", pair.routeId);
  url.searchParams.set("stop_id", pair.stopId);
  // The service answers only when a name and a direction are given, and uses neither.
  url.searchParams.set("stop_name", "stop");
  url.searchParams.set("direction_id", "0");
  const { document } = await pollBusTime(
    feed,
    url.href,
    { ...options, edgeCache: null },
    (bytes, observedAt) => {
      const [board] = Schema.decodeUnknownSync(Reply)(
        JSON.parse(new TextDecoder().decode(bytes)),
      ).ResultData;
      if (board.stopid !== pair.stopId) throw new Error("Stop estimates name another stop");
      return [board.ETA1, board.ETA2, board.ETA3].flatMap((entry) => {
        const at = entry ? dueAt(entry, feed, observedAt) : undefined;
        return at === undefined ? [] : [at];
      });
    },
  );
  return document.sort((a, b) => a - b);
}

/** Names every destination a bus may have, such as `Bay, Depot or Mall`. */
function either(signs: ReadonlySet<string | undefined>): string {
  const names = [...signs].sort();
  const last = names.pop()!;
  return names.length ? `${names.join(", ")} or ${last}` : last;
}

const callsNear = (calls: readonly ScheduledCall[], time: number) =>
  calls
    .filter((call) => call.time <= time + MAX_EARLY_MS && call.time >= time - MAX_LATE_MS)
    .sort((a, b) => Math.abs(a.time - time) - Math.abs(b.time - time));

/**
 * The live times of buses that only end here, closest matches first. Each ending call explains one
 * bus, so any more are kept: one may be a very late departure.
 */
function endingTimes(calls: readonly ScheduledCall[], times: readonly number[]): Set<number> {
  const matches = [...times.entries()]
    .map(([index, time]) => ({ index, time, near: callsNear(calls, time) }))
    .filter(({ near }) => !near.some((call) => call.boardable))
    .flatMap(({ index, time, near }) =>
      near.map((call) => ({ index, call, apart: Math.abs(call.time - time) })),
    )
    .sort((a, b) => a.apart - b.apart);
  const ending = new Set<number>();
  const explained = new Set<ScheduledCall>();
  for (const { index, call } of matches) {
    if (ending.has(index) || explained.has(call)) continue;
    ending.add(index);
    explained.add(call);
  }
  return ending;
}

function toArrivals(
  { routeId, stopId, calls }: Pair,
  times: readonly number[],
  signOf: (tripId: string) => string | undefined,
): ArrivalPrediction[] {
  const taken = new Set<ScheduledCall>();
  const ending = endingTimes(calls, times);
  return times.flatMap((time, index): ArrivalPrediction[] => {
    if (ending.has(index)) return [];
    const near = callsNear(calls, time);
    // Buses that end here or go another way are listed alike, so a bus may be any of these.
    const possible = near.some((call) => call.boardable) ? near : calls;
    const signs = new Set(possible.map((call) => signOf(call.tripId)));
    const isNamed =
      possible.every((call) => call.boardable) && signs.size === 1 && !signs.has(undefined);
    const call = isNamed ? near.find((entry) => !taken.has(entry)) : undefined;
    if (call) taken.add(call);
    return [
      {
        tripId: call?.tripId ?? `route_stop_etas:${routeId}:${stopId}:${time}`,
        routeId,
        stopId,
        directionId: 0,
        directionInferred: true,
        stopSequence: call?.stopSequence ?? 0,
        predictedTime: time,
        delaySeconds: 0,
        scheduleRelationship: "SCHEDULED",
        isRealtime: true,
        ...(call
          ? {}
          : isNamed
            ? { pattern: { tripId: possible[0]!.tripId } }
            : {
                isOnwardTripUnknown: true,
                ...(signs.has(undefined) ? {} : { headsign: either(signs) }),
              }),
      },
    ];
  });
}

export async function fetchRouteStopEtas(
  feed: Feed,
  options: Options & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const wantedRoutes = [
    ...(options.routeIds?.size ? options.routeIds : (options.stopIdsByRoute?.keys() ?? [])),
  ];
  const stopIds = new Set([
    ...(options.stopIds ?? []),
    ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
  ]);
  if (!wantedRoutes.length || !stopIds.size) return { arrivals: [], partial: false };
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!lookup || !options.getTripTerminals) throw new Error("Static schedules unavailable");
  const now = (options.now ?? Date.now)();
  const byPair = new Map<string, { routeId: string; stopId: string; calls: ScheduledCall[] }>();
  for (const call of await Effect.runPromise(lookup(wantedRoutes, stopIds))) {
    if (call.time < now - ASK_BEHIND_MS || call.time > now + ASK_AHEAD_MS) continue;
    if (!(options.stopIdsByRoute?.get(call.routeId)?.has(call.stopId) ?? true)) continue;
    const key = JSON.stringify([call.routeId, call.stopId]);
    const pair = byPair.get(key) ?? { routeId: call.routeId, stopId: call.stopId, calls: [] };
    pair.calls.push(call);
    byPair.set(key, pair);
  }
  const wait = ({ calls }: Pair) => Math.min(...calls.map((call) => Math.abs(call.time - now)));
  const wanted: Pair[] = [...byPair.values()]
    .filter(({ calls }) => calls.some((call) => call.boardable))
    .sort((a, b) => wait(a) - wait(b));
  const asked = wanted.slice(
    0,
    Math.max(0, Math.min(MAX_REQUESTS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const live: { pair: Pair; times: number[] }[] = [];
  let failed = 0,
    cause: unknown;
  const queue = asked.values();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (const pair of queue)
        try {
          const times = await readPair(feed, options, pair);
          if (times.length) live.push({ pair, times });
        } catch (error) {
          failed++;
          cause = error;
        }
    }),
  );
  if (asked.length && failed === asked.length)
    throw new Error("Stop estimates unavailable", { cause });
  const tripsByRoute = new Map<string, Set<string>>();
  for (const { pair } of live) {
    const ids = tripsByRoute.get(pair.routeId) ?? new Set<string>();
    for (const call of pair.calls) ids.add(call.tripId);
    tripsByRoute.set(pair.routeId, ids);
  }
  const trips = new Map([...tripsByRoute].map(([routeId, ids]) => [routeId, [...ids]]));
  if (options.warmTripFacts && trips.size) await Effect.runPromise(options.warmTripFacts(trips));
  const signs = new Map<string, string | undefined>();
  for (const [routeId, ids] of trips)
    for (const [tripId, { headsign }] of await Effect.runPromise(
      options.getTripTerminals(routeId, ids),
    ))
      signs.set(tripId, headsign?.trim());
  return {
    arrivals: live.flatMap(({ pair, times }) =>
      toArrivals(pair, times, (tripId) => signs.get(tripId)),
    ),
    partial: failed > 0 || asked.length < wanted.length,
  };
}

/** The service's positions carry no time, so the fleet has none. */
export function createRouteStopEtasRealtimeSource(
  options: Options & { readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { arrivals, partial } = filter?.vehiclesOnly
            ? { arrivals: [], partial: false }
            : await fetchRouteStopEtas(options.feed, { ...options, ...filter });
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
            message: "Stop estimates unavailable",
            cause,
          }),
      }),
  };
}
