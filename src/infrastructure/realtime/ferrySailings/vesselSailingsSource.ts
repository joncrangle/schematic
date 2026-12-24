import * as Effect from "effect/Effect";
import type { SchematicStationIndexEntry } from "~/agencies/types";
import { RealtimeError, type RealtimeSource } from "~/domain/surface/realtimeSource";
import { StationsError, type StationsSource } from "~/domain/surface/stationsSource";
import type {
  NearbyStationArrival,
  NearbyStationArrivalGroup,
  SailingState,
} from "~/domain/surface/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { calculateWalkingMinutes } from "~/domain/proximity";
import { TransportFailure } from "../fetchDecodedFeeds";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import {
  decodeCancellations,
  decodeTimetable,
  decodeVessels,
  resolveSailings,
  SERVICE_DAY_START_HOUR,
  vesselPositions,
  type FerryVesselSailingsFeed,
  type ResolvedSailing,
  type Vessel,
} from "./vesselSailingsDecoder";

interface SourceOptions extends VendorOptions {
  readonly agencyId: string;
  readonly feed: FerryVesselSailingsFeed;
}
type FerryRoute = FerryVesselSailingsFeed["routes"][number];

const HOUR = 60 * 60_000;
/** The publisher rebuilds its timetable and adjustments every five minutes. */
const TIMETABLE_INTERVAL_SECONDS = 300;
/** How far ahead a board looks, so the last boat's riders see the first one of the next day. */
const LOOKAHEAD_MS = 6 * HOUR;
const TIMES_PER_ROW = 3;

interface Remembered {
  readonly value: unknown;
  readonly at: number;
}
const lastGood = new Map<string, Remembered>();
const MAX_REMEMBERED = 64;

interface DocumentRead<T> {
  readonly value: T;
  readonly stale: boolean;
}

/** Reads one document, falling back to its last good copy for as long as that can still be true. */
async function readDocument<T>(
  options: SourceOptions,
  path: string,
  intervalSeconds: number,
  keepMs: number,
  decode: (body: unknown) => T,
): Promise<DocumentRead<T>> {
  const now = (options.now ?? Date.now)();
  const key = JSON.stringify([options.agencyId, path]);
  try {
    const value = decode(
      await readVendorDocument(options, options.feed.url.replace("{document}", path), {
        auth: options.feed.auth,
        interval: intervalSeconds,
      }),
    );
    lastGood.delete(key);
    lastGood.set(key, { value, at: now });
    if (lastGood.size > MAX_REMEMBERED) lastGood.delete(lastGood.keys().next().value!);
    return { value, stale: false };
  } catch (cause) {
    const previous = lastGood.get(key);
    if (previous && now - previous.at <= keepMs) return { value: previous.value as T, stale: true };
    const status = cause instanceof TransportFailure ? cause.status : undefined;
    // The access code is in the request URL, so the original error never leaves here.
    throw new Error(`Ferry document ${path} failed${status ? ` with HTTP ${status}` : ""}`);
  }
}

const readVessels = (options: SourceOptions) =>
  readDocument(
    options,
    "vessels/rest/vessellocations",
    options.feed.pollIntervalSeconds ?? 30,
    10 * 60_000,
    decodeVessels,
  );

function serviceDate(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(epoch - SERVICE_DAY_START_HOUR * HOUR);
}

interface RouteBoard {
  readonly sailings: readonly ResolvedSailing[];
  readonly stale: boolean;
}

async function readRoute(
  options: SourceOptions,
  route: FerryRoute,
  vessels: readonly Vessel[],
  now: number,
): Promise<RouteBoard> {
  const { timeZone } = options.feed;
  const dates = [
    ...new Set([serviceDate(now, timeZone), serviceDate(now + LOOKAHEAD_MS, timeZone)]),
  ];
  const [adjustments, ...timetables] = await Promise.allSettled([
    readDocument(
      options,
      `schedule/rest/timeadjbyroute/${route.id}`,
      TIMETABLE_INTERVAL_SECONDS,
      24 * HOUR,
      (body) => dates.flatMap((date) => decodeCancellations(body, date, timeZone, route.terminals)),
    ),
    ...dates.map((date) =>
      readDocument(
        options,
        `schedule/rest/schedule/${date}/${route.id}`,
        TIMETABLE_INTERVAL_SECONDS,
        24 * HOUR,
        decodeTimetable,
      ),
    ),
  ]);
  const read = timetables.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (read.length === 0) throw (timetables[0] as PromiseRejectedResult).reason;
  return {
    sailings: resolveSailings(
      read.flatMap(({ value }) => value),
      adjustments.status === "fulfilled" ? adjustments.value.value : [],
      vessels,
      now,
    ),
    // Without its adjustments a timetable drops cancelled sailings unannounced.
    stale:
      read.length < timetables.length ||
      read.some(({ stale }) => stale) ||
      adjustments.status === "rejected" ||
      adjustments.value.stale,
  };
}

export function createVesselSailingsRealtimeSource(options: SourceOptions): RealtimeSource {
  const now = options.now ?? Date.now;
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const { value, stale } = await readVessels(options);
          return {
            agencyId: options.agencyId,
            updatedAt: now(),
            ...(stale ? { partial: true } : {}),
            vehicles: vesselPositions(value, options.feed, now()).filter(
              ({ routeId }) => !routeId || !filter?.routeIds?.size || filter.routeIds.has(routeId),
            ),
            // Station cards list sailings, because only they can say one is late or cancelled.
            arrivals: [],
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Ferry positions unavailable",
            cause,
          }),
      }),
  };
}

/** Plain-English status for readers that don't know `sailing`, such as an open older page. */
const FALLBACK_STATUS: Record<SailingState, string> = {
  "at-dock": "Still at the dock",
  "boat-late": "Late",
  "boat-away": "Not left yet",
  unconfirmed: "No live word",
  cancelled: "Cancelled",
};

export function createVesselSailingsStationsSource(
  options: SourceOptions & {
    readonly stations: readonly SchematicStationIndexEntry[];
    readonly routeLineMap?: Readonly<Record<string, string>>;
  },
): StationsSource {
  const { feed } = options;
  const now = options.now ?? Date.now;
  const lineOf = (routeId: string) => options.routeLineMap?.[routeId] ?? routeId;

  /** One row per destination for timetabled sailings, and one more for each that isn't routine. */
  const rowsOf = (
    route: FerryRoute,
    sailings: readonly ResolvedSailing[],
  ): {
    readonly first: number;
    readonly routeId?: string;
    readonly row: NearbyStationArrivalGroup;
  }[] => {
    const groups = new Map<string, ResolvedSailing[]>();
    for (const sailing of sailings) {
      const { from, to, state, time } = sailing;
      const single = state === undefined || state === "cancelled" ? undefined : time;
      const key = JSON.stringify([from, to, state, single]);
      groups.set(key, [...(groups.get(key) ?? []), sailing]);
    }
    return [...groups.values()].map((group) => {
      const { from, to, state, notBefore, time } = group[0]!;
      const leg = to ? feed.legs[`${from}>${to}`] : undefined;
      // An unlisted pair still sails, so it borrows a leg from its own route for its line.
      const known =
        leg ?? route.terminals.flatMap((other) => feed.legs[`${from}>${other}`] ?? [])[0];
      const destination = (to && feed.terminalNames[to]) ?? route.name;
      const times = group.map((sailing) => sailing.time);
      const shown = state === "cancelled" ? [] : times.slice(0, TIMES_PER_ROW);
      return {
        first: time,
        routeId: leg?.routeId,
        row: {
          directionId: leg?.directionId ?? 0,
          label: `→ ${destination}${state ? ` · ${FALLBACK_STATUS[state]}` : ""}`,
          ...(known ? { lineId: lineOf(known.routeId) } : {}),
          times: notBefore === undefined ? shown : [notBefore],
          ...(notBefore === undefined && shown.length > 0 ? { timetabledTimes: shown } : {}),
          ...(state
            ? { sailing: { state, destination: `→ ${destination}`, scheduledTimes: times } }
            : {}),
        },
      };
    });
  };

  const cards = (stations: readonly SchematicStationIndexEntry[], lat?: number, lon?: number) =>
    Effect.tryPromise({
      try: async (): Promise<readonly NearbyStationArrival[]> => {
        if (stations.length === 0) return [];
        const at = now();
        const terminalsOf = (station: SchematicStationIndexEntry) =>
          Object.keys(feed.terminals).filter((terminal) =>
            station.platformIds.includes(feed.terminals[terminal]!),
          );
        const wanted = new Set(stations.flatMap(terminalsOf));
        const routes = feed.routes.filter(({ terminals }) =>
          terminals.some((terminal) => wanted.has(terminal)),
        );
        // Without the fleet the timetable still stands, as a stale card with nothing confirmed.
        const fleet = await readVessels(options).catch(() => ({ value: [], stale: true }));
        const boards = await Promise.allSettled(
          routes.map((route) => readRoute(options, route, fleet.value, at)),
        );
        const failed = boards.filter((board) => board.status === "rejected");
        if (failed.length > 0 && failed.length === boards.length) throw failed[0]!.reason;
        return stations
          .map((station): NearbyStationArrival => {
            const terminals = terminalsOf(station);
            const own = routes.flatMap((route, index) =>
              route.terminals.some((terminal) => terminals.includes(terminal))
                ? [{ route, board: boards[index]! }]
                : [],
            );
            const rows = own
              .flatMap(({ route, board }) =>
                board.status === "fulfilled"
                  ? rowsOf(
                      route,
                      board.value.sailings.filter(({ from }) => terminals.includes(from)),
                    )
                  : [],
              )
              .sort((a, b) => a.first - b.first);
            const tracked = station.lines
              .map((line) => rows.find(({ row, routeId }) => routeId && row.lineId === line))
              .find((row) => row !== undefined);
            const stationLegs = Object.entries(feed.legs).filter(([key]) =>
              terminals.includes(key.split(">")[0]!),
            );
            const distanceMeters =
              lat === undefined || lon === undefined
                ? 0
                : calculateHaversineMeters(lat, lon, station.lat, station.lon);
            return {
              id: station.schematicId ?? station.id,
              stationName: station.name,
              lineIds: station.lines,
              // A drawn line's ID is no route, so a card with no sailings names one of its own.
              trackingRouteId:
                tracked?.routeId ??
                stationLegs.find(([, leg]) => lineOf(leg.routeId) === station.lines[0])?.[1]
                  .routeId,
              agencyId: options.agencyId,
              routeType: "ferry",
              lat: station.lat,
              lon: station.lon,
              distanceMeters,
              walkingMinutes: calculateWalkingMinutes(distanceMeters),
              arrivals: rows.map(({ row }) => row),
              arrivalsStale:
                fleet.stale ||
                own.some(({ board }) => board.status === "rejected" || board.value.stale)
                  ? true
                  : undefined,
            };
          })
          .sort((a, b) => a.distanceMeters - b.distanceMeters);
      },
      catch: (cause) =>
        new StationsError({
          agencyId: options.agencyId,
          message: "Ferry sailings unavailable",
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
