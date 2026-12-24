import { directionLabelFor } from "~/domain/surface/direction";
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
import { decodeMappedStationDepartures } from "../mappedStationDepartures";
import { readBearing, readRows } from "../vendorRows";
import { parseWallClock } from "../wallClock";
import {
  requestTripSparkJson,
  type TripSparkFeed,
  type TripSparkHttpOptions,
} from "./tripsparkHttp";
interface Options extends TripSparkHttpOptions {
  readonly agencyId: string;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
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
  // "Full Route" and "to/from Downtown & Mall" are sites' names for the whole circuit.
  if (/^(?:(?:regular\s+)?loop|full\s+route|to\s*\/\s*fro?m\b.*)$/iu.test(name))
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
export async function fetchTripSparkArrivals(
  feed: TripSparkFeed,
  options: Options & RealtimeFetchOptions,
  routes: readonly RouteTopology[] = [],
): Promise<{ arrivals: readonly ArrivalPrediction[]; partial: boolean }> {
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
  const arrivals: ArrivalPrediction[] = [];
  let failed = 0,
    unread = jobs.length < requested.size;
  for (let i = 0; i < selected.length; i += 4) {
    const results = await Promise.allSettled(
      selected.slice(i, i + 4).map(async ({ stopId, code }) => {
        const payload = await requestTripSparkJson(feed, "/Schedule/GetStopEstimates", options, {
          stopCode: code,
          date,
        });
        const board = readBoard(payload, stopId);
        unread ||= board.partial;
        return board.arrivals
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
      }),
    );
    for (const result of results)
      if (result.status === "fulfilled") arrivals.push(...result.value);
      else failed++;
  }
  if (selected.length && failed === selected.length)
    throw new Error("All TripSpark stop boards failed");
  return { arrivals, partial: unread || failed > 0 || selected.length < jobs.length };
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
