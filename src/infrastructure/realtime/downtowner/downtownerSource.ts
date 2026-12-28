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
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { readBearing, readRows } from "../vendorRows";
import { withTimetableStandIns } from "../timetableStandIns";

type Feed = Extract<RealtimeFeedConfig, { kind: "downtowner" }>;
interface Options extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
}

const MAX_REQUESTS_PER_READ = 14;
const MAX_AGE_MS = 5 * 60_000;
/** Boards are timed apart and in whole minutes, so a later stop can read slightly earlier. */
const NEXT_STOP_SLACK_MS = 90_000;
/** A whole-minute estimate stays due until its minute is over. */
const DUE_MS = 60_000;

const decodeBoard = Schema.decodeUnknownSync(
  Schema.Struct({
    etas: Schema.Record(Schema.String, Schema.Struct({ etas: Schema.Array(Schema.Unknown) })),
    calculation_time: Schema.Number,
  }),
);
const decodeEstimate = Schema.decodeUnknownSync(
  Schema.Struct({
    avg: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
    bus_id: Schema.Number,
    route: Schema.Number,
  }),
);
const decodeVehicle = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Number,
    lat: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    lon: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
    heading: Schema.optional(Schema.Unknown),
    route: Schema.NullOr(Schema.Number),
    lastStop: Schema.optional(Schema.NullOr(Schema.Number)),
    lastUpdate: Schema.Number,
  }),
);

interface Estimate {
  readonly busId: string;
  readonly route: string;
  readonly time: number;
}
interface Board {
  readonly estimates: readonly Estimate[];
  readonly partial: boolean;
}

function read(feed: Feed, options: Options, path: string) {
  return readVendorDocument(options, `${feed.url.replace(/\/+$/u, "")}/${path}`, {
    interval: feed.pollIntervalSeconds ?? 30,
  });
}

const isMapped = (feed: Feed, route: string) =>
  feed.routeIds[route] !== undefined || feed.sharedLoop?.routeIds.includes(route) === true;

async function readBoard(feed: Feed, options: Options, stop: string): Promise<Board> {
  const body = await read(feed, options, `routes_eta.php?stop=${encodeURIComponent(stop)}`);
  // A stop no bus is due at answers `{}`.
  if (JSON.stringify(body) === "{}") return { estimates: [], partial: false };
  const { etas, calculation_time } = decodeBoard(body);
  const calculatedAt = calculation_time * 1000;
  if (Math.abs((options.now ?? Date.now)() - calculatedAt) > MAX_AGE_MS)
    throw new Error("Stale Downtowner board");
  const entry = etas[stop];
  if (!entry) throw new Error("Downtowner board stop mismatch");
  const { items, partial } = readRows(entry.etas, (raw) => {
    const row = decodeEstimate(raw);
    // The site numbers a seasonal route only while it runs, so a new one leaves the board short.
    if (!isMapped(feed, String(row.route))) throw new Error("Unmapped Downtowner route");
    return {
      busId: String(row.bus_id),
      route: String(row.route),
      time: calculatedAt + row.avg * 60_000,
    };
  });
  return { estimates: items, partial };
}

/**
 * The static route a bus serves at a stop, or undefined for one this feed doesn't map.
 * `guessed` means two lines share the stop and no later stop shows which one the bus is running.
 */
function routeAt(
  feed: Feed,
  stop: string,
  { busId, route, time }: Estimate,
  boards: ReadonlyMap<string, Board>,
): { readonly routeId?: string; readonly guessed?: true } {
  if (!feed.sharedLoop?.routeIds.includes(route)) return { routeId: feed.routeIds[route] };
  const line = feed.sharedLoop.stopRoutes[stop];
  if (line === undefined || typeof line === "string") return { routeId: line };
  // The stop a bus reaches soonest after this one shows which line it is running here.
  const next = Object.entries(line)
    .flatMap(([nextStop, routeId]) =>
      (boards.get(nextStop)?.estimates ?? [])
        .filter((other) => other.busId === busId && other.time >= time - NEXT_STOP_SLACK_MS)
        .map((other) => ({ routeId, time: other.time })),
    )
    .sort((a, b) => a.time - b.time)[0];
  // The bus still calls here, so it is listed either way.
  return next ? { routeId: next.routeId } : { routeId: Object.values(line)[0], guessed: true };
}

export async function fetchDowntownerArrivals(
  feed: Feed,
  options: Options & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested =
    options.stopIds ??
    new Set([...(options.stopIdsByRoute?.values() ?? [])].flatMap((s) => [...s]));
  const stops = Object.entries(feed.stopIds).filter(([, stopId]) => requested.has(stopId));
  const nextStops = stops.flatMap(([stop]) => {
    const line = feed.sharedLoop?.stopRoutes[stop];
    return typeof line === "object" ? Object.keys(line) : [];
  });
  // The requested stops come first, so a short budget costs line names before departures.
  const wanted = [...new Set([...stops.map(([stop]) => stop), ...nextStops])];
  const polled = wanted.slice(
    0,
    Math.max(0, Math.min(MAX_REQUESTS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const results = await Promise.allSettled(polled.map((stop) => readBoard(feed, options, stop)));
  const boards = new Map<string, Board>();
  let failure: { readonly cause: unknown } | undefined;
  results.forEach((result, index) => {
    if (result.status === "fulfilled") boards.set(polled[index]!, result.value);
    else failure ??= { cause: result.reason };
  });
  if (failure && !stops.some(([stop]) => boards.has(stop)))
    throw new Error("Downtowner departure boards unavailable", failure);
  const now = (options.now ?? Date.now)();
  let guessed = false;
  const arrivals = stops.flatMap(([stop, stopId]) => {
    const visits = new Map<string, number>();
    const estimates = [...(boards.get(stop)?.estimates ?? [])].sort((a, b) => a.time - b.time);
    return estimates.flatMap((estimate): ArrivalPrediction[] => {
      // A bus listed for two laps needs an id for each, or one replaces the other.
      const bus = `downtowner:${estimate.route}:${estimate.busId}`;
      const visit = (visits.get(bus) ?? 0) + 1;
      visits.set(bus, visit);
      if (now - estimate.time >= DUE_MS) return [];
      const named = routeAt(feed, stop, estimate, boards);
      const { routeId } = named;
      guessed ||= named.guessed === true;
      if (
        routeId === undefined ||
        (options.routeIds?.size && !options.routeIds.has(routeId)) ||
        options.stopIdsByRoute?.get(routeId)?.has(stopId) === false
      )
        return [];
      const sign = feed.destinations?.[estimate.route];
      return [
        {
          tripId: visit === 1 ? bus : `${bus}:${visit}`,
          routeId,
          stopId,
          vehicleId: estimate.busId,
          directionId: 0,
          directionInferred: true,
          ...(sign && sign.stopId !== stopId ? { headsign: sign.name } : {}),
          runsWholeLine: true,
          stopSequence: 0,
          predictedTime: estimate.time < now ? now + 30_000 : estimate.time,
          delaySeconds: 0,
          scheduleRelationship: "SCHEDULED",
          isRealtime: true,
        },
      ];
    });
  });
  const listed = await listedDepartures(feed, options, arrivals, now);
  return {
    arrivals: [...listed.arrivals],
    partial:
      listed.partial ||
      guessed ||
      failure !== undefined ||
      polled.length < wanted.length ||
      [...boards.values()].some((board) => board.partial),
  };
}

/**
 * Swaps estimates past the feed's `liveWithinMinutes` for the timetable's times, or only dashes
 * them on a route in `dashedEstimateRouteIds`.
 */
async function listedDepartures(
  { liveWithinMinutes, dashedEstimateRouteIds }: Feed,
  options: Options,
  arrivals: readonly ArrivalPrediction[],
  now: number,
) {
  if (liveWithinMinutes === undefined) return { arrivals, partial: false };
  const limit = now + liveWithinMinutes * 60_000;
  const live = arrivals.filter((row) => row.predictedTime <= limit);
  const beyond = arrivals.filter((row) => row.predictedTime > limit);
  const keeps = (row: ArrivalPrediction) => dashedEstimateRouteIds?.includes(row.routeId) === true;
  const kept = beyond
    .filter(keeps)
    .map((row) => ({ ...row, isRealtime: false, isTimetabled: true }));
  const far = beyond.filter((row) => !keeps(row));
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (far.length === 0) return { arrivals: [...live, ...kept], partial: false };
  let partial = lookup === undefined;
  const calls = lookup
    ? await Effect.runPromise(
        lookup([...new Set(far.map((row) => row.routeId))], new Set(far.map((row) => row.stopId!))),
      ).catch(() => {
        partial = true;
        return [];
      })
    : [];
  // With no calls, each far bus keeps its own estimate, dashed.
  return { arrivals: [...withTimetableStandIns(live, far, calls, now), ...kept], partial };
}

async function fetchVehicles(feed: Feed, options: Options, filter?: RealtimeFetchOptions) {
  const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(
    await read(feed, options, "routes_buses.php"),
  );
  const now = (options.now ?? Date.now)();
  return readRows(rows, (raw): LiveVehiclePosition | undefined => {
    const row = decodeVehicle(raw);
    const timestamp = row.lastUpdate * 1000;
    const isShared = feed.sharedLoop?.routeIds.includes(String(row.route)) === true;
    const line = isShared
      ? feed.sharedLoop?.stopRoutes[String(row.lastStop)]
      : feed.routeIds[String(row.route)];
    // Leaving a stop two lines share, a bus is shown without a line rather than under a guess.
    const routeId = typeof line === "string" ? line : "";
    if (
      (routeId && filter?.routeIds?.size && !filter.routeIds.has(routeId)) ||
      Math.abs(now - timestamp) > MAX_AGE_MS
    )
      return undefined;
    return {
      vehicleId: String(row.id),
      routeId,
      directionId: 0,
      latitude: row.lat,
      longitude: row.lon,
      bearing: readBearing(row.heading),
      timestamp,
    };
  });
}

export function createDowntownerRealtimeSource(
  options: Options & { readonly feed: Feed },
): RealtimeSource {
  const { feed } = options;
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? Infinity));
          const [positions, predictions] = await Promise.allSettled([
            budget > 0
              ? fetchVehicles(feed, options, filter)
              : Promise.reject(new Error("Vehicle request budget exhausted")),
            filter?.vehiclesOnly
              ? { arrivals: [], partial: false }
              : fetchDowntownerArrivals(feed, {
                  ...options,
                  ...filter,
                  maxSubrequests: budget - 1,
                }),
          ]);
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (positions.status === "rejected" && filter?.vehiclesOnly) throw positions.reason;
          if (positions.status === "rejected" && predictions.status === "rejected")
            throw predictions.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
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
            message: "Downtowner realtime unavailable",
            cause,
          }),
      }),
  };
}
