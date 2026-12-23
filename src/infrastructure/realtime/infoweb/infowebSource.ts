import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import type { VendorOptions } from "../vendorDocument";
import { readRows } from "../vendorRows";
import { boardRequest, callInfoWeb, CONCURRENCY, nearestInstant } from "./infowebHttp";

type Feed = Extract<RealtimeFeedConfig, { kind: "infoweb" }>;
interface Options extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
}

/** Each board can cost a fetch plus two edge-cache calls. */
const MAX_BOARDS_PER_READ = 14;
/** Far more rows than a stop has live, so a busy one is never cut short. */
const MAX_ROWS = 100;
/** Timetables print whole minutes, while planners may keep the seconds. */
const SAME_CALL_MS = 60_000;
const CANCELLED = 4;

const identity = Schema.Union([Schema.String, Schema.Number]);
const Board = Schema.Struct({
  StopTimeResult: Schema.Tuple([
    Schema.Struct({
      Lines: Schema.optional(
        Schema.Array(Schema.Struct({ Fault: Schema.optional(Schema.Unknown) })),
      ),
      StopTimesOutput: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ]),
  /** Sent only with something to say, such as why there are no departures. */
  Validation: Schema.optional(
    Schema.Array(Schema.Struct({ Message: Schema.optional(Schema.String) })),
  ),
});
const Row = Schema.Struct({
  LineAbbr: Schema.String,
  StopPublicId: identity,
  TripId: identity,
  /** Scheduled time, in seconds of the local day. */
  ETimeUnadjusted: Schema.Number,
  DestinationSign: Schema.optional(Schema.String),
  /** Predicted time in the same form. Absent, or null, for a bus the planner doesn't track. */
  RealTime: Schema.optional(Schema.NullOr(Schema.Number)),
  /** The rider page shows the timetable instead of `RealTime` where this is set. */
  IgnoreAdherence: Schema.Boolean,
  VehicleNumber: Schema.optional(Schema.String),
  ServiceAdjustmentTypes: Schema.optional(
    Schema.Array(Schema.Struct({ ServiceAdjustmentType: Schema.Number })),
  ),
  ServiceAdjustmentDetail: Schema.optional(
    Schema.Array(Schema.Struct({ AdjustmentType: Schema.Number })),
  ),
});

interface Estimate {
  readonly stopId: string;
  /** Every static route with the row's short name. */
  readonly routeIds: readonly string[];
  readonly tripId: string;
  readonly scheduled: number;
  readonly predicted: number;
  readonly vehicleId?: string;
  readonly destination?: string;
}

/** "3 Downtown Tacoma (Pierce Transit)" names the line and operator around the destination. */
function destinationOf(sign: string | undefined, line: string): string | undefined {
  const text = sign?.replace(/\s*\([^()]*\)\s*$/u, "").trim() ?? "";
  return (text.startsWith(`${line} `) ? text.slice(line.length).trim() : text) || undefined;
}

async function readBoard(
  feed: Feed,
  options: Options,
  stopId: string,
  plannerId: string,
  names: {
    readonly routesByShortName?: ReadonlyMap<string, readonly string[]>;
    readonly stopsByCode?: ReadonlyMap<string, readonly string[]>;
  },
): Promise<{ items: Estimate[]; partial: boolean }> {
  const board = await callInfoWeb(
    options,
    feed.url,
    "GetBusTimes",
    boardRequest(plannerId, MAX_ROWS),
    Board,
    feed.pollIntervalSeconds,
  );
  const [stop] = board.StopTimeResult;
  if (stop.Lines?.some((line) => line.Fault !== undefined)) throw new Error("Unknown InfoWeb stop");
  if (!stop.StopTimesOutput) {
    if (
      board.Validation?.some(({ Message }) =>
        /\bno service at the requested\b/iu.test(Message ?? ""),
      )
    )
      return { items: [], partial: false };
    throw new Error("InfoWeb board has no departures list");
  }
  const now = (options.now ?? Date.now)();
  return readRows(stop.StopTimesOutput, (value): Estimate | undefined => {
    const row = Schema.decodeUnknownSync(Row)(value);
    // A planner that renumbered its stops would answer with another stop's buses.
    if (!names.stopsByCode?.get(String(row.StopPublicId))?.includes(stopId))
      throw new Error("InfoWeb board names another stop");
    const isCancelled =
      row.ServiceAdjustmentTypes?.some((entry) => entry.ServiceAdjustmentType === CANCELLED) ||
      row.ServiceAdjustmentDetail?.some((entry) => entry.AdjustmentType === CANCELLED);
    if (row.RealTime == null || row.IgnoreAdherence || isCancelled) return undefined;
    const line = row.LineAbbr.trim();
    // A shared planner also lists other operators' lines at a stop.
    const routeIds = names.routesByShortName?.get(line);
    if (!routeIds?.length) return undefined;
    return {
      stopId,
      routeIds,
      tripId: String(row.TripId),
      scheduled: nearestInstant(row.ETimeUnadjusted, feed.timeZone, now),
      predicted: nearestInstant(row.RealTime, feed.timeZone, now),
      vehicleId: row.VehicleNumber?.trim() || undefined,
      destination: destinationOf(row.DestinationSign, line),
    };
  });
}

/** The published call a row names, by its own trip where the planner uses the feed's trip IDs. */
function callOf(estimate: Estimate, calls: readonly ScheduledCall[]): ScheduledCall | undefined {
  const same = calls.filter(
    (call) =>
      call.stopId === estimate.stopId &&
      estimate.routeIds.includes(call.routeId) &&
      Math.abs(call.time - estimate.scheduled) < SAME_CALL_MS,
  );
  return (
    same.find((call) => call.tripId === estimate.tripId) ??
    // A trip that ends as another leaves must not hide the one leaving.
    same.find((call) => call.boardable) ??
    same[0]
  );
}

export async function fetchInfoWebArrivals(
  feed: Feed,
  options: Options & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested = [
    ...new Set([
      ...(options.stopIds ?? []),
      ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
    ]),
  ]
    .flatMap((stopId) => {
      const plannerId = feed.stopIds ? feed.stopIds[stopId] : stopId;
      return plannerId === undefined ? [] : [{ stopId, plannerId }];
    })
    .sort((a, b) => a.stopId.localeCompare(b.stopId));
  if (!requested.length) return { arrivals: [], partial: false };
  const selected = requested.slice(
    0,
    Math.max(0, Math.min(MAX_BOARDS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!options.getSourceAgencyScope || !lookup)
    throw new Error("InfoWeb static identities unavailable");
  const names = await Effect.runPromise(options.getSourceAgencyScope());
  const estimates: Estimate[] = [];
  let partial = selected.length < requested.length,
    failed = 0,
    cause: unknown;
  for (let i = 0; i < selected.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      selected
        .slice(i, i + CONCURRENCY)
        .map(({ stopId, plannerId }) => readBoard(feed, options, stopId, plannerId, names)),
    );
    for (const result of results)
      if (result.status === "fulfilled") {
        estimates.push(...result.value.items);
        partial ||= result.value.partial;
      } else {
        partial = true;
        failed++;
        cause = result.reason;
      }
  }
  if (selected.length && failed === selected.length)
    throw new Error("InfoWeb departure boards unavailable", { cause });
  const isWanted = (routeId: string, stopId: string) =>
    (!options.routeIds?.size || options.routeIds.has(routeId)) &&
    (options.stopIdsByRoute?.get(routeId)?.has(stopId) ?? true);
  const wanted = estimates.filter(({ routeIds, stopId }) =>
    routeIds.some((routeId) => isWanted(routeId, stopId)),
  );
  if (!wanted.length) return { arrivals: [], partial };
  const calls = await Effect.runPromise(
    lookup(
      [...new Set(wanted.flatMap(({ routeIds }) => routeIds))],
      new Set(wanted.map(({ stopId }) => stopId)),
    ),
  );
  const arrivals = wanted.flatMap((estimate): ArrivalPrediction[] => {
    const call = callOf(estimate, calls);
    if (call && !call.boardable) return [];
    const { stopId, routeIds } = estimate;
    // An unmatched bus on a shared short name goes to a route that serves the stop.
    const routeId =
      call?.routeId ??
      routeIds.find((id) =>
        calls.some((entry) => entry.boardable && entry.routeId === id && entry.stopId === stopId),
      ) ??
      routeIds.find((id) => isWanted(id, stopId))!;
    if (!isWanted(routeId, stopId)) return [];
    return [
      {
        tripId: call?.tripId ?? `infoweb:${estimate.tripId}`,
        routeId,
        stopId,
        directionId: 0,
        directionInferred: true,
        ...(estimate.vehicleId ? { vehicleId: estimate.vehicleId } : {}),
        stopSequence: call?.stopSequence ?? 0,
        predictedTime: estimate.predicted,
        delaySeconds: (estimate.predicted - estimate.scheduled) / 1000,
        scheduleRelationship: "SCHEDULED",
        isRealtime: true,
        // Without a trip to name the destination, the bus's own sign does.
        ...(call || !estimate.destination ? {} : { headsign: estimate.destination }),
      },
    ];
  });
  return { arrivals, partial };
}

/** A planner gives a position only for each bus on a board, so the fleet has none. */
export function createInfoWebRealtimeSource(
  options: Options & { readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { arrivals, partial } = filter?.vehiclesOnly
            ? { arrivals: [], partial: false }
            : await fetchInfoWebArrivals(options.feed, { ...options, ...filter });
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
            message: "InfoWeb realtime unavailable",
            cause,
          }),
      }),
  };
}
