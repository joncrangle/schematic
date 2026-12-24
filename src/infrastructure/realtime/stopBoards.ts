import * as Effect from "effect/Effect";
import type { SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction } from "~/domain/surface/types";
import type { VendorOptions } from "./vendorDocument";

export interface StopBoardOptions extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
}

const CONCURRENCY = 4;
/** Each board can cost a fetch plus two edge-cache calls. */
const MAX_BOARDS_PER_READ = 14;
/** Timetables print whole minutes, while boards may keep the seconds. */
const SAME_CALL_MS = 60_000;

export interface BoardNames {
  readonly routesByShortName?: ReadonlyMap<string, readonly string[]>;
  readonly stopsByCode?: ReadonlyMap<string, readonly string[]>;
}

/** One live row of a stop's board, with the scheduled time it is running to. */
export interface BoardEstimate {
  readonly stopId: string;
  /** Every static route with the row's short name. */
  readonly routeIds: readonly string[];
  readonly tripId: string;
  readonly scheduled: number;
  readonly predicted: number;
  readonly vehicleId?: string;
  readonly destination?: string;
}

/** A rider site with one departure board per stop and no document for the whole network. */
export interface StopBoardVendor {
  readonly kind: string;
  /** Static stop id to the vendor's own. When given, only listed stops have a board. */
  readonly stopIds?: Readonly<Record<string, string>>;
  readonly readBoard: (
    stopId: string,
    vendorStopId: string,
    names: BoardNames,
  ) => Promise<{ items: BoardEstimate[]; partial: boolean }>;
}

/** The published call a row names, by its own trip where the planner uses the feed's trip IDs. */
function callOf(
  estimate: BoardEstimate,
  calls: readonly ScheduledCall[],
): ScheduledCall | undefined {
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

/** Reads each wanted stop's board and joins its live rows to the published timetable. */
export async function fetchStopBoardArrivals(
  vendor: StopBoardVendor,
  options: StopBoardOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested = [
    ...new Set([
      ...(options.stopIds ?? []),
      ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
    ]),
  ]
    .flatMap((stopId) => {
      const vendorStopId = vendor.stopIds ? vendor.stopIds[stopId] : stopId;
      return vendorStopId === undefined ? [] : [{ stopId, vendorStopId }];
    })
    .sort((a, b) => a.stopId.localeCompare(b.stopId));
  if (!requested.length) return { arrivals: [], partial: false };
  const selected = requested.slice(
    0,
    Math.max(0, Math.min(MAX_BOARDS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!options.getSourceAgencyScope || !lookup)
    throw new Error(`${vendor.kind} static identities unavailable`);
  const names = await Effect.runPromise(options.getSourceAgencyScope());
  const estimates: BoardEstimate[] = [];
  let partial = selected.length < requested.length,
    failed = 0,
    cause: unknown;
  for (let i = 0; i < selected.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      selected
        .slice(i, i + CONCURRENCY)
        .map(({ stopId, vendorStopId }) => vendor.readBoard(stopId, vendorStopId, names)),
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
    throw new Error(`${vendor.kind} departure boards unavailable`, { cause });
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
        tripId: call?.tripId ?? `${vendor.kind}:${estimate.tripId}`,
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

/** Boards give no position for the buses they list, so the fleet has none. */
export function createStopBoardRealtimeSource(
  vendor: StopBoardVendor,
  options: StopBoardOptions,
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { arrivals, partial } = filter?.vehiclesOnly
            ? { arrivals: [], partial: false }
            : await fetchStopBoardArrivals(vendor, { ...options, ...filter });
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
            message: `${vendor.kind} realtime unavailable`,
            cause,
          }),
      }),
  };
}
