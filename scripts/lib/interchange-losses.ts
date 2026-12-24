import type { Schematic } from "~/agencies/types";
import type {
  InterchangeEndpoint,
  InterchangeHub,
  InterchangeOverrides,
} from "~/domain/map/Interchange";
import type { SeedTableRows } from "./gtfs-seeder-core";
import { normalizeInterchangeName } from "./interchange-detection";

/** What an agency has now: the stops a route serves, their names and its drawn stations' stops. */
export interface AgencyInventory {
  readonly stopIds: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  readonly stations: ReadonlyMap<string, readonly string[]>;
}

/** A committed connection, or some of one endpoint's stops, that a compile no longer has. */
export interface InterchangeLoss {
  readonly hub: InterchangeHub;
  readonly left: InterchangeEndpoint;
  /** Absent when the connection stands and `left` only lost `stopIds`. */
  readonly right?: InterchangeEndpoint;
  readonly stopIds: readonly string[];
}

export function agencyInventory(
  tables: readonly SeedTableRows[],
  schematic?: Schematic,
): AgencyInventory {
  const served = (tables.find(({ table }) => table === "stops")?.rows ?? []).filter(
    (row) => String(row.routes_json ?? "[]") !== "[]",
  );
  return {
    stopIds: new Set(served.map((row) => String(row.id))),
    names: new Set(served.map((row) => normalizeInterchangeName(String(row.name ?? "")))),
    stations: new Map(
      (schematic?.stations ?? []).map(({ id }) => [
        id,
        schematic?.stationIndex?.find((entry) => (entry.schematicId ?? entry.id) === id)
          ?.platformIds ?? [],
      ]),
    ),
  };
}

/**
 * Committed connections missing from `next`, matched by station ID and stop IDs together. One
 * whose agency, station or stops are gone is no loss, nor is one an override removes on purpose.
 */
export function findInterchangeLosses(
  previous: readonly InterchangeHub[],
  next: readonly InterchangeHub[],
  inventory: ReadonlyMap<string, AgencyInventory>,
  overrides: Pick<InterchangeOverrides, "exclusions" | "isolated" | "removed">,
): readonly InterchangeLoss[] {
  const stopsOf = (endpoint: InterchangeEndpoint) =>
    new Set([
      ...(endpoint.feedStopIds ?? []),
      ...(inventory.get(endpoint.agencyId)?.stations.get(endpoint.stationId ?? "") ?? []),
    ]);
  const exists = (endpoint: InterchangeEndpoint) => {
    const agency = inventory.get(endpoint.agencyId);
    if (!agency) return false;
    if (endpoint.stationId && !agency.stations.has(endpoint.stationId)) return false;
    const stops = [...stopsOf(endpoint)];
    if (stops.length) return stops.some((id) => agency.stopIds.has(id));
    return !!endpoint.stationId || agency.names.has(normalizeInterchangeName(endpoint.stationName));
  };
  const same = (first: InterchangeEndpoint, second: InterchangeEndpoint) => {
    if (first.agencyId !== second.agencyId) return false;
    if (first.stationId && first.stationId === second.stationId) return true;
    const stops = stopsOf(first);
    const others = stopsOf(second);
    if (stops.size && others.size) return [...stops].some((id) => others.has(id));
    return (
      normalizeInterchangeName(first.stationName) === normalizeInterchangeName(second.stationName)
    );
  };
  /** An authored entry names the endpoint, and every one of these stops if it lists any. */
  const names = (
    authored: InterchangeEndpoint,
    endpoint: InterchangeEndpoint,
    stopIds: readonly string[] = [],
  ) =>
    same(authored, endpoint) &&
    (!authored.feedStopIds || stopIds.every((id) => authored.feedStopIds!.includes(id)));
  const pairs = [...overrides.exclusions, ...(overrides.removed ?? [])];
  const isRemovedPair = (left: InterchangeEndpoint, right: InterchangeEndpoint) =>
    pairs.some(
      (pair) =>
        (names(pair.left, left) && names(pair.right, right)) ||
        (names(pair.left, right) && names(pair.right, left)),
    ) || (overrides.isolated ?? []).some((one) => same(one, left) || same(one, right));

  const losses: InterchangeLoss[] = [];
  for (const hub of previous) {
    const current = hub.endpoints.filter(exists);
    for (const [index, left] of current.entries()) {
      for (const right of current.slice(index + 1)) {
        const stands = next.some((candidate) =>
          candidate.endpoints.some(
            (first) =>
              same(left, first) &&
              candidate.endpoints.some((second) => second !== first && same(right, second)),
          ),
        );
        if (!stands && !isRemovedPair(left, right)) losses.push({ hub, left, right, stopIds: [] });
      }
      const matches = next.flatMap((candidate) => candidate.endpoints.filter((e) => same(left, e)));
      // An endpoint that is gone altogether is reported by its connections.
      if (!matches.length) continue;
      const kept = new Set(matches.flatMap((match) => [...stopsOf(match)]));
      const stopIds = (left.feedStopIds ?? []).filter(
        (id) => !kept.has(id) && inventory.get(left.agencyId)!.stopIds.has(id),
      );
      const isDeliberate = [
        ...pairs.flatMap((pair) => [pair.left, pair.right]),
        ...(overrides.isolated ?? []),
      ].some((authored) => authored.feedStopIds && names(authored, left, stopIds));
      if (stopIds.length && !isDeliberate) losses.push({ hub, left, stopIds });
    }
  }
  return losses;
}

const describeEndpoint = ({ agencyId, stationId, stationName }: InterchangeEndpoint) =>
  `${agencyId}:${stationId ?? `"${stationName}"`}`;

export const describeInterchangeLoss = ({ hub, left, right, stopIds }: InterchangeLoss) =>
  right
    ? `${describeEndpoint(left)} to ${describeEndpoint(right)} (hub ${hub.id})`
    : `${describeEndpoint(left)} stops ${stopIds.join(", ")} (hub ${hub.id})`;

/**
 * Keeps each hub that would lose something as it was committed, in place of any changed hub that
 * shares one of its endpoints. The committed version of a replaced hub comes back too, and a hub
 * the compile left alone stays.
 */
export function keepLostHubs(
  regions: ReadonlyMap<string, readonly InterchangeHub[]>,
  previous: ReadonlyMap<string, readonly InterchangeHub[]>,
  losses: readonly InterchangeLoss[],
): ReadonlyMap<string, readonly InterchangeHub[]> {
  const compiled = new Set([...regions.values()].flat().map((hub) => JSON.stringify(hub)));
  const committed = [...regions.keys()].flatMap((path) => previous.get(path) ?? []);
  const unchanged = new Set(
    committed.map((hub) => JSON.stringify(hub)).filter((hub) => compiled.has(hub)),
  );
  const endpointKeys = (hub: InterchangeHub) =>
    hub.endpoints.map((e) => JSON.stringify([e.agencyId, e.stationId ?? e.stationName]));
  const kept = new Set(losses.map(({ hub }) => hub));
  const held = new Set([...kept].flatMap(endpointKeys));
  const isReplaced = (hub: InterchangeHub) =>
    !unchanged.has(JSON.stringify(hub)) && endpointKeys(hub).some((key) => held.has(key));
  for (let size = -1; size !== kept.size;) {
    size = kept.size;
    for (const hub of committed) {
      if (kept.has(hub) || !isReplaced(hub)) continue;
      kept.add(hub);
      for (const key of endpointKeys(hub)) held.add(key);
    }
  }
  return new Map(
    [...regions].map(([path, hubs]) => [
      path,
      [
        ...hubs.filter((hub) => !isReplaced(hub)),
        ...(previous.get(path) ?? []).filter((hub) => kept.has(hub)),
      ].sort((first, second) => first.id.localeCompare(second.id)),
    ]),
  );
}
