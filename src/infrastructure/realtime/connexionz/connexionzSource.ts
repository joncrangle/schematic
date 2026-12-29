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
import { staticTripIdOf, type TripTerminalLookup } from "~/domain/surface/boarding";
import type { RouteTopology } from "~/domain/surface/topologySource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { parseWallClock } from "../wallClock";

type Feed = Extract<RealtimeFeedConfig, { kind: "connexionz" }>;
type BoardFeed = Extract<RealtimeFeedConfig, { kind: "connexionz_boards" }>;
export interface ConnexionzOptions extends VendorOptions {
  readonly agencyId: string;
  readonly getScheduledStopTimes?: ScheduledStopLookup;
}

/** Boards and route positions share this, as each request can cost a fetch plus two edge-cache calls. */
const MAX_REQUESTS_PER_READ = 14;
const CONCURRENCY = 4;
/** Boards read beside GTFS-RT leave room for its two documents in the same subrequest budget. */
const MAX_BOARDS_BESIDE_TRIP_UPDATES = 12;
const MAX_AGE_MS = 5 * 60_000;
const MAX_AHEAD_MS = 2 * 60_000;
const MAX_EARLY_MS = 10 * 60_000;
/** Buses hold for their start time; only minute rounding puts a departure ahead of it. */
const MAX_EARLY_START_MS = 150_000;
const MAX_LATE_MS = 30 * 60_000;
/** How long before its first departure a bus may reach the stop it starts from. */
const MAX_LAYOVER_MS = 25 * 60_000;
/** A trip update and a board that name one bus agree on its time this closely. */
const SAME_CALL_MS = 150_000;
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
              Name: Schema.String,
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

function read(
  feed: Feed | BoardFeed,
  options: VendorOptions,
  path: string,
  query: URLSearchParams,
) {
  return readVendorDocument(options, `${feed.url.replace(/\/+$/u, "")}/${path}?${query}`, {
    interval: feed.pollIntervalSeconds ?? 30,
  });
}

/** The host's route numbers wanted here, each with its static route id. */
function hostRoutes(feed: Feed, wanted?: ReadonlySet<string>): ReadonlyMap<string, string> {
  return new Map(
    Object.keys(feed.routeNames)
      .map((number) => [number, feed.routeIds?.[number] ?? number] as const)
      .filter(([, routeId]) => !wanted?.size || wanted.has(routeId)),
  );
}

/** The tag of a static stop's board. A feed that maps its stops has none for the others. */
function tagOf(feed: Feed | BoardFeed, stopId: string): string | undefined {
  return feed.kind === "connexionz" && feed.stopTags ? feed.stopTags[stopId] : stopId;
}

interface Estimate {
  readonly stopId: string;
  readonly routeId: string;
  readonly time: number;
  /** The destination on the bus's sign, which is its static `trip_headsign`. */
  readonly destination: string;
}

async function readBoard(
  feed: Feed | BoardFeed,
  options: VendorOptions,
  stopId: string,
  routeOf: (number: string) => string | undefined,
): Promise<Estimate[]> {
  const tag = tagOf(feed, stopId);
  if (tag === undefined) return [];
  const body = await read(feed, options, "PlatformET", new URLSearchParams({ Tag: tag }));
  const document = Schema.decodeUnknownSync(boardSchema)(body);
  if (String(document.Tag) !== tag) throw new Error("Connexionz board stop mismatch");
  const created = createdAt(document.Created, feed.timeZone, (options.now ?? Date.now)());
  return document.Projects.filter((project) => project.Tag === feed.projectTag).flatMap((project) =>
    project.Routes.flatMap((route) => {
      const routeId = routeOf(route.No);
      if (routeId === undefined) return [];
      return route.Destinations.flatMap((destination) =>
        destination.Trips.flatMap(({ ET }) => {
          // A trip without an estimate is a timetable entry, not a live departure.
          if (ET === null) return [];
          if (!Number.isFinite(ET) || ET < 0) throw new Error("Invalid Connexionz estimate");
          return [
            {
              stopId,
              routeId,
              time: created + ET * 60_000,
              destination: destination.Name.trim(),
            },
          ];
        }),
      );
    }),
  );
}

async function readBoards(
  feed: Feed | BoardFeed,
  options: VendorOptions,
  stopIds: readonly string[],
  routeOf: (number: string) => string | undefined,
): Promise<{ estimates: Estimate[]; failed: number }> {
  const estimates: Estimate[] = [];
  let failed = 0,
    cause: unknown;
  for (let i = 0; i < stopIds.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      stopIds.slice(i, i + CONCURRENCY).map((stopId) => readBoard(feed, options, stopId, routeOf)),
    );
    for (const result of results)
      if (result.status === "fulfilled") estimates.push(...result.value);
      else {
        failed++;
        cause = result.reason;
      }
  }
  if (stopIds.length && failed === stopIds.length)
    throw new Error("Connexionz departure boards unavailable", { cause });
  return { estimates, failed };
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
  dropUnmatched?: boolean,
): ArrivalPrediction[] {
  const call = matchCall(estimate, calls);
  if (call && !call.boardable) return [];
  if (!call && dropUnmatched) return [];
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
  const routes = hostRoutes(feed, options.routeIds);
  const routeIds = new Set(routes.values());
  const requested = [
    ...new Set(
      options.stopIds ??
        [...(options.stopIdsByRoute ?? [])].flatMap(([routeId, ids]) =>
          routeIds.has(routeId) ? [...ids] : [],
        ),
    ),
  ]
    .filter((stopId) => tagOf(feed, stopId) !== undefined)
    .sort();
  if (!requested.length || !routeIds.size) return { arrivals: [], partial: false };
  const selected = requested.slice(
    0,
    Math.max(0, Math.min(MAX_REQUESTS_PER_READ, Math.floor(options.maxSubrequests ?? Infinity))),
  );
  const { estimates, failed } = await readBoards(feed, options, selected, (number) =>
    routes.get(number),
  );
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
  return {
    arrivals: wanted.flatMap((estimate) => toArrival(estimate, calls, now, feed.dropUnmatched)),
    partial,
  };
}

/**
 * Departures the boards add to a trip feed that lists only each bus's next call.
 *
 * A board times the bus's arrival, so where a trip starts it runs early by the layover, and it
 * drops a bus already waiting there. Trip updates state those departures, so a listed call always
 * stands and the board row for the same bus is left out.
 */
export async function fetchConnexionzBoardCalls(
  feed: BoardFeed,
  options: VendorOptions &
    RealtimeFetchOptions & {
      readonly getScheduledStopTimes?: ScheduledStopLookup;
      readonly getTripTerminals?: TripTerminalLookup;
      /** Every current trip-update call at the requested stops. */
      readonly listed: readonly ArrivalPrediction[];
    },
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested = [...new Set(options.stopIds)];
  const selected = requested.slice(
    0,
    Math.max(
      0,
      Math.min(MAX_BOARDS_BESIDE_TRIP_UPDATES, Math.floor(options.maxSubrequests ?? Infinity)),
    ),
  );
  const { estimates, failed } = await readBoards(feed, options, selected, (id) =>
    !options.routeIds?.size || options.routeIds.has(id) ? id : undefined,
  );
  // A stop past the cap keeps its trip updates, so only a failed board leaves the read short.
  const partial = failed > 0;
  if (!estimates.length) return { arrivals: [], partial };
  const lookup = options.getScheduledStopTimes?.callsAt;
  if (!lookup) throw new Error("Connexionz static schedules unavailable");
  const now = (options.now ?? Date.now)();
  const routeIds = [...new Set(estimates.map((estimate) => estimate.routeId))];
  const calls = await Effect.runPromise(
    lookup(routeIds, new Set(estimates.map((estimate) => estimate.stopId))),
  );
  const signs = new Map<string, string | undefined>();
  if (options.getTripTerminals)
    for (const routeId of routeIds) {
      const tripIds = [
        ...new Set([
          ...calls
            .filter((call) => call.routeId === routeId && Math.abs(call.time - now) < 2 * 3600_000)
            .map((call) => call.tripId),
          ...options.listed.flatMap((call) =>
            call.routeId === routeId ? (staticTripIdOf(call) ?? []) : [],
          ),
        ]),
      ];
      const terminals = await Effect.runPromise(options.getTripTerminals(routeId, tripIds));
      for (const [tripId, { headsign }] of terminals) signs.set(tripId, headsign?.trim());
    }
  const groups = new Map<string, Estimate[]>();
  for (const estimate of estimates) {
    const key = JSON.stringify([estimate.stopId, estimate.routeId]);
    groups.set(key, [...(groups.get(key) ?? []), estimate]);
  }
  const arrivals = [...groups.values()].flatMap((rows) => {
    const { stopId, routeId } = rows[0]!;
    const here = (call: { readonly stopId?: string; readonly routeId: string }) =>
      call.stopId === stopId && call.routeId === routeId;
    return addedCalls(rows, calls.filter(here), options.listed.filter(here), signs, now);
  });
  return { arrivals, partial };
}

/** The board rows of one route at one stop that no trip update already covers. */
function addedCalls(
  rows: readonly Estimate[],
  calls: readonly ScheduledCall[],
  listed: readonly ArrivalPrediction[],
  signs: ReadonlyMap<string, string | undefined>,
  now: number,
): ArrivalPrediction[] {
  const known = new Set(calls.map((call) => signs.get(call.tripId)));
  const starts = new Set(calls.filter((call) => call.first).map((call) => call.tripId));
  // A sign the timetable never shows here was reworded since the seed, so it rules out no trip.
  const goesTo = (tripId: string | undefined, { destination }: Estimate) => {
    const sign = tripId === undefined ? undefined : signs.get(tripId);
    if (!sign || sign === destination || !known.has(destination)) return true;
    // Past its start, a board drops the calls already made: "A → B → C" reads "C" at B.
    return !starts.has(tripId!) && sign.endsWith(`→ ${destination}`);
  };
  const taken = new Set(listed.map(staticTripIdOf));
  const open = new Set(rows);
  for (const call of listed) {
    const tripId = staticTripIdOf(call);
    // A listed start is matched below, as its board row can be a layover earlier.
    if (tripId !== undefined && starts.has(tripId)) continue;
    const apart = (row: Estimate) => Math.abs(row.time - call.predictedTime);
    // A bus that has left covers only a row the board has yet to clear, never the next bus.
    const latest = call.predictedTime <= now ? now + 60_000 : Infinity;
    const [same] = [...open]
      .filter((row) => goesTo(tripId, row) && apart(row) <= SAME_CALL_MS && row.time <= latest)
      .sort((a, b) => apart(a) - apart(b));
    if (same) open.delete(same);
  }
  return [...open]
    .sort((a, b) => a.time - b.time)
    .flatMap((row): ArrivalPrediction[] => {
      let call: ScheduledCall | undefined;
      for (const candidate of calls) {
        const late = row.time - candidate.time;
        if (!candidate.boardable || !goesTo(candidate.tripId, row)) continue;
        if (taken.has(candidate.tripId) && !candidate.first) continue;
        if (late < -(candidate.first ? MAX_LAYOVER_MS : MAX_EARLY_MS) || late > MAX_LATE_MS)
          continue;
        if (!call || Math.abs(late) < Math.abs(row.time - call.time)) call = candidate;
      }
      if (call?.first) {
        // Past its start time, only trip updates can tell a late bus from one that never came.
        if (taken.has(call.tripId) || call.time <= now) return [];
      } else if (!call && calls.some((other) => other.first || !other.boardable)) return [];
      if (call) taken.add(call.tripId);
      const time = call?.first ? Math.max(row.time, call.time) : row.time;
      return [
        {
          tripId: call?.tripId ?? `connexionz:${row.routeId}:${row.stopId}:${row.time}`,
          routeId: row.routeId,
          stopId: row.stopId,
          directionId: 0,
          directionInferred: true,
          stopSequence: call?.stopSequence ?? 0,
          predictedTime: time < now ? now + 30_000 : time,
          delaySeconds: 0,
          scheduleRelationship: "SCHEDULED",
          isRealtime: true,
          // Without a trip to name the destination, the bus's own sign does.
          ...(call ? {} : { headsign: row.destination }),
        },
      ];
    });
}

async function fetchRouteVehicles(
  feed: Feed,
  options: ConnexionzOptions,
  number: string,
  routeId: string,
  routes: readonly RouteTopology[],
): Promise<LiveVehiclePosition[]> {
  const body = await read(
    feed,
    options,
    "RoutePosition",
    new URLSearchParams({
      ProjectTag: String(feed.projectTag),
      No: number,
      Name: feed.routeNames[number]!,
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
      ...(feed.stopTags ? {} : { tripId: String(tag) }),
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
          const routes = [...hostRoutes(feed, filter?.routeIds)];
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
            new Set(routes.flatMap(([, id]) => [...(filter?.stopIdsByRoute?.get(id) ?? [])]));
          // Positions take what the boards leave, but never more than half from them.
          const boards = filter?.vehiclesOnly
            ? 0
            : Math.min(stops.size, Math.max(budget - routes.length, Math.floor(budget / 2)));
          const polled = routes.slice(0, budget - boards);
          if (routes.length && !polled.length)
            throw new Error("Connexionz vehicle budget exhausted");
          const [fixes, calls] = await Promise.all([
            Promise.allSettled(
              polled.map(([number, routeId]) =>
                fetchRouteVehicles(feed, options, number, routeId, topology.routes),
              ),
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
              polled.length < routes.length ||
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
