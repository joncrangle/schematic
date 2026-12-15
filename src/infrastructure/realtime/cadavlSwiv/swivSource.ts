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
import { parseWallClock } from "../wallClock";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "cadavl_swiv" }>;

/** Stop boards are fetched one by one, so a refresh never asks for more than this many. */
const MAX_BOARD_REQUESTS = 20;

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
  feed: Pick<Feed, "lineMap" | "timeZone">,
  now: number,
): ArrivalPrediction[] {
  const board = Schema.decodeUnknownSync(boardSchema)(body);
  const arrivals: ArrivalPrediction[] = [];
  for (const line of board.listeHoraires) {
    const routeId = feed.lineMap[String(line.idLigne)];
    // A line missing from the seeded map has no static route to show it on.
    if (!routeId) continue;
    for (const destination of line.destination) {
      for (const row of destination.horaires) {
        // The rider page strikes out state 1 and prints no prediction for state 2.
        if (row.etatPassage !== 0) continue;
        const predictedTime = swivClockTime(row.horaire, feed.timeZone, now);
        if (predictedTime < now) continue;
        const scheduled =
          row.horaireApplicable > 0
            ? swivClockTime(row.horaireApplicable, feed.timeZone, now)
            : predictedTime;
        const headsign = destination.libelle.replace(/\s+/gu, " ").trim();
        arrivals.push({
          tripId: `swiv:${row.idHoraire}`,
          routeId,
          stopId,
          directionId: 0,
          directionInferred: true,
          stopSequence: 0,
          predictedTime,
          delaySeconds: Math.round((predictedTime - scheduled) / 1000),
          scheduleRelationship: "SCHEDULED",
          // The rider page boxes state 0 times, which are not live estimates.
          isRealtime: row.etatHoraire !== 0 && destination.modeManu !== true,
          ...(headsign ? { headsign } : {}),
        });
      }
    }
  }
  return arrivals;
}

export function decodeSwivVehicles(
  body: unknown,
  feed: Pick<Feed, "lineMap">,
  routes: readonly RouteTopology[],
  observedAt: number,
  allowedRouteIds?: ReadonlySet<string>,
): LiveVehiclePosition[] {
  const vehicles: LiveVehiclePosition[] = [];
  for (const row of Schema.decodeUnknownSync(vehiclesSchema)(body).vehicule) {
    const lineId = row.conduite?.idLigne;
    const routeId = lineId == null ? undefined : feed.lineMap[String(lineId)];
    // Unassigned buses and lines without a static route carry no rider meaning.
    if (!routeId || (allowedRouteIds?.size && !allowedRouteIds.has(routeId))) continue;
    const { lat, lng } = row.localisation;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      throw new Error("Invalid SWIV vehicle fix");
    const cap = row.localisation.cap;
    const bearing = cap != null && cap > 0 && cap <= 360 ? cap % 360 : undefined;
    const speed = row.conduite?.vitesse;
    vehicles.push({
      vehicleId: String(row.id),
      routeId,
      directionId: inferVehicleDirectionFromTopology(routes, routeId, lat, lng, bearing),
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

export async function fetchSwivArrivals(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  const requested =
    options.stopIds ??
    new Set([...(options.stopIdsByRoute?.values() ?? [])].flatMap((ids) => [...ids]));
  // Without a stop allowlist there is no board to read; never sweep the network.
  if (!requested.size) return { arrivals: [], partial: false };
  const wanted = [...requested].filter((stopId) => feed.stopMap[stopId] !== undefined);
  const budget = Math.max(
    0,
    Math.min(MAX_BOARD_REQUESTS, Math.floor(options.maxSubrequests ?? MAX_BOARD_REQUESTS)),
  );
  if (!wanted.length) return { arrivals: [], partial: false };
  if (budget < 1) return { arrivals: [], partial: true };
  const selected = wanted.slice(0, budget);
  const arrivals: ArrivalPrediction[] = [];
  let failed = 0;
  // Sequential and bounded: one request per stop board.
  for (const stopId of selected) {
    try {
      const body = await readVendorDocument(
        options,
        `${baseUrl(feed)}/horaires/pta/${encodeURIComponent(feed.stopMap[stopId]!)}`,
        { interval: feed.pollIntervalSeconds ?? 30 },
      );
      arrivals.push(...decodeSwivBoard(body, stopId, feed, (options.now ?? Date.now)()));
    } catch {
      failed++;
    }
  }
  if (failed === selected.length) throw new Error("SWIV stop boards unavailable");
  return {
    arrivals: arrivals.filter(
      (a) =>
        (!options.routeIds?.size || options.routeIds.has(a.routeId)) &&
        (!options.stopIdsByRoute?.size ||
          options.stopIdsByRoute.get(a.routeId)?.has(a.stopId!) === true),
    ),
    partial: failed > 0 || selected.length < wanted.length,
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
          const [fixes, calls] = await Promise.allSettled([
            budget < 1
              ? Promise.reject(new Error("SWIV vehicle budget exhausted"))
              : readVendorDocument(options, `${baseUrl(options.feed)}/topo/vehicules`, {
                  interval: options.feed.pollIntervalSeconds ?? 30,
                }).then((body) =>
                  decodeSwivVehicles(body, options.feed, topology.routes, now, filter?.routeIds),
                ),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchSwivArrivals(options.feed, {
                  ...options,
                  ...filter,
                  maxSubrequests: budget - 1,
                }),
          ]);
          const boardsRead =
            !filter?.vehiclesOnly && (filter?.stopIds?.size || filter?.stopIdsByRoute?.size);
          // With no board read, the vehicle document is the whole answer.
          if (fixes.status === "rejected" && (calls.status === "rejected" || !boardsRead))
            throw fixes.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: now,
            vehicles: fixes.status === "fulfilled" ? fixes.value : [],
            arrivals: calls.status === "fulfilled" ? calls.value.arrivals : [],
            partial:
              fixes.status === "rejected" || calls.status === "rejected" || calls.value.partial,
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
