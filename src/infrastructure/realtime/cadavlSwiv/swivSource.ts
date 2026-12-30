import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { RouteTopology } from "~/domain/surface/topologySource";
import { inferVehicleDirectionFromTopology } from "~/domain/surface/topologyDirection";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { conditionalCacheKey } from "../fetchDecodedFeeds";
import { parseWallClock } from "../wallClock";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "cadavl_swiv" }>;

// A cold Workers read costs a cache lookup, a fetch and a cache write, and an invocation allows 50.
const MAX_BOARD_REQUESTS = 13;
/** A board whose newest time is older than this is a stuck document, not a quiet stop. */
const STUCK_BOARD_MS = 5 * 60_000;
/** Live fleets change within seconds; single buses lay over, so only a whole fleet counts. */
const FROZEN_FLEET_MS = 10 * 60_000;

const vehiclesSchema = Schema.Struct({
  vehicule: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      localisation: Schema.Struct({
        lat: Schema.Number,
        lng: Schema.Number,
        cap: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
      conduite: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            idLigne: Schema.optional(Schema.NullOr(Schema.Number)),
            vitesse: Schema.optional(Schema.NullOr(Schema.Number)),
          }),
        ),
      ),
    }),
  ),
});
const boardSchema = Schema.Struct({
  listeHoraires: Schema.Array(
    Schema.Struct({
      idLigne: Schema.Number,
      destination: Schema.Array(
        Schema.Struct({
          libelle: Schema.String,
          modeManu: Schema.optional(Schema.Boolean),
          horaires: Schema.Array(
            Schema.Struct({
              idHoraire: Schema.Number,
              etatHoraire: Schema.Number,
              etatPassage: Schema.Number,
              horaire: Schema.Number,
              horaireApplicable: Schema.Number,
            }),
          ),
        }),
      ),
    }),
  ),
});

function localDate(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(epoch);
}
function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
/**
 * SWIV times count seconds from the operator's local midnight, with no date.
 * Place them in the window from six hours before the read to eighteen after.
 */
export function swivClockTime(seconds: number, timeZone: string, now: number): number {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds >= 48 * 3600)
    throw new Error("Invalid SWIV time");
  const clock = seconds % 86_400;
  const hh = String(Math.floor(clock / 3600)).padStart(2, "0"),
    mm = String(Math.floor((clock % 3600) / 60)).padStart(2, "0"),
    ss = String(clock % 60).padStart(2, "0");
  const today = localDate(now, timeZone);
  for (const offset of [0, -1, 1]) {
    const day = shiftDate(today, offset + Math.floor(seconds / 86_400));
    const time = parseWallClock(`${day} ${hh}:${mm}:${ss}`, timeZone);
    if (time >= now - 6 * 3_600_000 && time < now + 18 * 3_600_000) return time;
  }
  throw new Error("SWIV time is outside the current service window");
}

export function decodeSwivBoard(
  body: unknown,
  stopId: string,
  feed: Pick<Feed, "lineMap" | "timeZone" | "liveWithinMinutes">,
  now: number,
): { arrivals: ArrivalPrediction[]; partial: boolean } {
  const board = Schema.decodeUnknownSync(boardSchema)(body);
  const arrivals: ArrivalPrediction[] = [];
  let partial = false;
  let newest = -Infinity;
  const liveUntil = now + (feed.liveWithinMinutes ?? Infinity) * 60_000;
  for (const line of board.listeHoraires) {
    const routeId = feed.lineMap[String(line.idLigne)];
    // A line missing from the seeded map has no route to show, so the board is incomplete.
    if (!routeId) {
      partial ||= line.destination.some((destination) => destination.horaires.length > 0);
      continue;
    }
    for (const destination of line.destination) {
      for (const row of destination.horaires) {
        // The rider page strikes out state 1 and prints no prediction for state 2.
        if (row.etatPassage !== 0) continue;
        const predictedTime = swivClockTime(row.horaire, feed.timeZone, now);
        newest = Math.max(newest, predictedTime);
        if (predictedTime < now) continue;
        const scheduled =
          row.horaireApplicable > 0
            ? swivClockTime(row.horaireApplicable, feed.timeZone, now)
            : predictedTime;
        const headsign = destination.libelle.replace(/\s+/gu, " ").trim();
        // SWIV states state 1 for tomorrow's first buses too.
        // A late bus stays live: moved to its scheduled time, it could be dropped as departed.
        const isFar = predictedTime > liveUntil && scheduled > liveUntil;
        const tracked = row.etatHoraire !== 0 && destination.modeManu !== true;
        arrivals.push({
          tripId: `swiv:${row.idHoraire}`,
          routeId,
          stopId,
          directionId: 0,
          directionInferred: true,
          stopSequence: 0,
          predictedTime: isFar ? scheduled : predictedTime,
          delaySeconds: isFar ? 0 : Math.round((predictedTime - scheduled) / 1000),
          scheduleRelationship: "SCHEDULED",
          // The rider page boxes state 0 times, which are not live estimates.
          isRealtime: !isFar && tracked,
          ...(isFar ? { isTimetabled: true as const } : {}),
          ...(isFar && tracked ? { dashedPastLimit: true as const } : {}),
          ...(headsign ? { headsign } : {}),
        });
      }
    }
  }
  if (Number.isFinite(newest) && newest < now - STUCK_BOARD_MS)
    throw new Error("SWIV stop board has stopped updating");
  return { arrivals, partial };
}

export function decodeSwivVehicles(
  body: unknown,
  feed: Pick<Feed, "lineMap">,
  routes: readonly RouteTopology[],
  observedAt: number,
): LiveVehiclePosition[] {
  const vehicles: LiveVehiclePosition[] = [];
  for (const row of Schema.decodeUnknownSync(vehiclesSchema)(body).vehicule) {
    const lineId = row.conduite?.idLigne;
    const routeId = (lineId == null ? undefined : feed.lineMap[String(lineId)]) ?? "";
    const { lat, lng } = row.localisation;
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      // An unplaceable unassigned row must not fail the routed fleet.
      if (!routeId) continue;
      throw new Error("Invalid SWIV vehicle fix");
    }
    const cap = row.localisation.cap;
    const bearing = cap != null && cap > 0 && cap <= 360 ? cap % 360 : undefined;
    const speed = row.conduite?.vitesse;
    vehicles.push({
      vehicleId: String(row.id),
      routeId,
      directionId: routeId
        ? inferVehicleDirectionFromTopology(routes, routeId, lat, lng, bearing)
        : 0,
      latitude: lat,
      longitude: lng,
      ...(bearing === undefined ? {} : { bearing }),
      // SWIV reports km/h.
      ...(speed != null && speed >= 0 ? { speed: speed / 3.6 } : {}),
      // The document carries no fix time, so the read time stands in.
      timestamp: observedAt,
    });
  }
  return vehicles;
}

function baseUrl(feed: Pick<Feed, "url">): string {
  return feed.url.replace(/\/+$/u, "");
}

interface FleetMark {
  readonly fingerprint: string;
  readonly since: number;
}
const fleetMarks = new Map<string, FleetMark>();

/** SWIV sends no fix time, so positions that never change are the only sign of a dead feed. */
async function assertFleetMoving(
  url: string,
  vehicles: readonly LiveVehiclePosition[],
  now: number,
): Promise<void> {
  if (vehicles.length < 2) return;
  const fingerprint = JSON.stringify(vehicles.map((v) => [v.vehicleId, v.latitude, v.longitude]));
  let mark = fleetMarks.get(url);
  if (mark?.fingerprint !== fingerprint) {
    mark = { fingerprint, since: now };
    // Isolates are short-lived, so the first sighting is shared through the edge cache.
    const cache = (globalThis as typeof globalThis & { caches?: { default?: Cache } }).caches
      ?.default;
    if (cache) {
      try {
        const key = await conditionalCacheKey(url, new Headers(), "swiv-fleet-mark-v1");
        const stored = (await (await cache.match(key))?.json()) as FleetMark | undefined;
        if (stored?.fingerprint === fingerprint && Number.isFinite(stored.since)) mark = stored;
        else
          await cache.put(
            key,
            Response.json(mark, { headers: { "Cache-Control": "public, max-age=86400" } }),
          );
      } catch {
        // Without the edge cache the check still holds within this isolate.
      }
    }
    fleetMarks.set(url, mark);
  }
  if (now - mark.since >= FROZEN_FLEET_MS) throw new Error("SWIV vehicle positions are frozen");
}

/**
 * The requested stops in reading order: each route's nearest, then each route's
 * next. A cap taken route by route leaves the later routes with no board read.
 */
function boardOrder(
  requested: ReadonlySet<string>,
  stopIdsByRoute: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): string[] {
  const routes = [...(stopIdsByRoute?.values() ?? [])].map((ids) => [...ids]);
  const deepest = Math.max(0, ...routes.map((ids) => ids.length));
  const ordered = new Set<string>();
  for (let rank = 0; rank < deepest; rank++) {
    for (const ids of routes) {
      const stopId = ids[rank];
      if (stopId !== undefined && requested.has(stopId)) ordered.add(stopId);
    }
  }
  return [...new Set([...ordered, ...requested])];
}

export async function fetchSwivArrivals(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested =
    options.stopIds ??
    new Set([...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]));
  // Without a stop allowlist there is no board to read; never sweep the network.
  if (!requested.size) return { arrivals: [], partial: false };
  const wanted = boardOrder(requested, options.stopIdsByRoute).filter(
    (stopId) => feed.stopMap[stopId] !== undefined,
  );
  const budget = Math.max(
    0,
    Math.min(MAX_BOARD_REQUESTS, Math.floor(options.maxSubrequests ?? MAX_BOARD_REQUESTS)),
  );
  // A stop newer than the seeded map has no board to read, which is not a quiet stop.
  if (!wanted.length || budget < 1) return { arrivals: [], partial: true };
  // A stop SWIV splits in two has two boards, and each costs a request.
  const boards = wanted.flatMap((stopId) =>
    [feed.stopMap[stopId]!].flat().map((id) => ({ stopId, id })),
  );
  const selected = boards.slice(0, budget);
  const arrivals = new Map<string, ArrivalPrediction>();
  let failed = 0;
  let incomplete = wanted.length < requested.size;
  // Sequential and bounded: one request per stop board.
  for (const { stopId, id } of selected) {
    try {
      const body = await readVendorDocument(
        options,
        `${baseUrl(feed)}/horaires/pta/${encodeURIComponent(id)}`,
        { interval: feed.pollIntervalSeconds ?? 30 },
      );
      const board = decodeSwivBoard(body, stopId, feed, (options.now ?? Date.now)());
      // Two boards of one stop can list the same call, while a loop may call there twice.
      for (const arrival of board.arrivals)
        arrivals.set(`${stopId}|${arrival.tripId}|${arrival.predictedTime}`, arrival);
      incomplete ||= board.partial;
    } catch {
      failed++;
    }
  }
  if (failed === selected.length) throw new Error("SWIV stop boards unavailable");
  return {
    arrivals: [...arrivals.values()].filter(
      (a) =>
        (!options.routeIds?.size || options.routeIds.has(a.routeId)) &&
        (!options.stopIdsByRoute?.size ||
          options.stopIdsByRoute.get(a.routeId)?.has(a.stopId!) === true),
    ),
    partial: incomplete || failed > 0 || selected.length < boards.length,
  };
}

export function createSwivRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const now = (options.now ?? Date.now)();
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? MAX_BOARD_REQUESTS + 1));
          const vehiclesUrl = `${baseUrl(options.feed)}/topo/vehicules`;
          const [fixes, calls] = await Promise.allSettled([
            budget < 1
              ? Promise.reject(new Error("SWIV vehicle budget exhausted"))
              : readVendorDocument(options, vehiclesUrl, {
                  interval: options.feed.pollIntervalSeconds ?? 30,
                }).then(async (body) => {
                  const fleet = decodeSwivVehicles(body, options.feed, topology.routes, now);
                  // Judged before the route filter, so every caller sees the same fleet.
                  // Parked unassigned buses alone must not read as a frozen feed.
                  await assertFleetMoving(
                    vehiclesUrl,
                    fleet.filter((vehicle) => vehicle.routeId),
                    now,
                  );
                  return fleet.filter(
                    (v) => !filter?.routeIds?.size || filter.routeIds.has(v.routeId),
                  );
                }),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchSwivArrivals(options.feed, {
                  ...options,
                  ...filter,
                  maxSubrequests: budget - 1,
                }),
          ]);
          // Buses alone must not replace departures a caller already holds.
          if (calls.status === "rejected") throw calls.reason;
          const boardsRead =
            !filter?.vehiclesOnly && (filter?.stopIds?.size || filter?.stopIdsByRoute?.size);
          // With no board read, the vehicle document is the whole answer.
          if (fixes.status === "rejected" && !boardsRead) throw fixes.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: now,
            vehicles: fixes.status === "fulfilled" ? fixes.value : [],
            arrivals: calls.value.arrivals,
            partial: fixes.status === "rejected" || calls.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "SWIV realtime unavailable",
            cause,
          }),
      }),
  };
}
