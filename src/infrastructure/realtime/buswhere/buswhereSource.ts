import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { ScheduledCall, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { withTimetableStandIns } from "../timetableStandIns";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "buswhere" }>;
type Route = Feed["routes"][number];
type Arrival = ArrivalPrediction & { stopId: string };
type Vehicle = LiveVehiclePosition & { routeId: string };
type Options = VendorOptions & { readonly getScheduledStopTimes?: ScheduledStopLookup };

/** A bus reports about every few seconds while it is in service. */
const MAX_FIX_AGE_MS = 3 * 60_000;
/** A bus that far from a stop it is said to reach that soon shows the times are old. */
const REACH_M = 250;
const REACH_M_PER_SECOND = 20;
/** Past this, a time is too rough to list as live. */
const LIVE_WITHIN_MS = 10 * 60_000;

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

/** Seconds to the stop. A bus standing at it is still to leave. */
const secondsTo = (stated: number | string | null) => (stated === "arrived" ? 0 : stated);

/**
 * Whether the document's soonest time fits where a bus reporting now is. BusWhere states no time of
 * calculation and can repeat old times while its buses move on.
 */
function fitsABus(
  route: Route,
  stopEta: Readonly<Record<string, number | string | null>>,
  buses: readonly Vehicle[],
) {
  let soonest: { seconds: number; stop: Route["stops"][string] } | undefined;
  for (const [id, stated] of Object.entries(stopEta)) {
    // A word such as "arrived" is no estimate, so it isn't judged.
    const seconds = stated;
    const stop = route.stops[id];
    if (stop && typeof seconds === "number" && seconds >= 0)
      if (!soonest || seconds < soonest.seconds) soonest = { seconds, stop };
  }
  if (!soonest) return false;
  const { seconds, stop } = soonest;
  return buses.some(
    (bus) =>
      calculateHaversineMeters(bus.latitude, bus.longitude, stop.lat, stop.lon) <=
      REACH_M + REACH_M_PER_SECOND * seconds,
  );
}

/**
 * Reads one route's answer. A route with several buses lists each one's time at a stop; otherwise
 * the single time stands. A time is live only where the soonest one stated for its bus, or for the
 * route where no bus is named, fits where that bus reports, and only up to ten minutes out.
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
  const trusted = fitsABus(route, document.stop_eta ?? {}, vehicles);
  const only = own.size === 1 ? [...own][0] : undefined;
  // A document can list buses working other routes, each frozen at times of its own.
  const eachBus = new Map<number, Record<string, number | string | null>>();
  if (perDevice && !Array.isArray(perDevice))
    for (const [id, entries] of Object.entries(
      perDevice as Exclude<typeof perDevice, readonly unknown[]>,
    ))
      for (const { eta, device_id } of entries)
        if (own.has(device_id)) eachBus.set(device_id, { ...eachBus.get(device_id), [id]: eta });
  const trustedBuses = new Set(
    [...eachBus]
      .filter(([bus, etas]) =>
        fitsABus(
          route,
          etas,
          vehicles.filter((vehicle) => vehicle.vehicleId === String(bus)),
        ),
      )
      .map(([bus]) => bus),
  );
  const stated = Object.keys(document.stop_eta ?? {});
  // With no stop mapped, the operator has changed the route since the map was made.
  let partial = stated.length > 0 && !stated.some((id) => route.stops[id]);
  const arrivals = Object.entries(document.stop_eta ?? {}).flatMap(([id, soonest]): Arrival[] => {
    const stopId = route.stops[id]?.stopId;
    // A map leaves out stops the timetable has no stop for.
    if (!stopId) return [];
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
      const eta = secondsTo(stated);
      if (typeof eta === "string" && eta !== "departed") partial = true;
      if (typeof eta !== "number" || eta < 0) return [];
      const predictedTime = fetchedAt + eta * 1000;
      const bus = key || only;
      return [
        {
          tripId: `buswhere:${route.slug}:${id}:${key}`,
          routeId: route.routeId,
          stopId,
          directionId: 0,
          directionAuthoritative: false,
          directionInferred: true,
          stopSequence: 0,
          predictedTime,
          delaySeconds: 0,
          scheduleRelationship: "SCHEDULED",
          isRealtime:
            (key ? trustedBuses.has(key) : trusted) && predictedTime - now <= LIVE_WITHIN_MS,
          ...(bus ? { vehicleId: String(bus) } : {}),
        },
      ];
    });
  });
  return { arrivals, vehicles, partial };
}

export async function fetchBusWhere(
  feed: Feed,
  options: Options & RealtimeFetchOptions,
): Promise<{ arrivals: Arrival[]; vehicles: Vehicle[]; partial: boolean }> {
  const routes = feed.routes.filter((route) => {
    if (options.routeIds?.size && !options.routeIds.has(route.routeId)) return false;
    const wanted = options.stopIdsByRoute?.get(route.routeId) ?? options.stopIds;
    return (
      options.vehiclesOnly ||
      !wanted?.size ||
      Object.values(route.stops).some(({ stopId }) => wanted.has(stopId))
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
  const listed = options.vehiclesOnly
    ? { arrivals: [], partial: false }
    : await listedDepartures(
        options,
        usable
          .flatMap((read) => read.arrivals)
          .filter((arrival) => {
            const wanted = options.stopIdsByRoute?.get(arrival.routeId!) ?? options.stopIds;
            return !wanted?.size || wanted.has(arrival.stopId);
          }),
      );
  return {
    arrivals: listed.arrivals,
    // Two variants of a route report the same bus.
    vehicles: [
      ...new Map(
        usable.flatMap((read) => read.vehicles).map((vehicle) => [vehicle.vehicleId, vehicle]),
      ).values(),
    ],
    partial: !!failed || listed.partial || usable.some((read) => read.partial),
  };
}

/** Lists the timetable's times in place of estimates that aren't live. */
async function listedDepartures(options: Options, arrivals: readonly Arrival[]) {
  const shared = new Set(arrivals.map((row) => row.tripId)).size < arrivals.length;
  if (!shared && arrivals.every((row) => row.isRealtime))
    return { arrivals: [...arrivals], partial: false };
  const lookup = options.getScheduledStopTimes?.callsAt;
  let partial = lookup === undefined;
  const calls = lookup
    ? await Effect.runPromise(
        lookup(
          [...new Set(arrivals.map((row) => row.routeId!))],
          new Set(arrivals.map((row) => row.stopId)),
        ),
      ).catch(() => {
        partial = true;
        return [] as readonly ScheduledCall[];
      })
    : [];
  const own = oneRouteEach(arrivals, calls);
  return {
    // With no calls, each bus keeps its own estimate, dashed.
    arrivals: withTimetableStandIns(
      own.filter((row) => row.isRealtime),
      own.filter((row) => !row.isRealtime),
      calls,
      (options.now ?? Date.now)(),
    ) as Arrival[],
    partial,
  };
}

/**
 * One document can serve two static routes that share stops, so its time is read under both. Keeps
 * it on the route whose call there is nearest.
 */
function oneRouteEach(arrivals: readonly Arrival[], calls: readonly ScheduledCall[]) {
  const gap = (row: Arrival) =>
    Math.min(
      ...calls
        .filter((call) => call.routeId === row.routeId && call.stopId === row.stopId)
        .map((call) => Math.abs(call.time - row.predictedTime)),
    );
  const best = new Map<string, Arrival>();
  for (const row of arrivals) {
    const key = JSON.stringify([row.tripId, row.stopId]);
    const held = best.get(key);
    if (!held || gap(row) < gap(held)) best.set(key, row);
  }
  return [...best.values()];
}

export function createBusWhereRealtimeSource(
  options: Options & { readonly agencyId: string; readonly feed: Feed },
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
