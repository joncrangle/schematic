import { calculateHaversineMeters } from "~/domain/map/MapGeometry";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import type { LiveVehiclePosition } from "~/domain/surface/types";

/** Beyond this from every listed line the reading is wrong, so it can't choose between them. */
const MAX_OFF_LINE_METERS = 8_000;
/** Lines share track through a city centre, so nearly as close counts as on the line. */
const SHARED_TRACK_METERS = 3_000;

interface LegFix {
  readonly vehicle: LiveVehiclePosition;
  readonly atStop: boolean;
}
type StationLocations = ReadonlyMap<
  string,
  { readonly lat: number; readonly lon: number; readonly lines?: readonly string[] }
>;

/** From the vehicle to its listed line's nearest station. */
function metersOffLine({ vehicle }: LegFix, stations: StationLocations): number {
  let nearest = Infinity;
  for (const { lat, lon, lines } of stations.values())
    if (lines?.some((line) => routeIdsMatch(line, vehicle.routeId)))
      nearest = Math.min(
        nearest,
        calculateHaversineMeters(vehicle.latitude, vehicle.longitude, lat, lon),
      );
  return nearest;
}

function nearestLegs<T extends LegFix>(listings: readonly T[], stations: StationLocations): T[] {
  const legs = listings.map((fix) => ({ fix, meters: metersOffLine(fix, stations) }));
  const nearest = Math.min(...legs.map(({ meters }) => meters));
  if (nearest > MAX_OFF_LINE_METERS) return [...listings];
  // A line with no known stations can't be ruled out.
  return legs
    .filter(({ meters }) => meters === Infinity || meters <= nearest + SHARED_TRACK_METERS)
    .map(({ fix }) => fix);
}

/**
 * For a feed that lists a through vehicle once for each line it serves, with one shared GPS
 * reading. Keeps the listing whose next stop the feed names, else those nearest their own line.
 * At least one always stays, so a vehicle never leaves the map.
 */
export function keepCurrentLegs<T extends LegFix>(
  fixes: readonly T[],
  stations: StationLocations = new Map(),
): T[] {
  const readings = new Map<string, T[]>();
  for (const fix of fixes) {
    const { vehicleId, timestamp, latitude, longitude } = fix.vehicle;
    const key = JSON.stringify([vehicleId, timestamp, latitude, longitude]);
    readings.set(key, [...(readings.get(key) ?? []), fix]);
  }
  const kept = new Set<T>();
  for (const listings of readings.values()) {
    const placed = listings.filter(({ vehicle, atStop }) => vehicle.routeId && atStop);
    const legs =
      placed.length > 0 || listings.length === 1 ? placed : nearestLegs(listings, stations);
    for (const fix of legs.length > 0 ? legs : listings) kept.add(fix);
  }
  return fixes.filter((fix) => kept.has(fix));
}
