import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { blockTripKey, type BlockTrip, type BlockTripRequest } from "~/domain/surface/boarding";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { readBearing, readRows } from "../vendorRows";
import { parseWallClock } from "../wallClock";
import { pollBusTime, type BusTimeOptions } from "./bustimePoll";

export type BusTimeJsonFeed = Extract<RealtimeFeedConfig, { kind: "bustime"; format: "json" }>;

type RecordValue = Record<string, unknown>;
const QUIET_STOP_MESSAGES = new Set(["No arrival times", "No service scheduled"]);
/** A route with no buses, or a stop with nothing due, though an unknown stop reads the same. */
const NO_DATA_MESSAGE = "No data found for parameter";
/** Dynamic actions after which the bus no longer serves the call: cancelled and expressed past. */
const UNSERVED_ACTIONS = new Set([1, 4]);
const DISCHARGE_ONLY_FLAG = 2;
const MAX_AGE_MS = 5 * 60_000;
const IMMINENT_MS = 30_000;
const CONCURRENCY = 4;

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid BusTime document");
  return value as RecordValue;
}
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? `${value}` : "";
}
function envelope(bytes: Uint8Array, key: "prd" | "vehicle") {
  const root = record(record(JSON.parse(new TextDecoder().decode(bytes)))["bustime-response"]);
  if (root[key] === undefined && root.error === undefined)
    throw new Error("Unrecognized empty BusTime document");
  const rows = root[key] ?? [],
    errors = root.error ?? [];
  if (!Array.isArray(rows) || !Array.isArray(errors)) throw new Error("Invalid BusTime array");
  return { rows, errors: errors.map(record) };
}
function localTime(value: unknown, timeZone: string, observedAt: number): number {
  const match = /^(\d{4})(\d{2})(\d{2}) (\d{2}:\d{2})(:\d{2})?$/u.exec(text(value));
  if (!match) throw new Error("Invalid BusTime timestamp");
  return parseWallClock(
    `${match[1]}-${match[2]}-${match[3]} ${match[4]}${match[5] ?? ":00"}`,
    timeZone,
    observedAt,
  );
}
function requestUrl(feed: BusTimeJsonFeed, method: string, parameter: string, ids: string[]) {
  const base = feed.url.replace(/\/+$/u, ""),
    query = `${parameter}=${ids.map(encodeURIComponent).join(",")}`;
  return feed.methodParameter
    ? `${base}?${encodeURIComponent(feed.methodParameter)}=${method}&${query}`
    : `${base}/${method}?format=json&${query}`;
}
function chunks<T>(values: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );
}
async function settleInBatches<T, R>(values: readonly T[], run: (value: T) => Promise<R>) {
  const results: PromiseSettledResult<R>[] = [];
  for (let i = 0; i < values.length; i += CONCURRENCY)
    results.push(...(await Promise.allSettled(values.slice(i, i + CONCURRENCY).map(run))));
  return results;
}
function blockRequest(row: RecordValue, routeId: string): BlockTripRequest | undefined {
  const blockId = text(row.tablockid),
    date = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text(row.stsd)),
    startSeconds = row.stst;
  return blockId && date && typeof startSeconds === "number" && Number.isInteger(startSeconds)
    ? { routeId, blockId, startSeconds, serviceDate: date.slice(1).join("") }
    : undefined;
}
/** A failed static lookup keeps live calls visible under vendor identities, marked partial. */
async function joinTrips(
  feed: BusTimeJsonFeed,
  options: BusTimeOptions,
  requests: readonly (BlockTripRequest | undefined)[],
): Promise<{ trips: ReadonlyMap<string, BlockTrip>; failed: boolean }> {
  const none = new Map<string, BlockTrip>(),
    wanted = requests.filter((request) => request !== undefined);
  if (!feed.tripJoin || !wanted.length) return { trips: none, failed: false };
  if (!options.getTripsByBlockStart) return { trips: none, failed: true };
  return Effect.runPromise(
    options.getTripsByBlockStart(wanted).pipe(
      Effect.map((trips) => ({ trips, failed: false })),
      Effect.catch(() => Effect.succeed({ trips: none, failed: true })),
    ),
  );
}
function identity(
  feed: BusTimeJsonFeed,
  routeId: string,
  vehicleId: string,
  request: BlockTripRequest | undefined,
  trips: ReadonlyMap<string, BlockTrip>,
) {
  const trip = request ? trips.get(blockTripKey(request)) : undefined;
  return {
    trip,
    // An unmatched block keeps its later runs distinct from the one the bus is serving now.
    tripId:
      trip?.tripId ??
      (feed.tripJoin && request
        ? `bustime:${routeId}:${request.blockId}:${request.startSeconds}`
        : `bustime:${routeId}:${vehicleId}`),
  };
}

export async function fetchBusTimeJsonVehicles(
  feed: BusTimeJsonFeed,
  options: BusTimeOptions,
  routes: readonly RouteTopology[],
  routeIds: readonly string[],
  maxRequests: number,
): Promise<{ vehicles: LiveVehiclePosition[]; partial: boolean }> {
  const batches = chunks([...routeIds].sort(), feed.routesPerRequest ?? 1),
    selected = batches.slice(0, maxRequests);
  if (batches.length && !selected.length) throw new Error("BusTime vehicle budget exhausted");
  const results = await settleInBatches(selected, async (batch) => {
    const { document, observedAt } = await pollBusTime(
      feed,
      requestUrl(feed, "getvehicles", "rt", batch),
      options,
      (bytes) => envelope(bytes, "vehicle"),
    );
    if (document.errors.some((error) => !text(error.rt) || text(error.msg) !== NO_DATA_MESSAGE))
      throw new Error("BusTime vehicle error");
    return readRows(document.rows, (value) => {
      const row = record(value),
        routeId = text(row.rt);
      if (!batch.includes(routeId)) return undefined;
      const vehicleId = text(row.vid),
        latitude = Number(text(row.lat) || NaN),
        longitude = Number(text(row.lon) || NaN);
      if (!vehicleId || !(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180))
        throw new Error("Invalid BusTime vehicle fix");
      const timestamp = localTime(row.tmstmp, feed.timeZone, observedAt);
      if (observedAt - timestamp > MAX_AGE_MS) return undefined;
      return {
        vehicleId,
        routeId,
        latitude,
        longitude,
        bearing: readBearing(row.hdg),
        timestamp,
        request: blockRequest(row, routeId),
      };
    });
  });
  const reads = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const rows = reads.flatMap((read) => read.items);
  const failed = results.filter((result) => result.status === "rejected");
  // A failed batch beside quiet ones is no proof that the network has no buses.
  if (failed.length && !rows.length) throw failed[0].reason;
  const join = await joinTrips(
    feed,
    options,
    rows.map((row) => row.request),
  );
  const vehicles = rows.map(({ request, ...row }): LiveVehiclePosition => {
    const { trip, tripId } = identity(feed, row.routeId, row.vehicleId, request, join.trips);
    return {
      ...row,
      tripId,
      directionId:
        trip?.directionId ??
        inferVehicleDirectionFromTopology(
          routes,
          row.routeId,
          row.latitude,
          row.longitude,
          row.bearing,
        ),
    };
  });
  return {
    vehicles: [...new Map(vehicles.map((vehicle) => [vehicle.vehicleId, vehicle])).values()],
    partial:
      join.failed ||
      failed.length > 0 ||
      reads.some((read) => read.partial) ||
      selected.length < batches.length,
  };
}

export interface BusTimeStopJob {
  readonly stopId: string;
  readonly code: string;
  readonly routeIds: readonly string[];
}

export async function fetchBusTimeJsonArrivals(
  feed: BusTimeJsonFeed,
  options: BusTimeOptions,
  routes: readonly RouteTopology[],
  jobs: readonly BusTimeStopJob[],
  maxRequests: number,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  // Sorted codes keep one stop set on one cached URL.
  const batches = chunks(
      [...jobs].sort((a, b) => a.code.localeCompare(b.code)),
      feed.stopsPerRequest ?? 1,
    ),
    selected = batches.slice(0, maxRequests);
  const results = await settleInBatches(selected, async (batch) => {
    const byCode = new Map(batch.map((job) => [job.code, job]));
    const { document, observedAt } = await pollBusTime(
      feed,
      requestUrl(feed, feed.predictionsMethod ?? "getpredictions", "stpid", [...byCode.keys()]),
      options,
      (bytes) => envelope(bytes, "prd"),
    );
    const answered = new Set<string>(),
      rejected = new Set<string>();
    for (const error of document.errors) {
      const code = text(error.stpid);
      if (!byCode.has(code)) throw new Error("BusTime prediction error");
      // Requested stops come from the static feed, so beside another stop's calls it is quiet.
      const quiet =
        QUIET_STOP_MESSAGES.has(text(error.msg)) ||
        (text(error.msg) === NO_DATA_MESSAGE && document.rows.length > 0);
      (quiet ? answered : rejected).add(code);
    }
    let incomplete = false;
    const calls = document.rows.map(record).flatMap((row) => {
      const job = byCode.get(text(row.stpid));
      if (!job) throw new Error("BusTime prediction for an unrequested stop");
      answered.add(job.code);
      const routeId = text(row.rt),
        vehicleId = text(row.vid);
      // A call without an assigned vehicle restates the timetable.
      if (
        !job.routeIds.includes(routeId) ||
        !vehicleId ||
        UNSERVED_ACTIONS.has(Number(row.dyn)) ||
        row.flagstop === DISCHARGE_ONLY_FLAG
      )
        return [];
      // A delayed call has no usable countdown, as on the XML board.
      const delayed = text(row.prdctdn) === "DLY" || row.dly === true;
      if (delayed || observedAt - localTime(row.tmstmp, feed.timeZone, observedAt) > MAX_AGE_MS) {
        incomplete = true;
        return [];
      }
      const time = localTime(row.prdtm, feed.timeZone, observedAt);
      return [
        {
          routeId,
          vehicleId,
          stopId: job.stopId,
          // DUE remains imminent for one poll interval, without advancing on cache hits.
          predictedTime:
            text(row.prdctdn) === "DUE" ? Math.max(time, observedAt + IMMINENT_MS) : time,
          departureConfirmed: text(row.typ) === "D" ? true : undefined,
          headsign: text(row.des) || undefined,
          request: blockRequest(row, routeId),
        },
      ];
    });
    const failedStops = batch.filter(
      (job) => rejected.has(job.code) || !answered.has(job.code),
    ).length;
    if (failedStops === batch.length) throw new Error("Invalid BusTime stop board");
    return { calls, partial: incomplete || failedStops > 0 };
  });
  const boards = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (selected.length && !boards.length) throw new Error("All BusTime stop boards failed");
  const calls = boards.flatMap((board) => board.calls);
  const join = await joinTrips(
    feed,
    options,
    calls.map((call) => call.request),
  );
  // An unmatched call has no static trip to check its boarding rules against.
  const kept =
    feed.tripJoin && !join.failed
      ? calls.filter(({ request }) => request && join.trips.has(blockTripKey(request)))
      : calls;
  const arrivals = kept.map(({ request, ...call }): ArrivalPrediction => {
    const { trip, tripId } = identity(feed, call.routeId, call.vehicleId, request, join.trips);
    const directions = new Set(
      routes
        .filter(
          (route) =>
            route.routeId === call.routeId && route.stops.some((stop) => stop.id === call.stopId),
        )
        .map((route) => route.directionId),
    );
    return {
      ...call,
      tripId,
      directionId: trip?.directionId ?? (directions.size === 1 ? [...directions][0] : 0),
      directionInferred: !trip,
      stopSequence: 0,
      delaySeconds: 0,
      scheduleRelationship: "SCHEDULED",
      isRealtime: true,
    };
  });
  return {
    arrivals,
    partial:
      join.failed ||
      kept.length < calls.length ||
      selected.length < batches.length ||
      boards.length < selected.length ||
      boards.some((board) => board.partial),
  };
}
