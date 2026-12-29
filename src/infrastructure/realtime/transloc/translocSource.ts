import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { fetchDecodedFeeds } from "../fetchDecodedFeeds";
import { createFeedPollingFetch } from "../feedPolling";
import { readBearing, readRows } from "../vendorRows";
import { listedDepartures } from "../timetableStandIns";

type Feed = Extract<RealtimeFeedConfig, { kind: "transloc" }>;
interface Options {
  readonly agencyId: string;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
}
const decodeStopRow = Schema.decodeUnknownSync(
  Schema.Struct({
    RouteId: Schema.Number,
    StopId: Schema.Number,
    RouteStopId: Schema.optional(Schema.Number),
    Times: Schema.Array(Schema.Unknown),
  }),
);
const decodeStopTime = Schema.decodeUnknownSync(
  Schema.Struct({
    EstimateTime: Schema.NullOr(Schema.String),
    VehicleId: Schema.NullOr(Schema.Number),
    IsDeparted: Schema.optional(Schema.Boolean),
  }),
);
const decodeVehicle = Schema.decodeUnknownSync(
  Schema.Struct({
    VehicleID: Schema.Number,
    RouteID: Schema.Number,
    Latitude: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    Longitude: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
    Heading: Schema.optional(Schema.Unknown),
    GroundSpeed: Schema.optional(Schema.Unknown),
    Seconds: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
    IsOnRoute: Schema.Boolean,
  }),
);
function epoch(value: string): number {
  const match = /^\/Date\((\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error("Invalid TransLoc epoch");
  return Number(match[1]);
}
async function poll<T>(
  feed: Feed,
  path: string,
  schema: Schema.Codec<T, unknown, never, never>,
  options: Options,
): Promise<{ data: T; observedAt: number }> {
  const url = `${feed.url.replace(/\/+$/, "")}/${path}`;
  let observedAt = (options.now ?? Date.now)();
  const pollingFetch = createFeedPollingFetch(
    [{ ...feed, url, pollIntervalSeconds: feed.pollIntervalSeconds ?? 30 }],
    { fetch: options.fetch, now: options.now, devProxyOrigin: options.devProxyOrigin },
  );
  const result = await Effect.runPromise(
    fetchDecodedFeeds(
      [
        {
          url,
          auth: feed.auth,
          format: "json",
          devProxyPrefix: feed.devProxyPrefix,
          decode: (bytes) =>
            Effect.try(() =>
              Schema.decodeUnknownSync(schema)(JSON.parse(new TextDecoder().decode(bytes))),
            ),
          mapError: (cause) => cause,
        },
      ],
      {
        fetch: (async (input, init) => {
          const response = await pollingFetch(input, init);
          const date = Date.parse(response.headers.get("Date") ?? "");
          observedAt = Number.isFinite(date) ? date : (options.now ?? Date.now)();
          return response;
        }) as typeof fetch,
        getSecret: options.getSecret,
        devProxyOrigin: options.devProxyOrigin,
        attempts: 1,
        timeoutMs: 8000,
      },
    ),
  );
  if (!result.usable.length) throw result.firstError;
  return { data: result.usable[0], observedAt };
}
export async function fetchTranslocArrivals(
  feed: Feed,
  options: Options & {
    readonly stopIds?: ReadonlySet<string>;
    readonly routeIds?: ReadonlySet<string>;
    readonly stopIdsByRoute?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly maxSubrequests?: number;
  },
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  if (options.maxSubrequests !== undefined && options.maxSubrequests < 1)
    return { arrivals: [], partial: true };
  const { data } = await poll(
    feed,
    `GetStopArrivalTimes?routeIds=${feed.routeIds.map(encodeURIComponent).join(",")}&version=2`,
    Schema.Array(Schema.Unknown),
    options,
  );
  const stops = readRows(data, (raw) => {
    const row = decodeStopRow(raw);
    if (!feed.routeIds.includes(String(row.RouteId))) return { ...row, Times: [], nativeStopId: 0 };
    const nativeStopId = row[feed.stopIdField ?? "StopId"];
    if (!Number.isSafeInteger(nativeStopId)) throw new Error("Missing TransLoc stop identity");
    return { ...row, nativeStopId };
  });
  const calls = readRows(
    stops.items.flatMap((row) => row.Times.map((raw) => ({ row, raw }))),
    ({ row, raw }) => {
      const time = decodeStopTime(raw);
      if (time.IsDeparted || (time.VehicleId ?? 0) <= 0 || time.EstimateTime === null)
        return undefined;
      return { row, vehicleId: time.VehicleId, predictedTime: epoch(time.EstimateTime) };
    },
  );
  const partial = stops.partial || calls.partial;
  const now = (options.now ?? Date.now)();
  const upcoming = calls.items.filter((call) => call.predictedTime >= now);
  if (feed.emptyArrivals === "error" && upcoming.length === 0)
    throw new Error("TransLoc live estimates unavailable");
  const arrivals: ArrivalPrediction[] = [];
  const seen = new Set<string>();
  for (const { row, vehicleId, predictedTime } of upcoming) {
    const routeId = `${feed.idPrefix ?? ""}${row.RouteId}`;
    const stopId = `${feed.idPrefix ?? ""}${row.nativeStopId}`;
    const wanted = options.stopIdsByRoute?.get(routeId) ?? options.stopIds;
    if (
      (options.routeIds?.size && !options.routeIds.has(routeId)) ||
      (wanted?.size && !wanted.has(stopId))
    )
      continue;
    const identity = JSON.stringify([routeId, stopId, vehicleId, predictedTime]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    arrivals.push({
      tripId: `transloc:${row.RouteId}:${vehicleId}`,
      routeId,
      stopId,
      vehicleId: String(vehicleId),
      directionId: 0,
      directionInferred: true,
      runsWholeLine: true,
      endsWithRoute: true,
      stopSequence: 0,
      predictedTime,
      delaySeconds: 0,
      scheduleRelationship: "SCHEDULED",
      isRealtime: true,
    });
  }
  const listed = await listedDepartures(
    feed,
    options.getScheduledStopTimes?.callsAt,
    arrivals,
    now,
  );
  return { arrivals: [...listed.arrivals], partial: partial || listed.partial };
}
async function vehicles(feed: Feed, options: Options, filter?: RealtimeFetchOptions) {
  const { data, observedAt } = await poll(
    feed,
    "GetMapVehiclePoints?isPublicMap=true",
    Schema.Array(Schema.Unknown),
    options,
  );
  const now = (options.now ?? Date.now)();
  return readRows(data, (row): LiveVehiclePosition | undefined => {
    const v = decodeVehicle(row);
    // Vendor epochs can drift by hours; GPS age is anchored to the cached HTTP observation.
    const timestamp = observedAt - v.Seconds * 1000;
    const routeId =
      v.IsOnRoute && feed.routeIds.includes(String(v.RouteID))
        ? `${feed.idPrefix ?? ""}${v.RouteID}`
        : "";
    if (
      (routeId && filter?.routeIds?.size && !filter.routeIds.has(routeId)) ||
      now - timestamp > 300_000 ||
      timestamp > now + 60_000
    )
      return undefined;
    return {
      vehicleId: String(v.VehicleID),
      routeId,
      directionId: 0,
      latitude: v.Latitude,
      longitude: v.Longitude,
      bearing: readBearing(v.Heading),
      speed: typeof v.GroundSpeed === "number" ? v.GroundSpeed : undefined,
      timestamp,
    };
  });
}
export function createTranslocRealtimeSource(
  options: Options & { readonly feed: Feed },
): RealtimeSource {
  const { feed } = options;
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? 40));
          const [positions, predictions] = await Promise.allSettled([
            budget > 1
              ? vehicles(feed, options, filter)
              : Promise.reject(new Error("Vehicle request budget exhausted")),
            fetchTranslocArrivals(feed, {
              ...options,
              ...filter,
              maxSubrequests: Math.min(1, budget),
            }),
          ]);
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (positions.status === "rejected" && filter?.vehiclesOnly) throw positions.reason;
          if (positions.status === "rejected" && predictions.status === "rejected")
            throw predictions.reason;
          const now = (options.now ?? Date.now)();
          return {
            agencyId: options.agencyId,
            updatedAt: now,
            vehicles: positions.status === "fulfilled" ? positions.value.items : [],
            arrivals: predictions.status === "fulfilled" ? predictions.value.arrivals : [],
            partial:
              positions.status === "rejected" ||
              predictions.status === "rejected" ||
              positions.value.partial ||
              predictions.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "TransLoc realtime unavailable",
            cause,
          }),
      }),
  };
}
