import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import {
  drawnTopology,
  inferVehicleDirectionFromTopology,
} from "~/domain/surface/topologyDirection";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { LiveVehiclePosition } from "~/domain/surface/types";
import {
  fetchStopBoardArrivals,
  type BoardEstimate,
  type BoardNames,
  type StopBoardOptions,
} from "../stopBoards";
import { readVendorDocument } from "../vendorDocument";
import { readBearing, readRows } from "../vendorRows";
import { parseWallClock, usWallClock } from "../wallClock";

type Feed = Extract<RealtimeFeedConfig, { kind: "rt_predictions" }>;

/** A terminal can give each gate its own stop, and a rider at any of them sees one card. */
const MAX_BOARDS = 28;
/** The most boards that can each keep a shared edge copy, at three subrequests a board. */
const MAX_EDGE_CACHED_BOARDS = 14;
/** Boards look an hour ahead, and a late bus can be listed past that. */
const HORIZON_MS = 75 * 60_000;
/** How far past its minute a bus still listed is due now, not a leftover row. */
const DUE_MS = 120_000;
/** Buses report about once a minute. */
const MAX_FIX_AGE_MS = 5 * 60_000;

const Id = Schema.Union([Schema.String, Schema.Number]);
const Prediction = Schema.Struct({
  StopId: Id,
  /** Zero until a bus is assigned, while the row holds the timetable's time. */
  VehicleId: Id,
  RouteId: Id,
  ETA: Schema.String,
  DestinationSign: Schema.optional(Schema.NullOr(Schema.String)),
  ExternalTripId: Schema.optional(Schema.NullOr(Schema.String)),
});
const Vehicle = Schema.Struct({
  VehicleId: Id,
  VehiclePositionDateTime: Schema.String,
  CurrentLat: Id,
  CurrentLon: Id,
  Bearing: Schema.Unknown,
  RouteId: Id,
  Destination: Schema.optional(Schema.NullOr(Schema.String)),
});
const Rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown));

const pollSeconds = (feed: Feed) => Math.max(30, feed.pollIntervalSeconds ?? 30);

function read(feed: Feed, options: StopBoardOptions, path: string): Promise<readonly unknown[]> {
  return readVendorDocument(options, `${feed.url.replace(/\/+$/u, "")}/${path}`, {
    auth: feed.auth,
    interval: pollSeconds(feed),
  }).then(Rows);
}

/** Resolves an offset-free local stamp nearest the read, so a repeated autumn hour reads right. */
function instantOf(feed: Feed, stamp: string, now: number): number {
  const wall = usWallClock(stamp);
  if (!wall) throw new Error("Unreadable prediction time");
  return parseWallClock(wall, feed.timeZone, now);
}

function decodeBoard(
  feed: Feed,
  rows: readonly unknown[],
  stopId: string,
  names: BoardNames,
  now: number,
): { items: BoardEstimate[]; partial: boolean } {
  return readRows(rows, (value): BoardEstimate => {
    const row = Schema.decodeUnknownSync(Prediction)(value);
    if (String(row.StopId) !== stopId) throw new Error("Prediction names another stop");
    const routeIds = names.routesByShortName?.get(String(row.RouteId));
    if (!routeIds?.length) throw new Error("Prediction names an unknown route");
    const due = instantOf(feed, row.ETA, now);
    const vehicleId = String(row.VehicleId);
    const isTracked = vehicleId !== "0";
    return {
      stopId,
      routeIds,
      tripId: row.ExternalTripId?.trim() || undefined,
      // Times are whole minutes, so a bus stays due until a read stops listing it.
      predicted:
        isTracked && now - due < DUE_MS ? Math.max(due, now + pollSeconds(feed) * 1000) : due,
      ...(isTracked ? { vehicleId } : { isTimetabled: true as const }),
      destination: row.DestinationSign?.trim() || undefined,
    };
  });
}

type Boards = Readonly<Record<string, readonly unknown[]>>;

/**
 * Reads a large terminal's boards as one document, so its riders share an edge copy at two cache
 * calls instead of two for each gate. A copy is kept only when every board answered.
 */
async function readTerminal(
  feed: Feed,
  options: StopBoardOptions,
  stopIds: readonly string[],
): Promise<{ boards: Boards; cause?: unknown }> {
  const now = options.now ?? Date.now;
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = `https://rt-predictions.schematic.invalid/v1/${encodeURIComponent(feed.url)}/${stopIds.join(",")}`;
  try {
    const kept = (await (await cache?.match(key))?.json()) as
      | { readonly at: number; readonly boards: Boards }
      | undefined;
    if (kept && now() >= kept.at && now() - kept.at < pollSeconds(feed) * 1000) return kept;
  } catch {
    // Without the edge copy the gates are asked directly.
  }
  const at = now();
  const boards: Record<string, readonly unknown[]> = {};
  let cause: unknown;
  await Effect.runPromise(
    Effect.forEach(
      stopIds,
      (stopId) =>
        Effect.promise(async () => {
          try {
            boards[stopId] = await read(
              feed,
              { ...options, edgeCache: null },
              `rtpredictions?stopid=${encodeURIComponent(stopId)}`,
            );
          } catch (error) {
            cause = error;
          }
        }),
      { concurrency: 6 },
    ),
  );
  if (cause !== undefined) return { boards, cause };
  try {
    await cache?.put(
      key,
      Response.json(
        { at, boards },
        {
          headers: { "Cache-Control": `public, max-age=${pollSeconds(feed)}` },
        },
      ),
    );
  } catch {
    // A cache write cannot fail a read.
  }
  return { boards };
}

export function fetchRtPredictions(feed: Feed, options: StopBoardOptions & RealtimeFetchOptions) {
  let terminal: ReturnType<typeof readTerminal> | undefined;
  return fetchStopBoardArrivals(
    {
      kind: feed.kind,
      maxBoards: MAX_BOARDS,
      horizonMs: HORIZON_MS,
      readBoard: async (stopId, _vendorStopId, names, asked) => {
        let rows: readonly unknown[];
        if (asked.length > MAX_EDGE_CACHED_BOARDS) {
          const { boards, cause } = await (terminal ??= readTerminal(feed, options, asked));
          if (!boards[stopId]) throw new Error("Prediction board unavailable", { cause });
          rows = boards[stopId];
        } else
          rows = await read(feed, options, `rtpredictions?stopid=${encodeURIComponent(stopId)}`);
        return decodeBoard(feed, rows, stopId, names, (options.now ?? Date.now)());
      },
    },
    options,
  );
}

/** Buses state no trip or direction. Their sign settles the direction where it is a route's own. */
function directionOf(
  topology: readonly RouteTopology[],
  routeId: string,
  sign: string | undefined,
  lat: number,
  lon: number,
  bearing: number | undefined,
): number {
  const signed = topology.filter((route) => route.routeId === routeId && route.headsign === sign);
  return signed.length === 1
    ? signed[0]!.directionId
    : inferVehicleDirectionFromTopology(
        drawnTopology(topology, routeId),
        routeId,
        lat,
        lon,
        bearing,
      );
}

async function readVehicles(
  feed: Feed,
  options: StopBoardOptions & RealtimeFetchOptions,
  topology: readonly RouteTopology[],
): Promise<{ vehicles: LiveVehiclePosition[]; partial: boolean }> {
  const now = (options.now ?? Date.now)();
  const [rows, names] = await Promise.all([
    read(feed, options, "rtvehicles"),
    options.getSourceAgencyScope ? Effect.runPromise(options.getSourceAgencyScope()) : undefined,
  ]);
  const { items, partial } = readRows(rows, (value): LiveVehiclePosition | undefined => {
    const row = Schema.decodeUnknownSync(Vehicle)(value);
    const timestamp = instantOf(feed, row.VehiclePositionDateTime, now);
    const latitude = Number(row.CurrentLat);
    const longitude = Number(row.CurrentLon);
    if (now - timestamp > MAX_FIX_AGE_MS || !latitude || !longitude) return undefined;
    const bearing = readBearing(row.Bearing);
    // Route 0 is a bus between trips, which has no route to be drawn on.
    const shared = names?.routesByShortName?.get(String(row.RouteId)) ?? [];
    const routeId = shared.find((id) => options.routeIds?.has(id)) ?? shared[0] ?? "";
    return {
      vehicleId: String(row.VehicleId),
      routeId,
      directionId: routeId
        ? directionOf(topology, routeId, row.Destination?.trim(), latitude, longitude, bearing)
        : 0,
      latitude,
      longitude,
      ...(bearing === undefined ? {} : { bearing }),
      timestamp,
    };
  });
  return { vehicles: items, partial };
}

export const createRtPredictionsRealtimeSource = ({
  feed,
  ...options
}: StopBoardOptions & { readonly feed: Feed }): RealtimeSource => ({
  fetchRealtime: (topology, filter) =>
    Effect.tryPromise({
      try: async () => {
        const scoped = { ...options, ...filter };
        // Only route tracking draws buses, so a board never waits for them.
        const { vehicles, arrivals, partial } = filter?.vehiclesOnly
          ? { arrivals: [], ...(await readVehicles(feed, scoped, topology.routes)) }
          : { vehicles: [], ...(await fetchRtPredictions(feed, scoped)) };
        return {
          agencyId: options.agencyId,
          updatedAt: (options.now ?? Date.now)(),
          vehicles,
          arrivals,
          partial,
        };
      },
      catch: (cause) =>
        new RealtimeError({
          agencyId: options.agencyId,
          message: `${feed.kind} realtime unavailable`,
          cause,
        }),
    }),
});
