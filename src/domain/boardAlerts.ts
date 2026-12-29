import type { AgencyAlert, Schematic, SchematicStationId } from "~/agencies/types";
import type { RouteNaming } from "~/domain/riderNames";
import {
  isRouteWideDisruption,
  readStationCard,
  STATUS_RANK,
  stationRoutes,
  type StationStatusDisplay,
} from "~/domain/stationAlerts";

export interface BoardPlace {
  readonly stationName: string;
  readonly stationIds: readonly string[];
  readonly feedStopIds: readonly string[];
}

export interface BoardEvidence {
  readonly alerts: readonly AgencyAlert[];
  /** Undefined while the board agency's map is loading. */
  readonly schematic: Pick<Schematic, "stations" | "stationIndex"> | undefined;
  readonly naming?: RouteNaming;
  /** Every route at the board's feed stops; undefined while unknown. */
  readonly boardRouteIds: readonly string[] | undefined;
  /** Some of those stops could not be read, so other routes may call there. */
  readonly boardIncomplete?: boolean;
}

export interface BoardCard {
  readonly alerts: readonly AgencyAlert[];
  readonly status: StationStatusDisplay["text"];
  /** False while a map or route list that could add a notice is missing. */
  readonly isComplete: boolean;
}

/** Reads another agency's place at an interchange: its map stations and its other stops. */
export function readBoardCard(
  { stationName, stationIds, feedStopIds }: BoardPlace,
  { alerts, schematic, naming, boardRouteIds, boardIncomplete }: BoardEvidence,
): BoardCard {
  const index = schematic?.stationIndex ?? [];
  const stopEntries = index.filter((entry) =>
    [entry.id, ...entry.platformIds].some((id) => feedStopIds.includes(id)),
  );
  const ids = new Set<string>([
    ...stationIds,
    ...stopEntries.flatMap((entry) => entry.schematicId ?? []),
  ]);
  const cards = (schematic?.stations ?? [])
    .filter((station) => ids.has(station.id))
    .map((station) =>
      readStationCard(alerts, station, station.name, stationRoutes(station, index, naming)),
    );
  if (feedStopIds.length > 0) {
    // Stops off the map have no station ID, so only names and routes can reach them.
    const stop = { id: "" as SchematicStationId, lines: [] };
    const routes = stationRoutes(
      stop,
      [{ schematicId: stop.id, departureRouteIds: boardRouteIds ?? [] }],
      naming,
    );
    // A stop the feed names without a map station keeps its ID as its name.
    const names = new Set([stationName, ...feedStopIds, ...stopEntries.map((entry) => entry.name)]);
    cards.push(...[...names].map((name) => readStationCard(alerts, stop, name, routes)));
  }
  const listed = new Set(cards.flatMap((card) => card.alerts));
  return {
    alerts: alerts.filter((alert) => listed.has(alert)),
    status: cards.reduce<BoardCard["status"]>(
      (worst, card) => worseStatus(worst, card.status.text),
      "Normal Service",
    ),
    // The map also names the board's stops, so even stops off it wait for the map.
    isComplete:
      schematic !== undefined &&
      (feedStopIds.length === 0 ||
        (boardRouteIds !== undefined && !boardIncomplete) ||
        !alerts.some(isRouteWideDisruption)),
  };
}

export function worseStatus(
  first: StationStatusDisplay["text"],
  second: StationStatusDisplay["text"],
): StationStatusDisplay["text"] {
  return STATUS_RANK[second] > STATUS_RANK[first] ? second : first;
}
