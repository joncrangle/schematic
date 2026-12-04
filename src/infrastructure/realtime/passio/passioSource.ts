import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeSource,
  type RealtimeFetchOptions,
} from "~/domain/surface/realtimeSource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { parseWallClock } from "../wallClock";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "passio" }>;
type BoardFeed = Extract<RealtimeFeedConfig, { kind: "passio_boards" }>;
/** One request answers many stops; keeping them together spares the publisher a burst. */
const BOARD_STOPS_PER_REQUEST = 200;
const identity = Schema.Union([Schema.String, Schema.Number]);
const etaRowSchema = Schema.Struct({
  busId: Schema.Number,
  tripId: identity,
  routeId: identity,
  routeGroupId: Schema.optional(identity),
  etaUtc: Schema.Number,
  etaR: Schema.optional(identity),
  created: Schema.String,
  outdated: identity,
  OOS: identity,
  error: Schema.Unknown,
  theStop: Schema.Struct({ stopId: identity, position: Schema.optional(identity) }),
});
const etaSchema = Schema.Struct({
  ETAs: Schema.Record(Schema.String, Schema.Array(etaRowSchema)),
});
/** Board rows are decoded one at a time, so one malformed row cannot blank every stop. */
const boardSchema = Schema.Struct({
  ETAs: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeEtaRow = Schema.decodeUnknownSync(etaRowSchema);
type EtaRow = typeof etaRowSchema.Type;
/** A refused or unreadable board is left alone for one poll, so callers don't retry into a throttle. */
const refusedBoards = new WeakMap<BoardFeed, number>();
function staleRow(row: EtaRow, timeZone: string, now: number): boolean {
  const updated = parseWallClock(row.created, timeZone);
  return (
    Number(row.outdated) !== 0 ||
    Number(row.OOS) !== 0 ||
    now - updated > 180000 ||
    updated > now + 60000
  );
}
function toArrival(
  row: EtaRow,
  routeId: string,
  stopId: string,
  stopSequence: number,
  predictedTime = row.etaUtc * 1000,
): ArrivalPrediction {
  if (String(row.theStop.stopId) !== stopId)
    throw new Error("Passio response stop identity mismatch");
  return {
    tripId: String(row.tripId),
    routeId,
    stopId,
    vehicleId: String(row.busId),
    directionId: 0,
    directionInferred: true,
    stopSequence,
    predictedTime,
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: true,
  };
}
const distinctArrivals = (arrivals: readonly ArrivalPrediction[]) => [
  ...new Map(
    arrivals.map((a) => [JSON.stringify([a.tripId, a.stopId, a.predictedTime]), a]),
  ).values(),
];
export function decodePassioEtas(
  body: unknown,
  routeMap: Readonly<Record<string, string>>,
  timeZone: string,
  now: number,
): ArrivalPrediction[] {
  const data = Schema.decodeUnknownSync(etaSchema)(body);
  const arrivals: ArrivalPrediction[] = [];
  for (const [stopId, rows] of Object.entries(data.ETAs))
    for (const row of rows) {
      const routeId = routeMap[String(row.routeId)];
      if (!routeId || row.error != null || staleRow(row, timeZone, now) || row.etaUtc * 1000 < now)
        continue;
      arrivals.push(toArrival(row, routeId, stopId, 0));
    }
  return distinctArrivals(arrivals);
}
/**
 * Departures exactly as the operator's boards print them: every row with a time counts, whatever
 * notice it carries, and routes join the static feed by the board's route group.
 */
export async function fetchPassioBoardArrivals(
  feed: BoardFeed,
  options: VendorOptions & RealtimeFetchOptions & { readonly requestStopIds?: ReadonlySet<string> },
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const wanted = options.stopIds ?? new Set<string>();
  const asked = [...new Set([...(options.requestStopIds ?? []), ...wanted])].sort();
  // Chunks are cut from the whole request set so their URLs match across callers.
  const chunks = Array.from(
    { length: Math.ceil(asked.length / BOARD_STOPS_PER_REQUEST) },
    (_, index) =>
      asked.slice(index * BOARD_STOPS_PER_REQUEST, (index + 1) * BOARD_STOPS_PER_REQUEST),
  ).filter((stops) => stops.some((stopId) => wanted.has(stopId)));
  const selected = chunks.slice(0, Math.max(0, Math.floor(options.maxSubrequests ?? 40)));
  const interval = (feed.pollIntervalSeconds ?? 30) * 1000;
  const clock = options.now ?? Date.now;
  const arrivals: ArrivalPrediction[] = [];
  let read = 0,
    incomplete = selected.length < chunks.length,
    cause: unknown;
  for (const stops of selected) {
    const refusedAt = refusedBoards.get(feed);
    if (refusedAt !== undefined && clock() >= refusedAt && clock() - refusedAt < interval) break;
    let boards: Readonly<Record<string, unknown>>;
    try {
      const url = new URL(feed.url);
      for (const [key, value] of Object.entries({
        eta: "3",
        deviceId: "0",
        stopIds: stops.join(","),
        userId: feed.userId,
      }))
        url.searchParams.set(key, value);
      const body = await readVendorDocument(options, url.href, { interval: interval / 1000 });
      boards = Schema.decodeUnknownSync(boardSchema)(body).ETAs;
    } catch (error) {
      cause = error;
      refusedBoards.set(feed, clock());
      continue;
    }
    const now = clock();
    let rows = 0,
      malformed = 0;
    for (const [stopId, listed] of Object.entries(boards)) {
      // A network with no vehicles answers with a placeholder under a stop id nobody asks for.
      if (!wanted.has(stopId)) continue;
      for (const value of Array.isArray(listed) ? listed : [listed]) {
        rows++;
        try {
          const row = decodeEtaRow(value);
          // The board prints no time for this row, so it lists no departure.
          if (row.etaR === "") continue;
          const routeId = row.routeGroupId === undefined ? "" : String(row.routeGroupId);
          if (routeId && options.routeIds?.size && !options.routeIds.has(routeId)) continue;
          if (!routeId || staleRow(row, feed.timeZone, now)) {
            incomplete = true;
            continue;
          }
          // The pattern position tells a loop's first call from the arrival that ends it.
          const position = Number(row.theStop.position);
          if (row.etaUtc * 1000 < now - interval) continue;
          // A bus the board still lists as arriving stays due, or a dwelling bus would vanish.
          const due = Math.max(row.etaUtc * 1000, now + interval);
          const arrival = toArrival(
            row,
            routeId,
            stopId,
            Number.isInteger(position) ? position : 0,
            due,
          );
          // The board signs some trip ids negative; the trip itself is the static one.
          arrivals.push({ ...arrival, tripId: arrival.tripId.replace(/^-/, "") });
        } catch (error) {
          malformed++;
          cause = error;
        }
      }
    }
    if (malformed > 0) incomplete = true;
    // A response with nothing legible for these stops is no read at all.
    if (rows === 0 || malformed < rows) read++;
  }
  if (chunks.length > 0 && read === 0)
    throw new Error("Passio departure boards unavailable", { cause });
  return { arrivals: distinctArrivals(arrivals), partial: read < selected.length || incomplete };
}
export async function fetchPassioArrivals(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requests = Object.entries(feed.stopRoutes)
    .filter(
      ([stopId, patterns]) =>
        (!options.stopIds?.size || options.stopIds.has(stopId)) &&
        patterns.some((pattern) => {
          const routeId = feed.routeMap[pattern];
          return (
            routeId &&
            (!options.routeIds?.size || options.routeIds.has(routeId)) &&
            (!options.stopIdsByRoute?.get(routeId)?.size ||
              options.stopIdsByRoute.get(routeId)!.has(stopId))
          );
        }),
    )
    .map(([stopId]) => stopId);
  const selected = requests.slice(0, Math.max(0, Math.floor(options.maxSubrequests ?? 40)));
  const arrivals: ArrivalPrediction[] = [];
  let failed = 0;
  for (const request of selected) {
    try {
      const url = new URL(feed.url);
      // Omitting routeId asks the public board for every live pattern serving this stop.
      for (const [key, value] of Object.entries({
        eta: "3",
        deviceId: "0",
        stopIds: request,
        userId: feed.userId,
      }))
        url.searchParams.set(key, value);
      const data = await readVendorDocument(options, url.href, {
        interval: feed.pollIntervalSeconds ?? 30,
      });
      const decoded = Schema.decodeUnknownSync(etaSchema)(data);
      const now = (options.now ?? Date.now)();
      const unusable = Object.values(decoded.ETAs)
        .flat()
        .some(
          (row) =>
            !feed.routeMap[String(row.routeId)] ||
            row.error != null ||
            staleRow(row, feed.timeZone, now),
        );
      const predictions = decodePassioEtas(data, feed.routeMap, feed.timeZone, now);
      if (unusable) failed++;
      arrivals.push(
        ...predictions.filter(
          (a) =>
            a.stopId === request &&
            (!options.routeIds?.size || options.routeIds.has(a.routeId)) &&
            (!options.stopIdsByRoute?.get(a.routeId)?.size ||
              options.stopIdsByRoute.get(a.routeId)!.has(a.stopId!)),
        ),
      );
    } catch {
      failed++;
    }
  }
  if (selected.length && failed === selected.length && arrivals.length === 0)
    throw new Error("Passio departure boards unavailable");
  return {
    arrivals: distinctArrivals(arrivals),
    partial: failed > 0 || selected.length < requests.length,
  };
}
const busSchema = Schema.Struct({
  buses: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        busId: Schema.Number,
        userId: identity,
        routeId: identity,
        tripId: identity,
        latitude: Schema.String,
        longitude: Schema.String,
        calculatedCourse: Schema.String,
        created: Schema.String,
        outdated: identity,
        outOfService: identity,
      }),
    ),
  ),
});
async function vehicles(
  feed: Feed,
  options: VendorOptions,
  filter?: RealtimeFetchOptions,
): Promise<LiveVehiclePosition[]> {
  const data = Schema.decodeUnknownSync(busSchema)(
    await readVendorDocument(options, `${feed.url}?getBuses=1&deviceId=0`, {
      form: new URLSearchParams({
        json: JSON.stringify({ s0: Number(feed.userId), sA: 1 }),
      }).toString(),
      interval: feed.pollIntervalSeconds ?? 30,
    }),
  );
  const now = (options.now ?? Date.now)();
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: feed.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const unique = new Map<string, LiveVehiclePosition>();
  for (const rows of Object.values(data.buses))
    for (const row of rows) {
      const routeId = feed.routeMap[String(row.routeId)];
      if (
        String(row.userId) !== feed.userId ||
        !routeId ||
        Number(row.outdated) ||
        Number(row.outOfService) ||
        (filter?.routeIds?.size && !filter.routeIds.has(routeId))
      )
        continue;
      const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/.exec(row.created);
      if (!match) throw new Error("Invalid Passio vehicle observation time");
      const hour = (Number(match[1]) % 12) + (match[3] === "PM" ? 12 : 0);
      let timestamp = parseWallClock(
        `${date} ${String(hour).padStart(2, "0")}:${match[2]}:00`,
        feed.timeZone,
      );
      if (timestamp > now + 12 * 3600000) timestamp -= 86400000;
      const latitude = Number(row.latitude),
        longitude = Number(row.longitude);
      if (
        now - timestamp > 180000 ||
        timestamp > now + 60000 ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 ||
        Math.abs(longitude) > 180
      )
        continue;
      const vehicleId = String(row.busId);
      const previous = unique.get(vehicleId);
      if (!previous || previous.timestamp < timestamp)
        unique.set(vehicleId, {
          vehicleId,
          tripId: String(row.tripId),
          routeId,
          directionId: 0,
          latitude,
          longitude,
          bearing: Number(row.calculatedCourse),
          timestamp,
        });
    }
  return [...unique.values()];
}
export function createPassioRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? 12));
          const [v, a] = await Promise.allSettled([
            budget > 0
              ? vehicles(options.feed, options, filter)
              : Promise.reject(new Error("Vehicle budget exhausted")),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchPassioArrivals(options.feed, {
                  ...options,
                  ...filter,
                  maxSubrequests: Math.max(0, budget - 1),
                }),
          ]);
          if (v.status === "rejected" && a.status === "rejected") throw a.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: v.status === "fulfilled" ? v.value : [],
            arrivals: a.status === "fulfilled" ? a.value.arrivals : [],
            partial: v.status === "rejected" || a.status === "rejected" || a.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Passio realtime unavailable",
            cause,
          }),
      }),
  };
}
