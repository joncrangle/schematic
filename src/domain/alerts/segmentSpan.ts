import type { AgencyAlert, Schematic, SchematicStationId } from "~/agencies/types";
import { sequenceBetween, stationMembershipSequences } from "~/domain/map/stationSequence";
import { canonicalAlertRouteId, type RouteNaming } from "~/domain/riderNames";
import { alertNamedRoutes, servesAny, stationRoutes } from "~/domain/stationAlerts";

export type SegmentSchematic = Pick<Schematic, "stations" | "sequences" | "branchSequences">;

interface SegmentNetwork {
  readonly schematic: SegmentSchematic;
  readonly stationIndex?: Schematic["stationIndex"];
  readonly naming?: RouteNaming;
  /** The source states a span, rather than listing two stops. */
  readonly isStated: boolean;
}

type SpanScope = NonNullable<AgencyAlert["copyStationScopes"]>[number];

/**
 * The stations a segment notice runs through without naming them. A stated span that no
 * sequence orders covers every station of its lines, since any of them may lie inside it.
 */
export function segmentSpanScopes(
  alert: Pick<
    AgencyAlert,
    "affectedLineIds" | "affectedRouteIds" | "targets" | "fromStation" | "toStation"
  >,
  { schematic, stationIndex, naming, isStated }: SegmentNetwork,
): readonly SpanScope[] {
  const { fromStation, toStation } = alert;
  if (!fromStation || !toStation) return [];
  const from = fromStation.stationId;
  const to = toStation.stationId;
  const routes = [...new Set(alertNamedRoutes(alert))];
  const members = stationMembershipSequences(schematic);
  const lines =
    routes.length > 0
      ? [...new Set(routes.map((id) => canonicalAlertRouteId(id, naming)))]
      : Object.keys(members);
  const linesAt = new Map<string, string[]>();
  const place = (line: string, ids: readonly string[]) => {
    for (const id of ids) linesAt.set(id, [...(linesAt.get(id) ?? []), line]);
  };

  let isOrdered = false;
  if (from && to) {
    for (const line of lines) {
      const path = sequenceBetween(
        [schematic.sequences?.[line] ?? [], ...(schematic.branchSequences?.[line] ?? [])],
        from,
        to,
      );
      if (path.length === 0) continue;
      isOrdered = true;
      place(line, path);
    }
  }
  if (!isOrdered && isStated && routes.length > 0) {
    const drawn = lines.filter((line) => members[line]);
    for (const line of drawn) place(line, members[line]!);
    // An undrawn route orders nothing, so one known end puts the span somewhere along it.
    if (drawn.length === 0 && (from || to)) {
      // Grouped once, since a large agency's index is long to rescan for every station.
      const entries = new Map<string, NonNullable<typeof stationIndex>[number][]>();
      for (const entry of stationIndex ?? []) {
        if (!entry.schematicId) continue;
        entries.set(entry.schematicId, [...(entries.get(entry.schematicId) ?? []), entry]);
      }
      for (const station of schematic.stations) {
        const served = stationRoutes(station, entries.get(station.id), naming);
        for (const route of routes)
          if (servesAny(served, [route])) place(route, [station.id as string]);
      }
    }
  }

  return schematic.stations.flatMap((station) => {
    const routeIds = linesAt.get(station.id);
    if (!routeIds || station.id === from || station.id === to) return [];
    return [
      {
        station: { stationId: station.id as SchematicStationId, stationName: station.name },
        routeIds,
        span: true as const,
      },
    ];
  });
}
