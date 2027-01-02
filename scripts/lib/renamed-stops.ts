import type { SchematicStationIndexEntry } from "~/agencies/types";
import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import type { GtfsStopRow } from "./subway-stations";

/** Operators reuse IDs, so a stop that moved further than this may be another stop. */
const MAX_MOVE_METERS = 50;

export interface PreviousStop {
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
}

/**
 * The `stationAliases` that keep a stop at its station after the operator only renamed it: the same
 * ID in the same place, now under a name no station has. A stop that kept its name was dropped by
 * an edit to the schematic, and stays dropped.
 */
export async function aliasRenamedStops(input: {
  readonly committed: readonly SchematicStationIndexEntry[];
  readonly compiled: readonly SchematicStationIndexEntry[];
  readonly rows: readonly GtfsStopRow[];
  readonly readPreviousStops: () => Promise<ReadonlyMap<string, PreviousStop>>;
}): Promise<Readonly<Record<string, string>>> {
  const matched = new Set(
    input.compiled.flatMap((station) => [
      ...station.platformIds,
      ...(station.departureStopIds ?? []),
    ]),
  );
  const rows = new Map(input.rows.map((row) => [row.stopId, row]));
  const owners = new Map<string, Set<string>>();
  for (const { schematicId, platformIds } of input.committed) {
    if (!schematicId) continue;
    for (const id of platformIds) {
      if (matched.has(id) || !rows.has(id)) continue;
      // A platform belongs to the station its parent is.
      const named = rows.get(id)!.parentStation ?? id;
      if (rows.has(named)) owners.set(named, (owners.get(named) ?? new Set()).add(schematicId));
    }
  }
  if (!owners.size) return {};
  const previous = await input.readPreviousStops();
  const aliases: Record<string, string> = {};
  for (const [id, stations] of owners) {
    const before = previous.get(id);
    const after = rows.get(id)!;
    if (stations.size > 1 || !before || before.name === after.stopName) continue;
    const moved = calculateHaversineMeters(before.lat, before.lon, after.stopLat, after.stopLon);
    if (moved <= MAX_MOVE_METERS) aliases[`id:${id}`] = [...stations][0]!;
  }
  return aliases;
}
