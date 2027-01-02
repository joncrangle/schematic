import type { Schematic, SchematicStationId } from "~/agencies/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import {
  renamedStopAlias,
  stationNameKeys,
  type GtfsStopRow,
  type SubwayStationsArtifact,
} from "./subway-stations";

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
 * ID in the same place, under a new name that isn't another station's. Each needs both the ID and
 * the new name, so neither one can later bring another place's departures along.
 *
 * A stop that kept its name was dropped by an edit to the schematic, and stays dropped. The stored
 * stops have no parents' names, so a parent is taken as renamed when a platform of it is unmoved.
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
  const rows = new Map(input.rows.map((row) => [row.stopId, row]));
  const lost = (schematic.stationIndex ?? []).flatMap(({ schematicId, platformIds }) =>
    schematicId
      ? platformIds.flatMap((id) => {
          const row = matched.has(id) ? undefined : rows.get(id);
          // A platform belongs to the station its parent is.
          const named = row && (row.parentStation ? rows.get(row.parentStation) : row);
          return row && named ? [{ schematicId, row, named }] : [];
        })
      : [],
  );
  if (!lost.length) return {};

  const owners = new Map<string, Set<string>>();
  const own = (name: string, stationId: string) => {
    for (const key of stationNameKeys(name))
      owners.set(key, (owners.get(key) ?? new Set()).add(stationId));
  };
  for (const { id, name } of schematic.stations) own(name, id);
  for (const [alias, id] of Object.entries(schematic.stationAliases ?? {})) own(alias, id);
  const isAnothers = (name: string, stationId: string) =>
    stationNameKeys(name).some((key) =>
      [...(owners.get(key) ?? [])].some((id) => id !== stationId),
    );

  const previous = await input.readPreviousStops();
  const wasRenamed = ({ row, named }: (typeof lost)[number]) => {
    const before = previous.get(row.stopId);
    return (
      before !== undefined &&
      calculateHaversineMeters(before.lat, before.lon, row.stopLat, row.stopLon) <=
        MAX_MOVE_METERS &&
      (row === named ? before.name !== row.stopName : before.parentStation === named.stopId)
    );
  };
  const renamed = lost.filter(wasRenamed);
  // D1 stores only stops in service, so an unused one goes by the stop across the road.
  const unused = lost.filter(
    (stop) =>
      !previous.has(stop.row.stopId) &&
      renamed.some(
        (other) =>
          other.schematicId === stop.schematicId && other.named.stopName === stop.named.stopName,
      ),
  );
  return Object.fromEntries(
    [...renamed, ...unused].flatMap(({ schematicId, named }) =>
      isAnothers(named.stopName, schematicId)
        ? []
        : [[renamedStopAlias(named.stopId, named.stopName), schematicId]],
    ),
  );
}
