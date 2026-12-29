import * as Effect from "effect/Effect";
import type {
  SourceAgencyScopeLookup,
  TripFactsWarmer,
  TripTerminalLookup,
} from "~/domain/surface/boarding";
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
  readonly getTripTerminals?: TripTerminalLookup;
  readonly warmTripFacts?: TripFactsWarmer;
}

const CONCURRENCY = 4;
/** Each board can cost a fetch plus two edge-cache calls, so a vendor that spends less may read more. */
const MAX_BOARDS_PER_READ = 14;
/** Timetables print whole minutes, while boards may keep the seconds. */
const SAME_CALL_MS = 60_000;
/** The published calls a row may be when its board names no trip. */
const MAX_EARLY_MS = 15 * 60_000;
const MAX_LATE_MS = 90 * 60_000;
/** A bus this late still has its stop's board read, though nothing else is due there. */
const DUE_LOOKBACK_MS = 3 * 60 * 60_000;

export interface BoardNames {
  readonly routesByShortName?: ReadonlyMap<string, readonly string[]>;
  readonly stopsByCode?: ReadonlyMap<string, readonly string[]>;
}

/** One live row of a stop's board. */
export interface BoardEstimate {
  readonly stopId: string;
  /** Every static route with the row's short name. */
  readonly routeIds: readonly string[];
  /** Absent, as is the time it is running to, where the board names no trip. */
  readonly tripId?: string;
  readonly scheduled?: number;
  readonly predicted: number;
  readonly vehicleId?: string;
  /** The timetable's own time, listed because the board has no bus for it yet. */
  readonly isTimetabled?: true;
  readonly destination?: string;
}

/** A rider site with one departure board per stop and no document for the whole network. */
export interface StopBoardVendor {
  readonly kind: string;
  /** Static stop id to the vendor's own. When given, only listed stops have a board. */
  readonly stopIds?: Readonly<Record<string, string>>;
  /**
   * How far ahead boards look, for a vendor that lists only published trips. A stop with no
   * published departure by then has an empty board, so none is asked for.
   */
  readonly horizonMs?: number;
  readonly maxBoards?: number;
  readonly readBoard: (
    stopId: string,
    vendorStopId: string,
    names: BoardNames,
    /** Every vendor stop this read asks for. */
    asked: readonly string[],
  ) => Promise<{ items: BoardEstimate[]; partial: boolean }>;
}

/** The published call a row names, by its own trip where the planner uses the feed's trip IDs. */
function callOf(
  estimate: BoardEstimate,
  calls: readonly ScheduledCall[],
): ScheduledCall | undefined {
  const { scheduled } = estimate;
  if (scheduled === undefined) {
    // The board names the feed's own trip but not its time. A loop can call at one stop twice.
    const apart = (call: ScheduledCall) => Math.abs(call.time - estimate.predicted);
    return calls
      .filter((call) => call.stopId === estimate.stopId && call.tripId === estimate.tripId)
      .sort((a, b) => apart(a) - apart(b))[0];
  }
  const same = calls.filter(
    (call) =>
      call.stopId === estimate.stopId &&
      estimate.routeIds.includes(call.routeId) &&
      Math.abs(call.time - scheduled) < SAME_CALL_MS,
  );
  return (
    same.find((call) => call.tripId === estimate.tripId) ??
    // A trip that ends as another leaves must not hide the one leaving.
    same.find((call) => call.boardable) ??
    same[0]
  );
}

/**
 * Rows without a trip that only end at their stop. A row is one only when every published call it
 * could be is a last call, so a bus that may leave again stays listed.
 */
async function endingRows(
  rows: readonly BoardEstimate[],
  calls: readonly ScheduledCall[],
  options: StopBoardOptions,
): Promise<ReadonlySet<BoardEstimate>> {
  const ending = new Set<BoardEstimate>();
  const unsure: { row: BoardEstimate; near: ScheduledCall[] }[] = [];
  const byRoute = new Map<string, Set<string>>();
  for (const row of rows) {
    const here = calls.filter(
      (call) => call.stopId === row.stopId && row.routeIds.includes(call.routeId),
    );
    if (!here.some((call) => !call.boardable)) continue;
    if (!here.some((call) => call.boardable)) {
      ending.add(row);
      continue;
    }
    const near = here.filter(
      (call) =>
        call.time <= row.predicted + MAX_EARLY_MS && call.time >= row.predicted - MAX_LATE_MS,
    );
    unsure.push({ row, near });
    for (const { routeId, tripId } of near)
      byRoute.set(routeId, (byRoute.get(routeId) ?? new Set()).add(tripId));
  }
  if (!byRoute.size || !options.getTripTerminals) return ending;
  const trips = new Map([...byRoute].map(([routeId, ids]) => [routeId, [...ids]]));
  if (options.warmTripFacts) await Effect.runPromise(options.warmTripFacts(trips));
  const signs = new Map<string, string | undefined>();
  for (const [routeId, ids] of trips)
    for (const [tripId, { headsign }] of await Effect.runPromise(
      options.getTripTerminals(routeId, ids),
    ))
      signs.set(tripId, headsign?.trim().toLowerCase());
  for (const { row, near } of unsure) {
    const destination = row.destination?.toLowerCase();
    if (!destination || near.some((call) => !signs.get(call.tripId))) continue;
    const same = near.filter((call) => signs.get(call.tripId)!.endsWith(destination));
    if (same.length && same.every((call) => !call.boardable)) ending.add(row);
  }
  return ending;
}

type Wanted = (routeId: string, stopId: string) => boolean;

/**
 * When each route's last departure near now is due at a stop, for one late enough or soon enough
 * to be on its board. Undefined once the timetable has expired, when it can't tell.
 */
export async function dueDepartures(
  lookup: Pick<ScheduledStopLookup, "callsAt" | "coversServiceDate">,
  routeIds: readonly string[],
  stopIds: ReadonlySet<string>,
  horizonMs: number,
  now: number,
): Promise<((routeId: string, stopId: string) => number | undefined) | undefined> {
  if (!lookup.callsAt || lookup.coversServiceDate?.(now) === false) return undefined;
  const calls = await Effect.runPromise(lookup.callsAt(routeIds, stopIds));
  const byStop = new Map<string, Map<string, number>>();
  for (const { routeId, stopId, time, boardable } of calls)
    if (boardable && time > now - DUE_LOOKBACK_MS && time < now + horizonMs) {
      const byRoute = byStop.get(stopId) ?? new Map<string, number>();
      byStop.set(stopId, byRoute.set(routeId, Math.max(time, byRoute.get(routeId) ?? time)));
    }
  return (routeId, stopId) => byStop.get(stopId)?.get(routeId);
}

/** Reads each wanted stop's board and joins its live rows to the published timetable. */
export async function fetchStopBoardArrivals(
  vendor: StopBoardVendor,
  options: StopBoardOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!options.getSourceAgencyScope || !lookup)
    throw new Error(`${vendor.kind} static identities unavailable`);
  const isWanted: Wanted = (routeId, stopId) =>
    (!options.routeIds?.size || options.routeIds.has(routeId)) &&
    (options.stopIdsByRoute?.get(routeId)?.has(stopId) ?? true);
  const names = await Effect.runPromise(options.getSourceAgencyScope());
  const dueAt = vendor.horizonMs
    ? await dueDepartures(
        options.getScheduledStopTimes!,
        [...(options.routeIds?.size ? options.routeIds : names.routeIds)],
        new Set([
          ...(options.stopIds ?? []),
          ...[...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]),
        ]),
        vendor.horizonMs,
        (options.now ?? Date.now)(),
      )
    : undefined;
  const isDue: Wanted | undefined = vendor.horizonMs
    ? (routeId, stopId) =>
        isWanted(routeId, stopId) && (!dueAt || dueAt(routeId, stopId) !== undefined)
    : undefined;
  // Each route lists its nearest stop first, so past the cap every route keeps that one before any
  // route gets a second.
  const turns = new Map<string, number>();
  for (const [routeId, stopIds] of options.stopIdsByRoute ?? [])
    [...stopIds]
      .filter((stopId) => isDue?.(routeId, stopId) ?? true)
      .forEach((stopId, turn) => turns.set(stopId, Math.min(turn, turns.get(stopId) ?? turn)));
  const requested = [...new Set([...(options.stopIds ?? []), ...turns.keys()])]
    .flatMap((stopId) => {
      if (isDue && ![...names.routeIds].some((routeId) => isDue(routeId, stopId))) return [];
      const vendorStopId = vendor.stopIds ? vendor.stopIds[stopId] : stopId;
      return vendorStopId === undefined ? [] : [{ stopId, vendorStopId }];
    })
    .sort((a, b) => (turns.get(a.stopId) ?? 0) - (turns.get(b.stopId) ?? 0));
  if (!requested.length) return { arrivals: [], partial: false };
  const selected = requested
    .slice(
      0,
      Math.max(
        0,
        Math.min(
          vendor.maxBoards ?? MAX_BOARDS_PER_READ,
          Math.floor(options.maxSubrequests ?? Infinity),
        ),
      ),
    )
    .sort((a, b) => a.stopId.localeCompare(b.stopId));
  const asked = selected.map(({ vendorStopId }) => vendorStopId);
  const estimates: BoardEstimate[] = [];
  let partial = selected.length < requested.length,
    failed = 0,
    cause: unknown;
  for (let i = 0; i < selected.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      selected
        .slice(i, i + CONCURRENCY)
        .map(({ stopId, vendorStopId }) => vendor.readBoard(stopId, vendorStopId, names, asked)),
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
  const wanted = estimates.filter(({ routeIds, stopId }) =>
    routeIds.some((routeId) => isWanted(routeId, stopId)),
  );
  if (!wanted.length) return { arrivals: [], partial };
  const untripped = wanted.filter(({ tripId }) => tripId === undefined);
  const readCalls = lookup(
    [...new Set(wanted.flatMap(({ routeIds }) => routeIds))],
    new Set(wanted.map(({ stopId }) => stopId)),
  );
  let calls: readonly ScheduledCall[] = [];
  let ending: ReadonlySet<BoardEstimate> = new Set();
  try {
    calls = await Effect.runPromise(readCalls);
    ending = await endingRows(untripped, calls, options);
  } catch (error) {
    // Rows without a trip read whole on their own, so a missing timetable hides none of them.
    if (untripped.length < wanted.length) throw error;
    partial = true;
  }
  const arrivals = wanted.flatMap((estimate): ArrivalPrediction[] => {
    const call = callOf(estimate, calls);
    if ((call && !call.boardable) || ending.has(estimate)) return [];
    const { stopId, routeIds } = estimate;
    // An unmatched bus on a shared short name goes to a route that serves the stop.
    const routeId =
      call?.routeId ??
      routeIds.find((id) =>
        calls.some((entry) => entry.boardable && entry.routeId === id && entry.stopId === stopId),
      ) ??
      routeIds.find((id) => isWanted(id, stopId))!;
    if (!isWanted(routeId, stopId)) return [];
    const scheduled = estimate.scheduled ?? call?.time;
    // Stops of one station share the ID, so a bus passing both is listed once.
    const run =
      estimate.tripId ?? `${routeId}:${estimate.vehicleId ?? ""}:${estimate.destination ?? ""}`;
    return [
      {
        tripId: call?.tripId ?? `${vendor.kind}:${run}`,
        routeId,
        stopId,
        directionId: 0,
        directionInferred: true,
        ...(estimate.vehicleId ? { vehicleId: estimate.vehicleId } : {}),
        stopSequence: call?.stopSequence ?? 0,
        predictedTime: estimate.predicted,
        delaySeconds: scheduled === undefined ? 0 : (estimate.predicted - scheduled) / 1000,
        scheduleRelationship: "SCHEDULED",
        isRealtime: !estimate.isTimetabled,
        ...(estimate.isTimetabled ? { isTimetabled: true } : {}),
        ...(estimate.tripId === undefined ? { isTerminalCall: false } : {}),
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
