import type { RouteNameSource } from "../routeNames";
import type { SchematicStationIndexEntry } from "~/agencies/types";
import type { RealtimeSource } from "~/domain/surface/realtimeSource";
import type { StationsSource } from "~/domain/surface/stationsSource";
import {
  createNetworkTrainsRealtimeSource,
  createNetworkTrainsStationsSource,
  type NetworkTrainDocuments,
  type NetworkTrainProtocol,
} from "../networkTrains";
import { decodeStationTimetablesDocument } from "./stationTimetablesDecoder";
import {
  boardTemplate,
  boardWindowUrl,
  TIMETABLE_BOARDS,
  type StationTimetablesFeed,
} from "./stationTimetablesProtocol";

interface SourceOptions {
  readonly agencyId: string;
  readonly feed: StationTimetablesFeed;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}

const HOUR_MS = 3_600_000;

const protocol = (feed: StationTimetablesFeed): NetworkTrainProtocol => ({
  wireFormat: "json",
  isPublicDocument: true,
  // Whole-hour windows keep consecutive refreshes asking for the same boards.
  requestUrl: (url, now) => {
    const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
    return boardWindowUrl(
      url,
      hour - feed.lookbackHours * HOUR_MS,
      hour + (feed.lookaheadHours + 1) * HOUR_MS,
    );
  },
  decode: (bytes, now) => decodeStationTimetablesDocument(bytes, feed, now),
  label: (arrival) => `${arrival.routeId} → ${arrival.headsign}`,
});

/**
 * A stop's own departures board lists every ride boarding there, so a stop read is complete.
 * A route read polls the few stations its rides all pass, including rides that end there.
 */
const boardDocuments = (feed: StationTimetablesFeed): NetworkTrainDocuments => {
  const departures = (stop: string) => boardTemplate(feed.url, stop, "departures");
  return {
    forStation: (station) => station.platformIds.map(departures),
    forFilter: (filter) => {
      if (!filter?.vehiclesOnly) return [...(filter?.stopIds ?? [])].map(departures);
      return [...(filter.routeIds ?? [])].flatMap((routeId) => {
        const stations = feed.routeStations[routeId];
        return stations
          ? stations.flatMap((station) =>
              TIMETABLE_BOARDS.map((board) => boardTemplate(feed.url, station, board)),
            )
          : [...(filter.stopIdsByRoute?.get(routeId) ?? [])].map(departures);
      });
    },
  };
};

export function createStationTimetablesRealtimeSource(options: SourceOptions): RealtimeSource {
  return createNetworkTrainsRealtimeSource({
    ...options,
    protocol: protocol(options.feed),
    documents: boardDocuments(options.feed),
  });
}

export function createStationTimetablesStationsSource(
  options: SourceOptions &
    RouteNameSource & {
      readonly stations: readonly SchematicStationIndexEntry[];
    },
): StationsSource {
  return createNetworkTrainsStationsSource({
    ...options,
    protocol: protocol(options.feed),
    documents: boardDocuments(options.feed),
  });
}
