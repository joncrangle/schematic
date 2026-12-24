import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import * as Effect from "effect/Effect";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import {
  RealtimeError,
  type RealtimeSource,
  type RealtimeFetchOptions,
} from "~/domain/surface/realtimeSource";
import type { RouteTopology } from "~/domain/surface/topologySource";
import { fetchBusTimeJsonArrivals, fetchBusTimeJsonVehicles } from "./bustimeJson";
import { pollBusTime, type BusTimeOptions } from "./bustimePoll";
import { decodeTextBoard } from "./bustimeTextBoard";
import { readRows } from "../vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "bustime" }>;
type XmlFeed = Extract<Feed, { format: "xml" }>;
type TextFeed = Extract<Feed, { format: "html" }>;
type RecordValue = Record<string, unknown>;
const parser = new XMLParser({
  parseTagValue: false,
  trimValues: true,
  isArray: (name) => name === "bus" || name === "pre",
});
function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid BusTime document");
  return value as RecordValue;
}
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function xml(bytes: Uint8Array): RecordValue {
  const source = new TextDecoder().decode(bytes);
  if (XMLValidator.validate(source) !== true || /<!DOCTYPE/iu.test(source))
    throw new Error("Invalid BusTime XML");
  return record(parser.parse(source));
}
function poll(feed: XmlFeed, path: string, options: BusTimeOptions) {
  return pollBusTime(feed, `${feed.url.replace(/\/+$/u, "")}/${path}`, options, xml);
}
function pollBoard(
  feed: XmlFeed | TextFeed,
  code: string,
  routeIds: readonly string[],
  options: BusTimeOptions,
) {
  const stop = encodeURIComponent(code);
  if (feed.format === "xml")
    return poll(
      feed,
      `getStopPredictions.jsp?stop=${stop}&route=${routeIds.map(encodeURIComponent).join(",")}&key=`,
      options,
    );
  return pollBusTime(
    feed,
    `${feed.url.replace(/\/+$/u, "")}/eta.jsp?route=---&direction=---&stop=---&findstop=on&id=${stop}`,
    options,
    (bytes, observedAt): RecordValue =>
      decodeTextBoard(new TextDecoder().decode(bytes), observedAt, feed.timeZone),
  );
}
/** The tracker's code for each timetable route, in both directions. */
function routeCodes(feed: Feed, routeIds: Iterable<string>) {
  const codes = new Map<string, string>(),
    ids = new Map<string, string>();
  for (const id of routeIds) {
    const code =
      "routeCodes" in feed && feed.routeCodes === "compact"
        ? id.replace(/\s+/gu, "").toUpperCase()
        : id;
    if (ids.has(code)) throw new Error("BusTime route code is ambiguous");
    codes.set(id, code);
    ids.set(code, id);
  }
  return { code: (id: string) => codes.get(id) ?? id, routeId: (code: string) => ids.get(code) };
}
const COMPASS = [
  "N",
  "NNE",
  "NE",
  "ENE",
  "E",
  "ESE",
  "SE",
  "SSE",
  "S",
  "SSW",
  "SW",
  "WSW",
  "W",
  "WNW",
  "NW",
  "NNW",
];
async function vehicles(
  feed: XmlFeed,
  options: BusTimeOptions,
  routes: readonly RouteTopology[],
  allowed: ReadonlySet<string>,
): Promise<{ vehicles: LiveVehiclePosition[]; partial: boolean }> {
  const { document, observedAt } = await poll(feed, "getBusesForRouteAll.jsp?key=", options);
  if (document.buses === "") return { vehicles: [], partial: false };
  const root = record(document.buses),
    codes = routeCodes(feed, allowed);
  if (root.error !== undefined) throw new Error("BusTime vehicle error");
  const rows = root.bus;
  if (!Array.isArray(rows)) throw new Error("Invalid BusTime vehicle array");
  const { items, partial } = readRows(rows, (value): LiveVehiclePosition | undefined => {
    const row = record(value),
      routeId = codes.routeId(text(row.rt));
    if (!routeId) return undefined;
    const vehicleId = text(row.id),
      latitude = Number(row.lat),
      longitude = Number(row.lon);
    if (
      !vehicleId ||
      !text(row.lat) ||
      !text(row.lon) ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180
    )
      throw new Error("Invalid BusTime vehicle fix");
    const compass = COMPASS.indexOf(text(row.dn)),
      bearing = compass < 0 ? undefined : compass * 22.5;
    return {
      vehicleId,
      routeId,
      latitude,
      longitude,
      bearing,
      directionId: inferVehicleDirectionFromTopology(routes, routeId, latitude, longitude, bearing),
      timestamp: observedAt,
    };
  });
  return {
    vehicles: [...new Map(items.map((vehicle) => [vehicle.vehicleId, vehicle])).values()],
    partial,
  };
}
function requestBudget(maxSubrequests: number | undefined): number {
  return Math.max(0, Math.min(40, Math.floor(maxSubrequests ?? 40)));
}
export async function fetchBusTimeArrivals(
  feed: Feed,
  options: BusTimeOptions & RealtimeFetchOptions,
  routes: readonly RouteTopology[] = [],
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested =
    options.stopIds ??
    new Set([...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]));
  if (!requested.size) return { arrivals: [], partial: false };
  if (!options.getSourceAgencyScope) throw new Error("BusTime static stop identities unavailable");
  const scope = await Effect.runPromise(options.getSourceAgencyScope());
  const codes = new Map<string, string>();
  for (const [code, ids] of scope.stopsByCode ?? []) if (ids.length === 1) codes.set(ids[0], code);
  const jobs = [...requested]
    .map((stopId) => {
      const code = codes.get(stopId);
      if (!code) throw new Error("BusTime stop code is missing or ambiguous");
      const routeIds = routes.length
        ? [
            ...new Set(
              routes
                .filter(
                  (route) =>
                    route.stops.some((stop) => stop.id === stopId) &&
                    (!options.routeIds?.size || options.routeIds.has(route.routeId)) &&
                    (!options.stopIdsByRoute?.size ||
                      options.stopIdsByRoute.get(route.routeId)?.has(stopId)),
                )
                .map((route) => route.routeId),
            ),
          ]
        : [...(options.routeIds ?? [])].filter((id) => scope.routeIds.has(id));
      return { stopId, code, routeIds };
    })
    .filter((job) => job.routeIds.length);
  const budget = requestBudget(options.maxSubrequests);
  if (feed.format === "json") return fetchBusTimeJsonArrivals(feed, options, routes, jobs, budget);
  const selected = jobs.slice(0, budget),
    codeOf = routeCodes(feed, scope.routeIds);
  const arrivals: ArrivalPrediction[] = [];
  let failed = 0,
    unreadable = false;
  for (let i = 0; i < selected.length; i += 4) {
    const results = await Promise.allSettled(
      selected.slice(i, i + 4).map(async ({ stopId, code, routeIds }) => {
        const { document, observedAt } = await pollBoard(
          feed,
          code,
          routeIds.map(codeOf.code),
          options,
        );
        const root = record(document.stop);
        if (root.error !== undefined || text(root.id) !== code)
          throw new Error("Invalid BusTime stop board");
        const rows = root.pre ?? [];
        if (!Array.isArray(rows)) throw new Error("Invalid BusTime prediction array");
        // Both say the stop has no bus coming.
        const quiet = ["No arrival times", "No service scheduled"];
        if (rows.length === 0 && !quiet.includes(text(root.noPredictionMessage)))
          throw new Error("Unrecognized empty BusTime board");
        return readRows(rows, (value): ArrivalPrediction | undefined => {
          const row = record(value),
            scheduled = text(row.scheduled);
          if (scheduled === "true") return undefined;
          if (scheduled !== "false") throw new Error("Missing BusTime live flag");
          const label = text(row.pt),
            due = label === "DUE" || label === "APPROACHING",
            // A delayed row carries no other time, so it cannot be shown as a departure.
            minutes = due ? 0 : Number(/^(\d+) MINS?$/u.exec(label)?.[1] ?? NaN);
          const routeId = codeOf.routeId(text(row.rn)),
            vehicleId = text(row.v);
          if (!Number.isFinite(minutes) || !vehicleId || vehicleId === "SCH")
            throw new Error("Invalid BusTime live countdown");
          if (!routeId || !routeIds.includes(routeId)) return undefined;
          const candidates = routes.filter(
            (route) => route.routeId === routeId && route.stops.some((stop) => stop.id === stopId),
          );
          const directionIds = new Set(candidates.map((route) => route.directionId));
          return {
            tripId: `bustime:${routeId}:${vehicleId}`,
            routeId,
            stopId,
            vehicleId,
            directionId: directionIds.size === 1 ? [...directionIds][0] : 0,
            directionInferred: true,
            // The page says where each bus goes, so the first stop of a drawn line ends none of them.
            ...(feed.format === "html" && { directionAuthoritative: true }),
            stopSequence: 0,
            // DUE remains imminent for one poll interval, without advancing on cache hits.
            predictedTime: observedAt + (due ? 30_000 : minutes * 60_000),
            delaySeconds: 0,
            scheduleRelationship: "SCHEDULED",
            isRealtime: true,
            // Some boards escape an ampersand twice.
            headsign: text(row.fd).replaceAll("&amp;", "&") || undefined,
          };
        });
      }),
    );
    for (const result of results)
      if (result.status === "fulfilled") {
        arrivals.push(...result.value.items);
        unreadable ||= result.value.partial;
      } else failed++;
  }
  if (selected.length && failed === selected.length)
    throw new Error("All BusTime stop boards failed");
  return { arrivals, partial: unreadable || failed > 0 || selected.length < jobs.length };
}
export function createBusTimeRealtimeSource(
  options: BusTimeOptions & { readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          if (!options.getSourceAgencyScope)
            throw new Error("BusTime static identities unavailable");
          const scope = await Effect.runPromise(options.getSourceAgencyScope());
          const allowed = new Set(
            [...scope.routeIds].filter((id) => !filter?.routeIds?.size || filter.routeIds.has(id)),
          );
          const feed = options.feed,
            noPositions =
              feed.format === "html" || (feed.format === "json" && feed.vehiclePositions === false),
            budget = requestBudget(filter?.maxSubrequests),
            // The JSON API batches routes; the XML board serves the whole network at once.
            vehicleRequests = noPositions
              ? 0
              : feed.format === "json"
                ? Math.min(budget, Math.ceil(allowed.size / (feed.routesPerRequest ?? 1)))
                : Math.min(budget, 1);
          const results = await Promise.allSettled([
            noPositions
              ? // The text pages and some proxies give no positions.
                Promise.resolve({ vehicles: [], partial: false })
              : feed.format === "json"
                ? fetchBusTimeJsonVehicles(
                    feed,
                    options,
                    topology.routes,
                    [...allowed],
                    vehicleRequests,
                  )
                : budget > 0
                  ? vehicles(feed, options, topology.routes, allowed)
                  : Promise.reject(new Error("BusTime vehicle budget exhausted")),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchBusTimeArrivals(
                  feed,
                  { ...options, ...filter, maxSubrequests: budget - vehicleRequests },
                  topology.routes,
                ),
          ]);
          const [fixes, calls] = results;
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (fixes.status === "rejected" && filter?.vehiclesOnly) throw fixes.reason;
          if (fixes.status === "rejected" && calls.status === "rejected") throw calls.reason;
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
            message: "BusTime realtime unavailable",
            cause,
          }),
      }),
  };
}
