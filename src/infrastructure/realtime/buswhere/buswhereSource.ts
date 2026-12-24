import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "buswhere" }>;
type Route = Feed["routes"][number];
type Arrival = ArrivalPrediction & { stopId: string };
type Vehicle = LiveVehiclePosition & { routeId: string };

/** A bus reports about every few seconds while it is in service. */
const MAX_FIX_AGE_MS = 3 * 60_000;

/** Seconds to the stop, or a word such as "arrived" or "departed". */
const Seconds = Schema.NullOr(Schema.Union([Schema.Number, Schema.String]));
const Document = Schema.Struct({
  devices: Schema.Array(
    Schema.Struct({
      device_id: Schema.Number,
      name: Schema.optional(Schema.NullOr(Schema.String)),
      position: Schema.Struct({ lat: Schema.Number, lon: Schema.Number }),
      updated_at: Schema.Number,
      gps_valid: Schema.Boolean,
      gps_stale: Schema.Boolean,
    }),
  ),
  stop_eta: Schema.NullOr(Schema.Record(Schema.String, Seconds)),
  other_routes_stop_eta: Schema.optional(
    Schema.NullOr(
      // An empty list stands in for this object on some answers.
      Schema.Union([
        Schema.Record(
          Schema.String,
          Schema.Array(Schema.Struct({ eta: Seconds, device_id: Schema.Number })),
        ),
        Schema.Array(Schema.Unknown),
      ]),
    ),
  ),
});
const decodeDocument = Schema.decodeUnknownSync(Document);

/**
 * Reads one route's answer. A route with several buses lists each one's time at a stop; otherwise
 * the single time stands. No time is marked live: nothing says when it was calculated, and a bus's
 * position can move on while its times stay as they were.
 */
export function decodeBusWhereRoute(
  route: Route,
  body: unknown,
  now: number,
  /** When the operator answered; a cached answer's seconds count from then. */
  fetchedAt = now,
): { arrivals: Arrival[]; vehicles: Vehicle[]; partial: boolean } {
  const document = decodeDocument(body);
  const vehicles = document.devices.flatMap((device): Vehicle[] => {
    const timestamp = device.updated_at * 1000;
    if (!device.gps_valid || device.gps_stale || now - timestamp > MAX_FIX_AGE_MS) return [];
    return [
      {
        vehicleId: String(device.device_id),
        ...(device.name ? { label: device.name } : {}),
        routeId: route.routeId,
        directionId: 0,
        latitude: device.position.lat,
        longitude: device.position.lon,
        timestamp,
      },
    ];
  });
  const own = new Set(document.devices.map((device) => device.device_id));
  const perDevice = document.other_routes_stop_eta;
  let partial = false;
  const arrivals = Object.entries(document.stop_eta ?? {}).flatMap(([id, soonest]): Arrival[] => {
    const stopId = route.stops[id];
    // An unmapped stop means the operator changed the route since the map was made.
    if (!stopId) {
      partial = true;
      return [];
    }
    // Other routes' buses share these lists, so only this route's devices count.
    const listed =
      perDevice && !Array.isArray(perDevice)
        ? (perDevice as Exclude<typeof perDevice, readonly unknown[]>)[id]?.filter((entry) =>
            own.has(entry.device_id),
          )
        : undefined;
    const times = listed?.length
      ? listed.map((entry) => ({ eta: entry.eta, key: entry.device_id }))
      : [{ eta: soonest, key: 0 }];
    return times.flatMap(({ eta: stated, key }): Arrival[] => {
      // A bus standing at the stop is still to leave it.
      const eta = stated === "arrived" ? 0 : stated;
      if (typeof eta === "string" && eta !== "departed") partial = true;
      return typeof eta !== "number" || eta < 0
        ? []
        : [
            {
              tripId: `buswhere:${route.slug}:${id}:${key}`,
              routeId: route.routeId,
              stopId,
              directionId: 0,
              directionAuthoritative: false,
              directionInferred: true,
              stopSequence: 0,
              predictedTime: fetchedAt + eta * 1000,
              delaySeconds: 0,
              scheduleRelationship: "SCHEDULED",
              isRealtime: false,
            },
          ];
    });
  });
  return { arrivals, vehicles, partial };
}

export async function fetchBusWhere(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
): Promise<{ arrivals: Arrival[]; vehicles: Vehicle[]; partial: boolean }> {
  const routes = feed.routes.filter((route) => {
    if (options.routeIds?.size && !options.routeIds.has(route.routeId)) return false;
    const wanted = options.stopIdsByRoute?.get(route.routeId) ?? options.stopIds;
    return (
      options.vehiclesOnly ||
      !wanted?.size ||
      Object.values(route.stops).some((stopId) => wanted.has(stopId))
    );
  });
  const reads = await Promise.allSettled(
    routes.map(async (route) => {
      let fetchedAt = Number.NaN;
      const text = String(
        await readVendorDocument(options, `${feed.url}/routes/${route.slug}.json`, {
          interval: feed.pollIntervalSeconds ?? 30,
          text: true,
          // Asked for JSON, the redirect below would answer with the other route's document.
          headers: { Accept: "*/*" },
          observeResponse: (response) => {
            fetchedAt = Date.parse(response.headers.get("Date") ?? "");
          },
        }),
      );
      // A route that is not running redirects to another route's page.
      if (text.trimStart().startsWith("<")) return { arrivals: [], vehicles: [], partial: false };
      const now = (options.now ?? Date.now)();
      return decodeBusWhereRoute(
        route,
        JSON.parse(text),
        now,
        Number.isFinite(fetchedAt) ? fetchedAt : now,
      );
    }),
  );
  const usable = reads.flatMap((read) => (read.status === "fulfilled" ? [read.value] : []));
  const failed = reads.find((read) => read.status === "rejected");
  if (failed && !usable.length) throw failed.reason;
  return {
    arrivals: options.vehiclesOnly
      ? []
      : usable
          .flatMap((read) => read.arrivals)
          .filter((arrival) => {
            const wanted = options.stopIdsByRoute?.get(arrival.routeId!) ?? options.stopIds;
            return !wanted?.size || wanted.has(arrival.stopId);
          }),
    // Two variants of a route report the same bus.
    vehicles: [
      ...new Map(
        usable.flatMap((read) => read.vehicles).map((vehicle) => [vehicle.vehicleId, vehicle]),
      ).values(),
    ],
    partial: !!failed || usable.some((read) => read.partial),
  };
}

export function createBusWhereRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => ({
          agencyId: options.agencyId,
          updatedAt: (options.now ?? Date.now)(),
          ...(await fetchBusWhere(options.feed, { ...options, ...filter })),
        }),
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "BusWhere realtime unavailable",
            cause,
          }),
      }),
  };
}
