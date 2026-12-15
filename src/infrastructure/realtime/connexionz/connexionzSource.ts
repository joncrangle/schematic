import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { parseWallClock } from "../wallClock";

type Feed = Extract<RealtimeFeedConfig, { kind: "connexionz" }>;
export interface ConnexionzOptions extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
}

/** Boards and route positions share this, as each request can cost a fetch plus two edge-cache calls. */
const MAX_REQUESTS_PER_READ = 14;
const CONCURRENCY = 4;
const MAX_AGE_MS = 5 * 60_000;
const MAX_AHEAD_MS = 2 * 60_000;
const MAX_EARLY_MS = 10 * 60_000;
/** Buses hold for their start time; only minute rounding puts a departure ahead of it. */
const MAX_EARLY_START_MS = 150_000;
const MAX_LATE_MS = 30 * 60_000;
/** Radius of the Web Mercator sphere the vehicle positions are projected on. */
const MERCATOR_RADIUS_M = 6_378_137;

const identity = Schema.Union([Schema.String, Schema.Number]);
const boardSchema = Schema.Struct({
  Tag: identity,
  Created: Schema.String,
  Projects: Schema.Array(
    Schema.Struct({
      Tag: Schema.Number,
      Routes: Schema.Array(
        Schema.Struct({
          No: Schema.String,
          Destinations: Schema.Array(
            Schema.Struct({
              Trips: Schema.Array(Schema.Struct({ ET: Schema.NullOr(Schema.Number) })),
            }),
          ),
        }),
      ),
    }),
  ),
});
const positionsSchema = Schema.Struct({
  created: Schema.String,
  trips: Schema.Array(
    Schema.Struct({
      tag: identity,
      pos: Schema.Struct({ x: Schema.Number, y: Schema.Number }),
    }),
  ),
});

/** Documents state only their local minute, such as `12:18 PM`, so the date comes from now. */
function createdAt(value: string, timeZone: string, now: number): number {
  const match = /^(1[0-2]|0?[1-9]):([0-5]\d)\s*([AP]M)$/iu.exec(value.trim());
  if (!match) throw new Error("Invalid Connexionz document time");
  const hour = (Number(match[1]) % 12) + (match[3]!.toUpperCase() === "PM" ? 12 : 0);
  const clock = `${String(hour).padStart(2, "0")}:${match[2]}:00`;
  const nearest = [-1, 0, 1]
    .flatMap((offset) => {
      const date = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now + offset * 86_400_000);
      // A neighbouring day may skip this clock entirely.
      try {
        return [parseWallClock(`${date} ${clock}`, timeZone, now)];
      } catch {
        return [];
      }
    })
    .reduce(
      (best, time) => (Math.abs(time - now) < Math.abs(best - now) ? time : best),
      Number.NEGATIVE_INFINITY,
    );
  if (now - nearest > MAX_AGE_MS || nearest - now > MAX_AHEAD_MS)
    throw new Error("Stale Connexionz document");
  return nearest;
}

function read(feed: Feed, options: ConnexionzOptions, path: string, query: URLSearchParams) {
  return readVendorDocument(options, `${feed.url.replace(/\/+$/u, "")}/${path}?${query}`, {
    interval: feed.pollIntervalSeconds ?? 30,
  });
}

interface Estimate {
  readonly stopId: string;
  readonly routeId: string;
  readonly time: number;
}

async function readBoard(
  feed: Feed,
  options: ConnexionzOptions,
  stopId: string,
  routeIds: ReadonlySet<string>,
): Promise<Estimate[]> {
  const body = await read(feed, options, "PlatformET", new URLSearchParams({ Tag: stopId }));
  const document = Schema.decodeUnknownSync(boardSchema)(body);
  if (String(document.Tag) !== stopId) throw new Error("Connexionz board stop mismatch");
  const created = createdAt(document.Created, feed.timeZone, (options.now ?? Date.now)());
  return document.Projects.filter((project) => project.Tag === feed.projectTag).flatMap((project) =>
    project.Routes.filter((route) => routeIds.has(route.No)).flatMap((route) =>
      route.Destinations.flatMap((destination) =>
        destination.Trips.flatMap(({ ET }) => {
          // A trip without an estimate is a timetable entry, not a live departure.
          if (ET === null) return [];
          if (!Number.isFinite(ET) || ET < 0) throw new Error("Invalid Connexionz estimate");
          return [{ stopId, routeId: route.No, time: created + ET * 60_000 }];
        }),
      ),
    ),
  );
}

/** Estimates carry no trip, so each takes the nearest call its route publishes at that stop. */
function matchCall(estimate: Estimate, calls: readonly ScheduledCall[]): ScheduledCall | undefined {
  let best: ScheduledCall | undefined;
  for (const call of calls) {
    if (call.stopId !== estimate.stopId || call.routeId !== estimate.routeId) continue;
    const late = estimate.time - call.time;
    if (late < -(call.first ? MAX_EARLY_START_MS : MAX_EARLY_MS) || late > MAX_LATE_MS) continue;
    if (!best || Math.abs(late) < Math.abs(estimate.time - best.time)) best = call;
  }
  return best;
}

function toArrival(
  estimate: Estimate,
  calls: readonly ScheduledCall[],
  now: number,
): ArrivalPrediction[] {
  const call = matchCall(estimate, calls);
  if (call && !call.boardable) return [];
  if (
    !call &&
    calls.some(
      (other) =>
        other.stopId === estimate.stopId && other.routeId === estimate.routeId && !other.boardable,
    )
  )
    // Where trips end, an unexplained estimate may be an arrival nobody can board.
    return [];
  return [
    {
      tripId: call?.tripId ?? `connexionz:${estimate.routeId}:${estimate.stopId}:${estimate.time}`,
      routeId: estimate.routeId,
      stopId: estimate.stopId,
      directionId: 0,
      directionInferred: true,
      stopSequence: call?.stopSequence ?? 0,
      // A minute-resolution "0" stays due for the rest of that minute.
      predictedTime: estimate.time < now ? now + 30_000 : estimate.time,
      delaySeconds: 0,
      scheduleRelationship: "SCHEDULED",
      isRealtime: true,
    },
  ];
}

export async function fetchConnexionzArrivals(
  feed: Feed,
  options: ConnexionzOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const routeIds = new Set(
    Object.keys(feed.routeNames).filter(
      (id) => !options.routeIds?.size || options.routeIds.has(id),
    ),
  );
  const requested = [
    ...new Set(
      options.stopIds ??
        [...(options.stopIdsByRoute ?? [])].flatMap(([routeId, ids]) =>
          routeIds.has(routeId) ? [...ids] : [],
        ),
    ),
  ].sort();
  if (!requested.length || !routeIds.size) return { arrivals: [], partial: false };
  const selected = requested.slice(
    0,
    Math.max(0, Math.min(MAX_REQUESTS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const estimates: Estimate[] = [];
  let failed = 0,
    cause: unknown;
  for (let i = 0; i < selected.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      selected
        .slice(i, i + CONCURRENCY)
        .map((stopId) => readBoard(feed, options, stopId, routeIds)),
    );
    for (const result of results)
      if (result.status === "fulfilled") estimates.push(...result.value);
      else {
        failed++;
        cause = result.reason;
      }
  }
  if (selected.length && failed === selected.length)
    throw new Error("Connexionz departure boards unavailable", { cause });
  const partial = failed > 0 || selected.length < requested.length;
  if (!estimates.length) return { arrivals: [], partial };
  // Without the published calls a loop's ending arrival would read as a departure.
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!lookup) throw new Error("Connexionz static schedules unavailable");
  const calls = await Effect.runPromise(
    lookup([...routeIds], new Set(estimates.map((estimate) => estimate.stopId))),
  );
  const now = (options.now ?? Date.now)();
  const wanted = estimates.filter(
    (estimate) => options.stopIdsByRoute?.get(estimate.routeId)?.has(estimate.stopId) ?? true,
  );
  return { arrivals: wanted.flatMap((estimate) => toArrival(estimate, calls, now)), partial };
}

async function fetchRouteVehicles(
  feed: Feed,
  options: ConnexionzOptions,
  routeId: string,
  routes: readonly RouteTopology[],
): Promise<LiveVehiclePosition[]> {
  const body = await read(
    feed,
    options,
    "RoutePosition",
    new URLSearchParams({
      ProjectTag: String(feed.projectTag),
      No: routeId,
      Name: feed.routeNames[routeId]!,
    }),
  );
  const document = Schema.decodeUnknownSync(positionsSchema)(body);
  const timestamp = createdAt(document.created, feed.timeZone, (options.now ?? Date.now)());
  return document.trips.map(({ tag, pos }) => {
    // The publisher's y axis points down the screen, so north is negative.
    const latitude = (Math.atan(Math.sinh(-pos.y / MERCATOR_RADIUS_M)) * 180) / Math.PI,
      longitude = ((pos.x / MERCATOR_RADIUS_M) * 180) / Math.PI;
    if (!(Math.abs(latitude) <= 85.06) || !(Math.abs(longitude) <= 180))
      throw new Error("Invalid Connexionz vehicle position");
    return {
      // No bus number is published; the running trip is the only stable identity.
      vehicleId: String(tag),
      tripId: String(tag),
      routeId,
      directionId: inferVehicleDirectionFromTopology(
        routes,
        routeId,
        latitude,
        longitude,
        undefined,
      ),
      latitude,
      longitude,
      timestamp,
    };
  });
}

export function createConnexionzRealtimeSource(
  options: ConnexionzOptions & { readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { feed } = options;
          const routeIds = Object.keys(feed.routeNames).filter(
            (id) => !filter?.routeIds?.size || filter.routeIds.has(id),
          );
          const budget = Math.max(
            0,
            Math.min(MAX_REQUESTS_PER_READ, Math.floor(filter?.maxSubrequests ?? Infinity)),
          );
          const stopIds =
            filter?.stopIds?.size || filter?.stopIdsByRoute?.size
              ? filter.stopIds
              : new Set(topology.routes.flatMap((route) => route.stops.map(({ id }) => id)));
          const stops =
            stopIds ??
            new Set(routeIds.flatMap((id) => [...(filter?.stopIdsByRoute?.get(id) ?? [])]));
          // Positions take what the boards leave, but never more than half from them.
          const boards = filter?.vehiclesOnly
            ? 0
            : Math.min(stops.size, Math.max(budget - routeIds.length, Math.floor(budget / 2)));
          const polled = routeIds.slice(0, budget - boards);
          if (routeIds.length && !polled.length)
            throw new Error("Connexionz vehicle budget exhausted");
          const [fixes, calls] = await Promise.all([
            Promise.allSettled(
              polled.map((routeId) => fetchRouteVehicles(feed, options, routeId, topology.routes)),
            ),
            (filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchConnexionzArrivals(feed, {
                  ...options,
                  ...filter,
                  stopIds,
                  maxSubrequests: budget - polled.length,
                })
            ).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
          ]);
          const failedFixes = fixes.filter((result) => result.status === "rejected");
          const vehiclesFailed = polled.length > 0 && failedFixes.length === polled.length;
          if (vehiclesFailed && (filter?.vehiclesOnly || !calls.ok))
            throw calls.ok ? failedFixes[0]!.reason : calls.error;
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: fixes.flatMap((result) =>
              result.status === "fulfilled" ? result.value : [],
            ),
            arrivals: calls.ok ? calls.value.arrivals : [],
            partial:
              failedFixes.length > 0 ||
              polled.length < routeIds.length ||
              !calls.ok ||
              calls.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Connexionz realtime unavailable",
            cause,
          }),
      }),
  };
}
