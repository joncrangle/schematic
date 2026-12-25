import { directionLabelFor } from "~/domain/surface/direction";
import type { RouteTerminalLookup } from "~/domain/surface/boarding";
import { normalizeCardinalDirection } from "~/domain/surface/direction/cardinal";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import * as Effect from "effect/Effect";
import type { SourceAgencyScope, SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import {
  RealtimeError,
  type RealtimeSource,
  type RealtimeFetchOptions,
} from "~/domain/surface/realtimeSource";
import type { RouteTopology } from "~/domain/surface/topologySource";
import { resolveKeepAlive } from "../../http/afterResponse";
import { decodeMappedStationDepartures } from "../mappedStationDepartures";
import { readBearing, readRows } from "../vendorRows";
import { parseWallClock } from "../wallClock";
import {
  requestTripSparkJson,
  type TripSparkFeed,
  type TripSparkHttpOptions,
  type TripSparkSessionConfig,
} from "./tripsparkHttp";
interface Options extends TripSparkHttpOptions {
  readonly agencyId: string;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  /** How long to wait for the stop boards before also asking for the next times. */
  readonly quickAfterMs?: number;
  /** Proves from the timetable where a route ends, for next times that don't say. */
  readonly getRouteTerminals?: RouteTerminalLookup;
}
/**
 * A site computes a stop board when first asked, which can take ten seconds at a hub. Its home
 * page's next times answer in one to three, so a station stops waiting for the boards after this.
 */
export const TRIPSPARK_QUICK_AFTER_MS = 1_500;
/** A rider is never kept longer than this, though a board's read runs on so the next one has it. */
const RIDER_DEADLINE_MS = 8_000;
const STOP_BOARD_WAIT = { timeoutMs: 20_000, timeoutHoldsHost: false };
const ROUTE_KEYS_MS = 60 * 60_000;
/** A cancelled call may be listed a few minutes off its time on the next times. */
const SAME_CALL_MS = 3 * 60_000;

const LATE = Symbol("late");
/** The work's result, or `LATE` if it takes longer. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** When one route and direction was marked cancelled and running on a full stop board. */
interface ReadCalls {
  readonly cancelled: number[];
  readonly running: number[];
}
const cancellations = new WeakMap<typeof fetch, Map<string, ReadonlyMap<string, ReadCalls>>>();
function cancellationsFor(fetch_: typeof fetch) {
  let memory = cancellations.get(fetch_);
  if (!memory) cancellations.set(fetch_, (memory = new Map()));
  return memory;
}
const callGroup = (routeNumber: unknown, directionName: unknown) =>
  `${text(routeNumber)}|${text(directionName)}`;
function readCalls(payload: unknown): ReadonlyMap<string, ReadCalls> {
  const groups = new Map<string, ReadCalls>();
  for (const value of rows(record(payload).routeStopSchedules)) {
    if (!value || typeof value !== "object") continue;
    const route = value as Record<string, unknown>;
    if (!Array.isArray(route.stopTimes)) continue;
    const key = callGroup(route.routeNumber, route.directionName),
      group = groups.get(key) ?? { cancelled: [], running: [] };
    groups.set(key, group);
    for (const entry of route.stopTimes as unknown[]) {
      const call = entry as Record<string, unknown> | null;
      const time = Date.parse(text(call?.estimatedDepartTimeUtc ?? call?.scheduledDepartTimeUtc));
      if (Number.isFinite(time)) (call?.isCancelled ? group.cancelled : group.running).push(time);
    }
  }
  return groups;
}
/**
 * The next times less the calls known to be cancelled: one for each cancellation at most, and
 * none where a running call was listed as close to it, or two are equally close.
 */
function withoutCancelled(times: readonly number[], read: ReadCalls | undefined): Set<number> {
  const kept = new Set(times.keys());
  for (const cancelled of read?.cancelled ?? []) {
    const near = [...kept]
      .map((index) => ({ index, gap: Math.abs(times[index]! - cancelled) }))
      .filter(({ gap }) => gap <= SAME_CALL_MS)
      .sort((a, b) => a.gap - b.gap);
    const [closest, next] = near;
    if (!closest || next?.gap === closest.gap) continue;
    const at = times[closest.index]!;
    if (read!.running.some((time) => Math.abs(time - at) <= closest.gap)) continue;
    kept.delete(closest.index);
  }
  return kept;
}

interface SiteRoute {
  readonly shortName: string;
  readonly key: string;
  readonly directions: readonly { readonly key: string; readonly name: unknown }[];
}
const siteRoutes = new WeakMap<
  typeof fetch,
  Map<string, { readonly expires: number; readonly routes: readonly SiteRoute[] }>
>();
/** The site's own route and direction keys, which change only with its timetable. */
async function readSiteRoutes(
  feed: TripSparkSessionConfig,
  options: TripSparkHttpOptions,
): Promise<readonly SiteRoute[]> {
  let memory = siteRoutes.get(options.fetch);
  if (!memory) siteRoutes.set(options.fetch, (memory = new Map()));
  const now = (options.now ?? Date.now)(),
    hit = memory.get(feed.url);
  if (hit && hit.expires > now) return hit.routes;
  const base = record(await requestTripSparkJson(feed, "/RouteMap/GetBaseData/", options, {}));
  const routes = rows(base.routes).map((value): SiteRoute => {
    const route = record(value),
      key = text(route.key),
      shortName = text(route.shortName);
    const directions = rows(route.directionList).map((entry) => {
      const direction = record(record(entry).direction);
      if (!text(direction.key)) throw new Error("Invalid TripSpark route identity");
      return { key: text(direction.key), name: direction.name };
    });
    if (!key || !shortName) throw new Error("Invalid TripSpark route identity");
    return { key, shortName, directions };
  });
  memory.set(feed.url, { expires: now + ROUTE_KEYS_MS, routes });
  return routes;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid TripSpark record");
  return value as Record<string, unknown>;
}
function rows(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid TripSpark array");
  return value;
}
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
function routeId(raw: string, scope: Omit<SourceAgencyScope, "agencyIds">): string | undefined {
  // A rider site may pad a route number its GTFS doesn't: "05" for "5".
  const ids =
    scope.routesByShortName?.get(raw) ??
    scope.routesByShortName?.get(raw.replace(/^0+(?=\d)/u, ""));
  return ids?.length === 1 ? ids[0] : scope.routeIds.has(raw) ? raw : undefined;
}
function scopeFor(options: Options) {
  if (!options.getSourceAgencyScope) throw new Error("TripSpark pinned identities unavailable");
  return Effect.runPromise(options.getSourceAgencyScope());
}
const mapping = {
  routesPath: "routeStopSchedules",
  routeIdField: "routeNumber",
  departuresField: "stopTimes",
  timeField: "estimatedDepartTimeUtc",
  realtimeField: "isRealtime",
  cancelledField: "isCancelled",
  offRouteField: "isOffRoute",
  terminalField: "isLastPoint",
  tripIdField: "tripPointId",
  directionField: "directionName",
  headsignField: "destination",
};
/** Sorts a site's free-text direction name into a direction, a loop or the place it names. */
function readDirection(directionName: unknown, routeName: unknown) {
  const name = text(directionName);
  const bound = /^(in|out)\s*bound$/iu.exec(name)?.[1];
  if (bound) return { directionName: `${bound}bound` };
  if (/^cc?w$/iu.test(name))
    return {
      directionName: undefined,
      destination: /^cc/iu.test(name) ? "Counterclockwise" : "Clockwise",
    };
  // "Full Route", "Non-Peak" and "to/from Downtown & Mall" are sites' names for the whole circuit.
  if (/^(?:(?:regular\s+)?loop|(?:non-)?peak|full\s+route|to\s*\/\s*fro?m\b.*)$/iu.test(name))
    return { directionName: "loop" };
  // A bilingual site repeats the word, as in "North / Nord".
  const [compass, ...others] = new Set(name.split("/").map(normalizeCardinalDirection));
  if (compass && others.length === 0) return { directionName: compass };
  if (directionLabelFor(name)) return { directionName: name };
  const isPlace =
    /\p{L}{2}/u.test(name) && !text(routeName).toLowerCase().startsWith(name.toLowerCase());
  return { directionName: undefined, ...(isPlace ? { destination: name } : {}) };
}
/** Decodes a stop board row by row, so one unreadable departure costs only itself. */
function readBoard(payload: unknown, stopId: string) {
  const board = record(payload);
  const decode = (routeStopSchedules: unknown[]) =>
    decodeMappedStationDepartures({ ...board, routeStopSchedules }, stopId, mapping, undefined);
  const { items, partial } = readRows(
    rows(board.routeStopSchedules).flatMap((route) => {
      const times = (route as { stopTimes?: unknown } | null)?.stopTimes;
      return Array.isArray(times)
        ? times.map((time: unknown) => {
            const row = record(route);
            return {
              ...row,
              ...readDirection(row.directionName, row.routeName),
              stopTimes: [time],
            };
          })
        : [route];
    }),
    (row) => {
      decode([row]);
      return row;
    },
  );
  return { arrivals: decode(items), partial };
}
interface TripSparkArrivals {
  readonly arrivals: readonly ArrivalPrediction[];
  readonly partial: boolean;
  readonly replaces?: true;
}
export async function fetchTripSparkArrivals(
  feed: TripSparkFeed,
  options: Options & RealtimeFetchOptions,
  routes: readonly RouteTopology[] = [],
): Promise<TripSparkArrivals> {
  if (!options.stopIds?.size && !options.stopIdsByRoute?.size)
    return { arrivals: [], partial: false };
  const scope = await scopeFor(options),
    codes = new Map<string, string | undefined>();
  for (const [code, ids] of scope.stopsByCode ?? [])
    // A stop listed under two codes can't be asked for under either.
    if (ids.length === 1) codes.set(ids[0], codes.has(ids[0]) ? undefined : code);
  const requested = new Set([
    ...(options.stopIds ?? []),
    ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
  ]);
  // A feed with no stop_code at all numbers the rider site's stops by stop_id. A feed with
  // some codes doesn't, so there a stop_id could be another stop's code.
  const isNumberedById = scope.stopsByCode?.size === 0;
  const jobs = [...requested].flatMap((stopId) => {
    const code = isNumberedById ? stopId : codes.get(stopId);
    return code && scope.stopIds.has(stopId) ? [{ stopId, code }] : [];
  });
  if (!jobs.length) throw new Error("Missing TripSpark public stop code");
  const selected = jobs.slice(
    0,
    Math.max(0, Math.min(37, Math.floor(options.maxSubrequests ?? 37))),
  );
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: feed.dateTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date((options.now ?? Date.now)()));
  const unasked = jobs.length < requested.size || selected.length < jobs.length;
  /** The departures of one stop's payload that this read asked for. */
  const read = (payload: unknown, stopId: string) => {
    const board = readBoard(payload, stopId);
    const arrivals = board.arrivals
      .filter((a) => a.isRealtime)
      .flatMap((a) => {
        const id = routeId(a.routeId, scope);
        if (
          !id ||
          (options.routeIds?.size && !options.routeIds.has(id)) ||
          (options.stopIdsByRoute?.has(id) && !options.stopIdsByRoute.get(id)!.has(stopId))
        )
          return [];
        const candidates = routes.filter(
            (r) => r.routeId === id && r.stops.some((s) => s.id === stopId),
          ),
          directions = new Set(candidates.map((r) => r.directionId));
        return [
          {
            ...a,
            routeId: id,
            tripId: "tripspark:" + a.tripId,
            endsWithRoute: true as const,
            directionId: directions.size === 1 ? [...directions][0] : a.directionId,
            rawEntityId: "tripspark:" + a.rawEntityId,
          },
        ];
      });
    return { arrivals, partial: board.partial };
  };
  const lastRead = cancellationsFor(options.fetch);
  // Every read holds back only the stop that timed out; only one with a fallback waits longer.
  const wait = options.quickAfterMs === undefined ? { timeoutHoldsHost: false } : STOP_BOARD_WAIT;
  const readStopBoards = async () => {
    const arrivals: ArrivalPrediction[] = [];
    let failed = 0,
      partial = unasked;
    for (let i = 0; i < selected.length; i += 4) {
      const results = await Promise.allSettled(
        selected.slice(i, i + 4).map(async ({ stopId, code }) => {
          const payload = await requestTripSparkJson(
            feed,
            "/Schedule/GetStopEstimates",
            options,
            { stopCode: code, date },
            wait,
          );
          const board = read(payload, stopId);
          lastRead.set(`${feed.url}|${code}`, readCalls(payload));
          return board;
        }),
      );
      for (const result of results)
        if (result.status === "fulfilled") {
          arrivals.push(...result.value.arrivals);
          partial ||= result.value.partial;
        } else failed++;
    }
    if (selected.length && failed === selected.length)
      throw new Error("All TripSpark stop boards failed");
    return { arrivals, partial: partial || failed > 0 };
  };
  /**
   * Every stop in one request, as the site's home page asks. It names no cancelled or
   * terminating calls, so it is marked partial and the stop boards are preferred.
   */
  const readNextTimes = async () => {
    const directions = new Map<string, { routeNumber: string; directionName: unknown }>();
    /** Each asked stop, route and direction not yet answered. */
    const unanswered = new Set<string>();
    const asked = (await readSiteRoutes(feed, options)).flatMap((route) => {
      const id = routeId(route.shortName, scope);
      if (!id || (options.routeIds?.size && !options.routeIds.has(id))) return [];
      return route.directions.map((direction) => {
        directions.set(route.key + direction.key, {
          routeNumber: route.shortName,
          directionName: direction.name,
        });
        for (const { code } of selected) unanswered.add(`${route.key}|${direction.key}|${code}`);
        return {
          routeKey: route.key,
          nearbyStops: selected.map(({ code }) => ({
            stopCode: code,
            directionKey: direction.key,
          })),
        };
      });
    });
    if (!asked.length) throw new Error("No TripSpark route for this station");
    const wanted = unanswered.size;
    const answered = rows(
      await requestTripSparkJson(feed, "/Home/GetNextStopTimes", options, { routes: asked }),
    ).flatMap((value) => {
      const route = record(value);
      return rows(route.nearbyStops).map((entry) => {
        const stop = record(entry),
          direction = directions.get(text(route.routeKey) + text(stop.directionKey));
        if (!direction) throw new Error("Unasked TripSpark next times");
        const code = text(stop.stopCode);
        unanswered.delete(`${text(route.routeKey)}|${text(stop.directionKey)}|${code}`);
        const calls = rows(stop.nextStopTimes).map(record),
          times = calls.map((call) => Date.parse(text(call.estimatedDepartTimeUtc)));
        const kept = withoutCancelled(
          times,
          lastRead
            .get(`${feed.url}|${code}`)
            ?.get(callGroup(direction.routeNumber, direction.directionName)),
        );
        const stopTimes = calls.flatMap((call, index) =>
          kept.has(index)
            ? [{ ...call, tripPointId: `next:${text(stop.directionKey)}:${times[index]}` }]
            : [],
        );
        return { code, board: { ...direction, stopTimes } };
      });
    });
    if (unanswered.size === wanted) throw new Error("No asked stop in TripSpark next times");
    const boards = selected.map(({ stopId, code }) =>
      read(
        {
          routeStopSchedules: answered
            .filter((entry) => entry.code === code)
            .map((entry) => entry.board),
        },
        stopId,
      ),
    );
    const arrivals = boards.flatMap((board) => board.arrivals);
    // Without the timetable nothing proves a call ends here, so every call stays.
    const terminals =
      arrivals.length && options.getRouteTerminals
        ? await Effect.runPromise(
            options.getRouteTerminals([...new Set(arrivals.map((a) => a.routeId))]),
          ).catch(() => undefined)
        : undefined;
    return {
      arrivals: arrivals.filter((arrival) => {
        const end = terminals?.get(arrival.routeId);
        return !(
          end !== undefined &&
          end.stopId === arrival.stopId &&
          end.callsAtEnd === 1 &&
          !end.isCircuit &&
          (!end.patternEnds || end.patternEnds[0] !== end.patternEnds[1])
        );
      }),
      partial: true,
      // Only a whole board stands alone; one with gaps is added to the earlier read's.
      ...(unanswered.size ? {} : { replaces: true as const }),
    };
  };
  const boards: Promise<TripSparkArrivals> = readStopBoards();
  if (options.quickAfterMs === undefined || !selected.length) return boards;
  const inTime = await within(
    // A failed board read is left to the race below, which may still find the next times.
    boards.catch(() => undefined),
    options.quickAfterMs,
  );
  if (inTime && inTime !== LATE) return inTime;
  // The boards finish after the answer, so the next read has them.
  (await resolveKeepAlive())?.(boards.catch(() => undefined));
  const first = await within(
    Promise.any([boards, readNextTimes()]),
    RIDER_DEADLINE_MS - options.quickAfterMs,
  );
  if (first === LATE) throw new Error("TripSpark stop boards are slow");
  return first;
}
async function vehicles(
  feed: TripSparkFeed,
  options: Options,
  scope: Omit<SourceAgencyScope, "agencyIds">,
  routes: readonly RouteTopology[],
  filter?: RealtimeFetchOptions,
): Promise<{ vehicles: LiveVehiclePosition[]; partial: boolean }> {
  const base = record(await requestTripSparkJson(feed, "/RouteMap/GetBaseData/", options, {})),
    keyToId = new Map<string, string>();
  for (const item of rows(base.routes)) {
    const route = record(item),
      id = routeId(text(route.shortName), scope),
      key = text(route.key);
    if (!key || !text(route.shortName)) throw new Error("Invalid TripSpark route identity");
    if (id && (!filter?.routeIds?.size || filter.routeIds.has(id))) keyToId.set(key, id);
  }
  if (!keyToId.size) return { vehicles: [], partial: false };
  const body = new URLSearchParams();
  for (const key of keyToId.keys()) body.append("routeKeys", key);
  const payload = await requestTripSparkJson(feed, "/RouteMap/GetVehicles/", options, body);
  // Sites list vehicles either grouped by route and direction, or as one flat list.
  const fixes = rows(payload).flatMap((groupValue) => {
    const group = record(groupValue),
      id = keyToId.get(text(group.routeKey));
    if (!id) return [];
    const values =
      group.vehiclesByDirections === undefined
        ? [group]
        : rows(group.vehiclesByDirections).flatMap((direction) => rows(record(direction).vehicles));
    return values.map((value) => ({ id, value }));
  });
  const { items, partial } = readRows(fixes, ({ id, value }): LiveVehiclePosition | undefined => {
    const vehicle = record(value);
    if (vehicle.location == null) return undefined;
    const location = record(vehicle.location),
      vehicleId = text(vehicle.key),
      latitude = Number(location.latitude ?? NaN),
      longitude = Number(location.longitude ?? NaN),
      stamp = text(location.lastGpsDate),
      bearing = readBearing(location.heading);
    if (
      !vehicleId ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 ||
      !stamp
    )
      throw new Error("Invalid TripSpark vehicle fix");
    const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/u.test(stamp)
      ? Date.parse(stamp)
      : parseWallClock(stamp.replace("T", " "), feed.vehicleTimeZone);
    if (!Number.isFinite(timestamp) || timestamp > (options.now ?? Date.now)() + 60_000)
      throw new Error("Invalid TripSpark GPS timestamp");
    const directions = new Set(routes.filter((r) => r.routeId === id).map((r) => r.directionId));
    return {
      vehicleId,
      routeId: id,
      latitude,
      longitude,
      timestamp,
      directionId:
        directions.size === 1
          ? [...directions][0]
          : inferVehicleDirectionFromTopology(routes, id, latitude, longitude, bearing),
      ...(bearing === undefined ? {} : { bearing }),
    };
  });
  const found = new Map<string, LiveVehiclePosition>();
  for (const vehicle of items) {
    const previous = found.get(vehicle.vehicleId);
    if (!previous || previous.timestamp < vehicle.timestamp) found.set(vehicle.vehicleId, vehicle);
  }
  return { vehicles: [...found.values()], partial };
}
export function createTripSparkRealtimeSource(
  options: Options & { readonly feed: TripSparkFeed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const scope = await scopeFor(options),
            budget = Math.max(0, Math.min(40, Math.floor(filter?.maxSubrequests ?? 40)));
          if (budget < 3)
            return {
              agencyId: options.agencyId,
              updatedAt: (options.now ?? Date.now)(),
              arrivals: [],
              vehicles: [],
              partial: true,
            };
          const [fixes, calls] = await Promise.allSettled([
            vehicles(options.feed, options, scope, topology.routes, filter),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchTripSparkArrivals(
                  options.feed,
                  { ...options, ...filter, maxSubrequests: budget - 3 },
                  topology.routes,
                ),
          ]);
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (fixes.status === "rejected" && filter?.vehiclesOnly) throw fixes.reason;
          if (fixes.status === "rejected" && calls.status === "rejected")
            throw new Error("TripSpark live source unavailable");
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: fixes.status === "fulfilled" ? fixes.value.vehicles : [],
            arrivals: calls.status === "fulfilled" ? calls.value.arrivals : [],
            partial:
              fixes.status === "rejected" ||
              calls.status === "rejected" ||
              fixes.value.partial ||
              calls.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "TripSpark realtime unavailable",
            cause,
          }),
      }),
  };
}
