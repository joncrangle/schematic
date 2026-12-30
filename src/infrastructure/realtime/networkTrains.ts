import * as Effect from "effect/Effect";
import type { FeedAuth, SchematicStationIndexEntry } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeFetchOptions,
  type RealtimeSource,
} from "~/domain/surface/realtimeSource";
import { StationsError, type StationsSource } from "~/domain/surface/stationsSource";
import type {
  ArrivalPrediction,
  LiveVehiclePosition,
  NearbyStationArrival,
} from "~/domain/surface/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { calculateWalkingMinutes } from "~/domain/proximity";
import { TIMETABLE_HORIZON_MS } from "~/domain/surface/timetabledTimes";
import { fetchDecodedFeeds, TransportFailure } from "./fetchDecodedFeeds";
import { createSwrFeedCache } from "./swrFeedCache";
import { LATE_MS } from "./untrackedTrips";
import { readSharedLineNumbers, type RouteNameSource } from "./routeNames";

/** Every train in one network-wide document, already joined to GTFS identities. */
export interface NetworkTrainSnapshot {
  readonly vehicles: readonly LiveVehiclePosition[];
  readonly arrivals: readonly ArrivalPrediction[];
  /** Some rows could not be read; the rest are good. */
  readonly partial?: boolean;
}

export interface NetworkTrainFeed {
  readonly url: string;
  readonly auth?: FeedAuth;
  readonly devProxyPrefix?: string;
  readonly pollIntervalSeconds?: number;
}

export interface NetworkTrainProtocol {
  /** Omitted for a non-JSON wire body, because some servers refuse an `Accept` they cannot meet. */
  readonly wireFormat?: "json";
  /** Turns the wire body into the stored document, such as decrypting it. */
  readonly prepare?: (bytes: Uint8Array) => Promise<Uint8Array>;
  /** Fills the time-dependent parts of a document's URL. */
  readonly requestUrl?: (url: string, now: number) => string;
  /**
   * The feed's credential names the app, not a rider, so every caller gets the same
   * document and isolates can share it at the edge. The credential is never part of it.
   */
  readonly isPublicDocument?: true;
  /** Station card row label; trains default to their number. */
  readonly routeType?: "rail" | "bus";
  readonly label?: (arrival: ArrivalPrediction) => string;
  /** The document names a waiting train only shortly before it leaves. */
  readonly omitsLaterTrains?: true;
  /** Decodes a stored document; throws when it cannot establish live predictions. */
  readonly decode: (bytes: Uint8Array, now: number) => NetworkTrainSnapshot;
}

/** URLs of the documents one read needs, for a network published as many small documents. */
export interface NetworkTrainDocuments {
  readonly forStation: (station: SchematicStationIndexEntry) => readonly string[];
  readonly forFilter: (filter: RealtimeFetchOptions | undefined) => readonly string[];
}

/**
 * How a board lists a train that hasn't left. Its time is dashed, because an operator repeats the
 * timetable until it tracks the train, unless it already states another time.
 */
export function waitingTrainCall(scheduled: number, estimated: number | undefined, now: number) {
  const predictedTime = estimated ?? scheduled;
  const isEstimate = Math.abs(predictedTime - scheduled) > 60_000;
  if (predictedTime <= (isEstimate ? now : now - LATE_MS)) return undefined;
  if (!isEstimate && predictedTime > now + TIMETABLE_HORIZON_MS) return undefined;
  return {
    predictedTime,
    delaySeconds: (predictedTime - scheduled) / 1000,
    isRealtime: isEstimate,
    ...(isEstimate ? {} : { isTimetabled: true as const, departureHold: { graceMs: LATE_MS } }),
  };
}

interface SourceOptions {
  /** Omitted when the feed URL is the whole network's one document. */
  readonly documents?: NetworkTrainDocuments;
  readonly agencyId: string;
  readonly feed: NetworkTrainFeed;
  readonly protocol: NetworkTrainProtocol;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}
interface DocumentState {
  readonly generatedAt: number;
  readonly bytes: Uint8Array;
}
const documents = new Map<string, ReturnType<typeof createSwrFeedCache<DocumentState>>>();
/** Bounds the isolate's memory when a network has a document per station. */
const MAX_DOCUMENTS = 64;
/** Workers open six connections at once; more would spend their timeout queueing. */
const DOCUMENT_CONCURRENCY = 6;
/** Keeps one read, with its edge cache lookups, inside the Workers subrequest budget. */
const MAX_DOCUMENTS_PER_READ = 12;

const decodedDocuments = new WeakMap<Uint8Array, { at: number; value: NetworkTrainSnapshot }>();

/** One poll asks for a network's stations and its vehicles at once, so both read one decoding. */
function decodeOnce(
  protocol: NetworkTrainProtocol,
  bytes: Uint8Array,
  now: number,
): NetworkTrainSnapshot {
  const last = decodedDocuments.get(bytes);
  if (last && now >= last.at && now - last.at < 1_000) return last.value;
  const value = protocol.decode(bytes, now);
  decodedDocuments.set(bytes, { at: now, value });
  return value;
}

/** Shared by station and vehicle consumers; filters never become upstream requests. */
function documentSource(options: SourceOptions) {
  const { agencyId, feed, protocol } = options;
  const now = options.now ?? Date.now;
  const key = JSON.stringify([
    agencyId,
    feed.url,
    feed.auth,
    feed.devProxyPrefix,
    options.devProxyOrigin,
    feed.pollIntervalSeconds,
  ]);
  let cache = documents.get(key);
  if (!cache) {
    const ttlMs = (feed.pollIntervalSeconds ?? 300) * 1000;
    // Public documents can be shared across isolates at a Cloudflare edge.
    // Authenticated feeds stay private to this process unless their document is public.
    const edge =
      feed.auth && !protocol.isPublicDocument
        ? undefined
        : (
            globalThis as typeof globalThis & {
              caches?: CacheStorage & { default?: Pick<Cache, "match" | "put"> };
            }
          ).caches?.default;
    const edgeUrl = new URL("https://schematic-edge-cache.invalid/network-trains");
    edgeUrl.searchParams.set("agency", agencyId);
    edgeUrl.searchParams.set("url", feed.url);
    const edgeKey = new Request(edgeUrl);
    cache = createSwrFeedCache<DocumentState>({
      label: `${agencyId} network trains`,
      ttlMs,
      initialState: { generatedAt: 0, bytes: new Uint8Array() },
      expiryPolicy: "join-refresh",
      onRefreshFailure: "throw",
      failureTtlMs: ttlMs,
      refresh: async () => {
        const cached = await edge?.match(edgeKey).catch(() => undefined);
        if (cached) {
          const generatedAt = Number(cached.headers.get("X-Schematic-Observed-At"));
          if (generatedAt > 0 && Date.now() - generatedAt < ttlMs && generatedAt <= Date.now()) {
            try {
              const bytes = new Uint8Array(await cached.arrayBuffer());
              protocol.decode(bytes, now());
              return { bytes, generatedAt };
            } catch {
              // An unusable edge entry is a cache miss; refetch and validate upstream.
            }
          }
        }
        const url = protocol.requestUrl?.(feed.url, now()) ?? feed.url;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const result = await Effect.runPromise(
            fetchDecodedFeeds(
              [
                {
                  url,
                  auth: feed.auth,
                  devProxyPrefix: feed.devProxyPrefix,
                  format: protocol.wireFormat,
                  decode: (wire: Uint8Array) =>
                    Effect.tryPromise(async () => {
                      const bytes = protocol.prepare ? await protocol.prepare(wire) : wire;
                      protocol.decode(bytes, now());
                      return bytes;
                    }),
                  mapError: (cause: unknown) => cause,
                },
              ],
              {
                fetch: options.fetch,
                getSecret: options.getSecret,
                devProxyOrigin: options.devProxyOrigin,
                attempts: 3,
                timeoutMs: 8_000,
              },
            ),
          );
          const bytes = result.usable[0];
          if (bytes) {
            const state = { bytes, generatedAt: Date.now() };
            await edge
              ?.put(
                edgeKey,
                new Response(state.bytes.slice().buffer, {
                  headers: {
                    "Content-Type": "application/octet-stream",
                    "Cache-Control": `public, max-age=${ttlMs / 1000}`,
                    "X-Schematic-Observed-At": String(state.generatedAt),
                  },
                }),
              )
              .catch(() => undefined);
            return state;
          }
          // A torn document is a transient decode failure. Transport already
          // owns its retry policy, including never retrying rate limits.
          if (result.firstError instanceof TransportFailure || attempt === 2)
            throw result.firstError;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("No usable network document");
      },
    });
  }
  // Map insertion order is the recency order.
  documents.delete(key);
  documents.set(key, cache);
  if (documents.size > MAX_DOCUMENTS) documents.delete(documents.keys().next().value!);
  return {
    get: () => cache.get().then(({ bytes }) => decodeOnce(protocol, bytes, now())),
    peek: (): NetworkTrainSnapshot => {
      const bytes = cache.peek().bytes;
      return bytes.length > 0 ? protocol.decode(bytes, now()) : { vehicles: [], arrivals: [] };
    },
  };
}

interface DocumentRead {
  readonly snapshot: NetworkTrainSnapshot;
  /** Set when the document could not be refreshed and `snapshot` is the last good one. */
  readonly failure?: { readonly cause: unknown };
}

/** Reads each document on its own, so one failed board never hides the others. */
async function readDocuments(
  options: SourceOptions,
  requested: readonly string[],
  limit = MAX_DOCUMENTS_PER_READ,
): Promise<ReadonlyMap<string, DocumentRead>> {
  const urls = [...new Set(requested)];
  const reads = await Effect.runPromise(
    Effect.forEach(
      urls,
      (url, index) =>
        Effect.promise(async (): Promise<DocumentRead> => {
          const source = documentSource({ ...options, feed: { ...options.feed, url } });
          if (index >= Math.min(limit, MAX_DOCUMENTS_PER_READ))
            return {
              snapshot: source.peek(),
              failure: { cause: new Error("Too many documents for one read") },
            };
          try {
            return { snapshot: await source.get() };
          } catch (cause) {
            return { snapshot: source.peek(), failure: { cause } };
          }
        }),
      { concurrency: DOCUMENT_CONCURRENCY },
    ),
  );
  return new Map(urls.map((url, index) => [url, reads[index]!]));
}

/** Joins documents that list the same trip, keeping the freshly read copy. */
function mergeReads(reads: readonly DocumentRead[]): NetworkTrainSnapshot {
  if (reads.length === 1) return reads[0]!.snapshot;
  const vehicles = new Map<string, LiveVehiclePosition>();
  const arrivals = new Map<string, ArrivalPrediction>();
  for (const { snapshot } of [...reads].sort((a, b) => Number(!!a.failure) - Number(!!b.failure))) {
    for (const vehicle of snapshot.vehicles) {
      const key = JSON.stringify([vehicle.vehicleId, vehicle.tripId]);
      if (!vehicles.has(key)) vehicles.set(key, vehicle);
    }
    for (const arrival of snapshot.arrivals) {
      const key = JSON.stringify([arrival.tripId, arrival.stopId, arrival.stopSequence]);
      if (!arrivals.has(key)) arrivals.set(key, arrival);
    }
  }
  return {
    vehicles: [...vehicles.values()],
    arrivals: [...arrivals.values()],
    partial: reads.some(({ snapshot }) => snapshot.partial),
  };
}

export function createNetworkTrainsRealtimeSource(options: SourceOptions): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const urls = options.documents?.forFilter(filter) ?? [options.feed.url];
          if (urls.length === 0) throw new Error("The read names no stop or route to poll");
          const reads = [...(await readDocuments(options, urls, filter?.maxSubrequests)).values()];
          const failures = reads.flatMap((read) => read.failure ?? []);
          if (failures.length === reads.length) throw failures[0]!.cause;
          const snapshot = mergeReads(reads);
          const matchesRoute = (id: string) => !filter?.routeIds?.size || filter.routeIds.has(id);
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            partial: failures.length > 0 || snapshot.partial ? true : undefined,
            vehicles: snapshot.vehicles.filter(
              (vehicle) => !vehicle.routeId || matchesRoute(vehicle.routeId),
            ),
            arrivals: snapshot.arrivals.filter((arrival) => {
              const stops = filter?.stopIdsByRoute?.get(arrival.routeId) ?? filter?.stopIds;
              return (
                matchesRoute(arrival.routeId) &&
                (!stops?.size || (arrival.stopId !== undefined && stops.has(arrival.stopId)))
              );
            }),
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Network train feed unavailable",
            cause,
          }),
      }),
  };
}

export function createNetworkTrainsStationsSource(
  options: SourceOptions &
    RouteNameSource & { readonly stations: readonly SchematicStationIndexEntry[] },
): StationsSource {
  const documentsOf = (station: SchematicStationIndexEntry) =>
    options.documents?.forStation(station) ?? [options.feed.url];
  const cards = (stations: readonly SchematicStationIndexEntry[], lat?: number, lon?: number) =>
    Effect.tryPromise({
      try: async (): Promise<readonly NearbyStationArrival[]> => {
        if (stations.length === 0) return [];
        const [reads, routeNumber] = await Promise.all([
          readDocuments(options, stations.flatMap(documentsOf)),
          Effect.runPromise(
            readSharedLineNumbers(
              options,
              (routeId) => options.routeLineMap?.[routeId] ?? routeId,
              options.now ?? Date.now,
            ),
          ),
        ]);
        return stations
          .map((station) => {
            const stationReads = documentsOf(station).map((url) => reads.get(url)!);
            const snapshot = mergeReads(stationReads);
            const stale = snapshot.partial || stationReads.some((read) => read.failure);
            const distanceMeters =
              lat === undefined || lon === undefined
                ? 0
                : calculateHaversineMeters(lat, lon, station.lat, station.lon);
            const predictions = snapshot.arrivals
              .filter(
                (arrival) =>
                  arrival.stopId !== undefined && station.platformIds.includes(arrival.stopId),
              )
              .sort((a, b) => a.predictedTime - b.predictedTime);
            return {
              id: station.schematicId ?? station.id,
              stationName: station.name,
              lineIds: station.lines,
              trackingRouteId: predictions.find(
                (arrival) =>
                  station.lines[0] !== undefined &&
                  options.routeLineMap?.[arrival.routeId] === station.lines[0],
              )?.routeId,
              agencyId: options.agencyId,
              routeType: options.protocol.routeType ?? "rail",
              lat: station.lat,
              lon: station.lon,
              distanceMeters,
              walkingMinutes: calculateWalkingMinutes(distanceMeters),
              arrivals: predictions.map((arrival) => {
                const number = routeNumber(arrival.routeId);
                return {
                  directionId: arrival.directionId === 1 ? 1 : 0,
                  label:
                    options.protocol.label?.(arrival) ??
                    `Train ${arrival.tripId.split(":")[0]} → ${arrival.headsign}`,
                  // An undrawn route has no line to badge; its row still names the train.
                  lineId:
                    options.routeLineMap?.[arrival.routeId] ??
                    (station.lines.includes(arrival.routeId) ? arrival.routeId : undefined),
                  ...(number ? { routeNumber: number } : {}),
                  times: [arrival.predictedTime],
                  ...(arrival.isTimetabled
                    ? {
                        timetabledTimes: [arrival.predictedTime],
                        ...(options.protocol.omitsLaterTrains ? { omitsLater: true as const } : {}),
                      }
                    : {}),
                };
              }),
              arrivalsStale:
                stale || predictions.some((prediction) => prediction.freshness === "stale")
                  ? true
                  : undefined,
              livePredictionsOnly: true,
            } satisfies NearbyStationArrival;
          })
          .sort((a, b) => a.distanceMeters - b.distanceMeters);
      },
      catch: (cause) =>
        new StationsError({
          agencyId: options.agencyId,
          message: "Network station departures unavailable",
          cause,
        }),
    });
  return {
    fetchNearby: (query) =>
      cards(
        options.stations.filter(
          (station) =>
            calculateHaversineMeters(query.lat, query.lon, station.lat, station.lon) <=
            query.radiusMeters,
        ),
        query.lat,
        query.lon,
      ),
    fetchSaved: (query) =>
      cards(
        options.stations.filter((station) => query.stationNames.includes(station.name)),
        query.lat,
        query.lon,
      ),
    fetchByIds: (query) =>
      cards(
        options.stations.filter((station) =>
          query.stationIds.includes(station.schematicId ?? station.id),
        ),
        query.lat,
        query.lon,
      ),
  };
}
