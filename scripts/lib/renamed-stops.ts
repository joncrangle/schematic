import type { Schematic, SchematicStationId } from "~/agencies/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { stationNameKeys, type GtfsStopRow, type SubwayStationsArtifact } from "./subway-stations";

/** Operators reuse IDs, so a stop that moved further than this may be another stop. */
const MAX_MOVE_METERS = 50;

export interface PreviousStop {
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly parentStation?: string;
}

/**
 * The `stationAliases` that keep a stop at its station after the operator only renamed it: the same
 * ID in the same place, now under a name no station has. They map the new name, not the ID, so a
 * later reuse of the ID for another place can't bring that place's departures along.
 *
 * A stop that kept its name was dropped by an edit to the schematic, and stays dropped. The stored
 * stops have no parents' names, so a parent is taken as renamed when its platforms are unmoved.
 */
export async function aliasRenamedStops(input: {
  readonly schematic: Pick<Schematic, "stationIndex" | "stations" | "stationAliases">;
  readonly compiled: SubwayStationsArtifact["stations"];
  readonly rows: readonly GtfsStopRow[];
  readonly readPreviousStops: () => Promise<ReadonlyMap<string, PreviousStop>>;
}): Promise<Readonly<Record<string, SchematicStationId>>> {
  const { schematic } = input;
  const matched = new Set(
    input.compiled.flatMap((station) => [
      ...station.platformIds,
      ...(station.departureStopIds ?? []),
    ]),
  );
  const rows = new Map<string, GtfsStopRow>();
  /** IDs two archives both use, for what may be two stops. */
  const shared = new Set<string>();
  for (const row of input.rows) {
    if (rows.has(row.stopId)) shared.add(row.stopId);
    rows.set(row.stopId, row);
  }
  const lost = (schematic.stationIndex ?? []).flatMap(({ schematicId, platformIds }) =>
    schematicId
      ? platformIds.flatMap((id) => {
          const row = matched.has(id) || shared.has(id) ? undefined : rows.get(id);
          // A platform belongs to the station its parent is.
          const named = row && (row.parentStation ? rows.get(row.parentStation) : row);
          return row && named && !shared.has(named.stopId) ? [{ schematicId, row, named }] : [];
        })
      : [],
  );
  if (!lost.length) return {};

  const previous = await input.readPreviousStops();
  const renamed = new Map<string, { name: string; stations: Set<SchematicStationId> }>();
  /** Stops that may share a new name: the renamed ones and their siblings. */
  const confirmed = new Set<string>();
  const refused = new Set<string>();
  for (const { schematicId, row, named } of lost) {
    const before = previous.get(row.stopId);
    if (!before) continue;
    const moved = calculateHaversineMeters(before.lat, before.lon, row.stopLat, row.stopLon);
    const isSame =
      moved <= MAX_MOVE_METERS &&
      (row === named ? before.name !== row.stopName : before.parentStation === named.stopId);
    if (!isSame) {
      refused.add(named.stopId);
      continue;
    }
    confirmed.add(named.stopId);
    const key = stationNameKeys(named.stopName)[0]!;
    const entry = renamed.get(key) ?? { name: named.stopName, stations: new Set() };
    entry.stations.add(schematicId);
    renamed.set(key, entry);
  }

  const taken = new Set(
    [
      ...schematic.stations.map(({ name }) => name),
      ...Object.keys(schematic.stationAliases ?? {}).filter(
        (alias) => !/^(?:id|code):/.test(alias),
      ),
    ].flatMap(stationNameKeys),
  );
  // A name used elsewhere too would bring that other stop to the station.
  const isElsewhere = new Set(
    input.rows
      .filter((row) => row.locationType === 1 || (row.locationType === 0 && !row.parentStation))
      .filter((row) => !confirmed.has(row.stopId) || refused.has(row.stopId))
      .flatMap((row) => stationNameKeys(row.stopName)),
  );
  return Object.fromEntries(
    [...renamed].flatMap(([key, { name, stations }]) =>
      key && stations.size === 1 && !taken.has(key) && !isElsewhere.has(key)
        ? [[name, [...stations][0]!]]
        : [],
    ),
  );
}
