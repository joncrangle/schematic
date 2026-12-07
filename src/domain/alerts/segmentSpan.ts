import type { AgencyAlert, Schematic, SchematicStationId } from "~/agencies/types";
import { sequenceBetween, stationMembershipSequences } from "~/domain/map/stationSequence";
import { canonicalAlertRouteId, type RouteNaming } from "~/domain/riderNames";
import { alertNamedRoutes } from "~/domain/alerts/runLines";
import { servesAny, stationRoutes } from "~/domain/stationAlerts";

export type SegmentSchematic = Pick<Schematic, "stations" | "sequences" | "branchSequences">;

interface SegmentNetwork {
  readonly schematic: SegmentSchematic;
  readonly stationIndex?: Schematic["stationIndex"];
  readonly naming?: RouteNaming;
  /** The source states a span, rather than listing two stops. */
  readonly isStated: boolean;
}

type SegmentAlert = Pick<
  AgencyAlert,
  "affectedLineIds" | "affectedRouteIds" | "targets" | "fromStation" | "toStation"
>;

type SpanScope = NonNullable<AgencyAlert["copyStationScopes"]>[number];

export interface SegmentSpan {
  /** The stations the notice runs through, and any end its routes alone would leave unread. */
  readonly scopes: readonly SpanScope[];
  /** Routes of a stated span that nothing draws, so it may lie anywhere along them. */
  readonly wholeRouteIds: readonly string[];
}

const lineKeys = (routes: readonly string[], naming: RouteNaming | undefined) => [
  ...new Set(routes.map((id) => canonicalAlertRouteId(id, naming))),
];

/** The stations on any shortest way between two, however many tie. */
function shortestWays(
  sequences: readonly (readonly string[])[],
  from: string,
  to: string,
): readonly string[] {
  const neighbours = new Map<string, string[]>();
  for (const sequence of sequences)
    for (const [index, id] of sequence.entries()) {
      const adjacent = neighbours.get(id) ?? [];
      adjacent.push(...sequence.slice(Math.max(index - 1, 0), index + 2));
      neighbours.set(id, adjacent);
    }
  if (!neighbours.has(from) || !neighbours.has(to)) return [];
  const stepsFrom = (start: string) => {
    const steps = new Map([[start, 0]]);
    // A map visits the entries added while it is walked, which makes this breadth first.
    for (const [id, count] of steps)
      for (const next of neighbours.get(id) ?? []) if (!steps.has(next)) steps.set(next, count + 1);
    return steps;
  };
  const [out, back] = [stepsFrom(from), stepsFrom(to)];
  const length = out.get(to);
  return [...out].flatMap(([id, count]) => (count + (back.get(id) ?? NaN) === length ? [id] : []));
}

/** Every way through the span: parallel branches each hold stations the others skip. */
function stationsBetween(
  sequences: readonly (readonly string[])[],
  from: string,
  to: string,
): readonly string[] {
  const covered = new Set([
    ...shortestWays(sequences, from, to),
    ...sequences.flatMap((sequence) => sequenceBetween([sequence], from, to)),
  ]);
  let size: number;
  do {
    size = covered.size;
    // A branch leaving and rejoining the covered stations is another way through.
    for (const sequence of sequences) {
      const held = sequence.flatMap((id, index) => (covered.has(id) ? [index] : []));
      if (held.length < 2) continue;
      for (const id of sequence.slice(held[0], held.at(-1)! + 1)) covered.add(id);
    }
  } while (covered.size > size);
  return [...covered];
}

/** Every drawn station's routes, grouping the index once since a large one is long to rescan. */
function servedStations(
  schematic: SegmentSchematic,
  stationIndex: Schematic["stationIndex"],
  naming: RouteNaming | undefined,
) {
  const entries = new Map<string, NonNullable<typeof stationIndex>[number][]>();
  for (const entry of stationIndex ?? []) {
    if (!entry.schematicId) continue;
    entries.set(entry.schematicId, [...(entries.get(entry.schematicId) ?? []), entry]);
  }
  return new Map(
    schematic.stations.map((station) => [
      station.id as string,
      stationRoutes(station, entries.get(station.id), naming),
    ]),
  );
}

/** The ends of a segment as scopes, for readings that would not otherwise name them. */
export function segmentEndScopes(alert: SegmentAlert, naming?: RouteNaming): readonly SpanScope[] {
  const lines = lineKeys(alertNamedRoutes(alert), naming);
  return [alert.fromStation, alert.toStation].flatMap((station) =>
    station
      ? [{ station, routeIds: lines.length > 0 ? lines : undefined, span: true as const }]
      : [],
  );
}

/**
 * The reach of a segment notice beyond the stations it names. A stated span that no
 * sequence orders covers every station of its lines, since any of them may lie inside it.
 * One naming no route runs across lines between its ends, or else along those at each end.
 */
export function segmentSpan(
  alert: SegmentAlert,
  { schematic, stationIndex, naming, isStated }: SegmentNetwork,
): SegmentSpan {
  const { fromStation, toStation } = alert;
  if (!fromStation || !toStation) return { scopes: [], wholeRouteIds: [] };
  const from = fromStation.stationId;
  const to = toStation.stationId;
  const routes = [...new Set(alertNamedRoutes(alert))];
  const members = stationMembershipSequences(schematic);
  const lines = routes.length > 0 ? lineKeys(routes, naming) : Object.keys(members);
  const sequencesOf = (line: string) => [
    schematic.sequences?.[line] ?? [],
    ...(schematic.branchSequences?.[line] ?? []),
  ];
  const linesAt = new Map<string, string[]>();
  const place = (line: string, ids: readonly string[]) => {
    for (const id of ids) linesAt.set(id, [...(linesAt.get(id) ?? []), line]);
  };
  let served: ReturnType<typeof servedStations> | undefined;
  const placeServing = (ids: readonly string[]) => {
    served ??= servedStations(schematic, stationIndex, naming);
    for (const [stationId, stationServes] of served)
      for (const route of ids) if (servesAny(stationServes, [route])) place(route, [stationId]);
  };

  let isOrdered = false;
  if (from && to) {
    for (const line of lines) {
      const path = stationsBetween(sequencesOf(line), from, to);
      if (path.length === 0) continue;
      isOrdered = true;
      place(line, path);
    }
  }
  if (!isOrdered && isStated) {
    if (routes.length > 0) {
      for (const line of lines) if (members[line]) place(line, members[line]);
    } else {
      const across = new Set(
        from && to ? stationsBetween(lines.flatMap(sequencesOf), from, to) : [],
      );
      if (across.size > 0) {
        for (const line of lines)
          for (const sequence of sequencesOf(line)) {
            const held = sequence.filter((id) => across.has(id));
            if (held.length > 1) place(line, held);
          }
      } else {
        for (const end of [from, to]) {
          if (!end) continue;
          const holding = lines.filter((line) => members[line]!.includes(end));
          for (const line of holding) place(line, members[line]!);
          if (holding.length > 0) continue;
          // An end on no drawn line leaves only its boarding routes to run along.
          served ??= servedStations(schematic, stationIndex, naming);
          placeServing(served.get(end)?.keys ?? []);
        }
      }
    }
  }
  // An undrawn route orders nothing, so a stated span may lie anywhere along it.
  const undrawn = isStated
    ? routes.filter((id) => !members[canonicalAlertRouteId(id, naming)])
    : [];
  if (undrawn.length > 0) placeServing(undrawn);

  const scopes = schematic.stations.flatMap((station): readonly SpanScope[] => {
    const at = { stationId: station.id as SchematicStationId, stationName: station.name };
    const routeIds = linesAt.get(station.id);
    if (station.id === from || station.id === to) {
      // Two listed stops stay as listed: no source states that anything runs between them.
      if (!isStated) return [];
      // Only a span's own scope says which lines one naming no route runs along at its end.
      if (routes.length === 0)
        return routeIds ? [{ station: at, routeIds: [...new Set(routeIds)], span: true }] : [];
      // An end none of the routes serve would otherwise read as untouched.
      const entries = stationIndex?.filter((entry) => entry.schematicId === station.id);
      return servesAny(stationRoutes(station, entries, naming), routes)
        ? []
        : [{ station: at, span: true }];
    }
    return routeIds ? [{ station: at, routeIds: [...new Set(routeIds)], span: true }] : [];
  });
  return { scopes, wholeRouteIds: undrawn };
}
