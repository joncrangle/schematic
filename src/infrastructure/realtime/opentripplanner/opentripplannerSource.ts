import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { RealtimeError, type RealtimeSource } from "~/domain/surface/realtimeSource";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";

type Feed = Extract<RealtimeFeedConfig, { kind: "opentripplanner" }>;

// Terminating calls are omitted, so a station's card never offers a train nobody can board.
const QUERY = `query StopDepartures($ids: [String], $count: Int, $range: Int) {
  stops(ids: $ids) {
    gtfsId
    stoptimesWithoutPatterns(numberOfDepartures: $count, timeRange: $range, omitCanceled: true, omitNonPickups: true) {
      serviceDay headsign realtime scheduledDeparture realtimeDeparture realtimeState
      trip { gtfsId directionId tripHeadsign route { gtfsId shortName } }
    }
  }
}`;

const Seconds = Schema.Int;
const Response = Schema.Struct({
  errors: Schema.optional(Schema.Array(Schema.Unknown)),
  data: Schema.Struct({
    stops: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          gtfsId: Schema.String,
          stoptimesWithoutPatterns: Schema.Array(
            Schema.Struct({
              serviceDay: Seconds,
              headsign: Schema.NullOr(Schema.String),
              realtime: Schema.Boolean,
              scheduledDeparture: Seconds,
              realtimeDeparture: Seconds,
              realtimeState: Schema.String,
              trip: Schema.Struct({
                gtfsId: Schema.String,
                directionId: Schema.NullOr(Schema.String),
                tripHeadsign: Schema.NullOr(Schema.String),
                route: Schema.Struct({
                  gtfsId: Schema.String,
                  shortName: Schema.NullOr(Schema.String),
                }),
              }),
            }),
          ),
        }),
      ),
    ),
  }),
});
const decode = Schema.decodeUnknownSync(Response);

export async function fetchOpenTripPlannerArrivals(
  feed: Feed,
  options: VendorOptions & {
    readonly stopIds?: ReadonlySet<string>;
    readonly routeIds?: ReadonlySet<string>;
  },
): Promise<{ arrivals: ArrivalPrediction[]; partial: boolean }> {
  if (!options.stopIds?.size) return { arrivals: [], partial: false };
  const prefix = `${feed.feedId}:`;
  const bare = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  const response = decode(
    await readVendorDocument(options, feed.url, {
      interval: feed.pollIntervalSeconds ?? 30,
      headers: { Accept: "application/json" },
      body: {
        query: QUERY,
        variables: {
          ids: [...options.stopIds].sort().map((id) => `${prefix}${id}`),
          count: 12,
          range: 7200,
        },
      },
    }),
  );
  // GraphQL answers 200 for a failed resolver, with rows missing rather than marked.
  if (response.errors?.length) throw new Error("OpenTripPlanner returned errors");
  const stops = response.data.stops.filter((stop) => stop !== null);
  // Unknown ids come back null, which would otherwise read as a station with no service.
  if (!stops.length) throw new Error("OpenTripPlanner knows none of the requested stops");
  const now = (options.now ?? Date.now)();
  // Planners recase short names ("Gold" for a static "GOLD"), so names match without case.
  const routes = new Map(feed.routeIds.map((id) => [id.toLowerCase(), id]));
  const arrivals: ArrivalPrediction[] = [];
  for (const stop of stops) {
    for (const row of stop.stoptimesWithoutPatterns) {
      const { gtfsId, shortName } = row.trip.route;
      const published = feed.routeIdField === "short_name" ? shortName?.trim() : bare(gtfsId);
      const routeId = published && routes.get(published.toLowerCase());
      if (!routeId) continue;
      if (options.routeIds?.size && !options.routeIds.has(routeId)) continue;
      if (row.realtimeState === "CANCELED") continue;
      const departure = row.realtime ? row.realtimeDeparture : row.scheduledDeparture;
      const predictedTime = (row.serviceDay + departure) * 1000;
      if (predictedTime < now) continue;
      const headsign = (row.headsign ?? row.trip.tripHeadsign)?.trim();
      const direction = row.trip.directionId;
      arrivals.push({
        tripId: bare(row.trip.gtfsId),
        routeId,
        stopId: bare(stop.gtfsId),
        directionId: direction === "1" ? 1 : 0,
        ...(direction === "0" || direction === "1" ? {} : { directionInferred: true }),
        ...(headsign ? { headsign, headsignPreferred: true } : {}),
        stopSequence: 0,
        predictedTime,
        delaySeconds: row.realtime ? row.realtimeDeparture - row.scheduledDeparture : 0,
        scheduleRelationship: row.realtimeState === "ADDED" ? "ADDED" : "SCHEDULED",
        isRealtime: row.realtime,
      });
    }
  }
  return { arrivals, partial: stops.length < response.data.stops.length };
}

/** Departures only: the planner publishes no vehicle positions. */
export function createOpenTripPlannerRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const predictions = filter?.vehiclesOnly
            ? { arrivals: [], partial: false }
            : await fetchOpenTripPlannerArrivals(options.feed, { ...options, ...filter });
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: [],
            ...predictions,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "OpenTripPlanner realtime unavailable",
            cause,
          }),
      }),
  };
}
