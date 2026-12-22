import { calculateHaversineMeters } from "~/domain/map/MapGeometry";

/** A stop of an ordered trip pattern, with the hub it belongs to when the feed names one. */
export interface PatternStop {
  readonly id: string;
  readonly lat: number;
  readonly lon: number;
  readonly parentStation?: string;
  readonly parentStationId?: string;
}

/** Bays of one hub that the feed leaves ungrouped sit about this close. */
const SAME_HUB_METERS = 25;

function sharesHub(a: PatternStop, b: PatternStop): boolean {
  if (a.id === b.id) return true;
  const hub = a.parentStationId ?? a.parentStation;
  if (hub && hub === (b.parentStationId ?? b.parentStation)) return true;
  return calculateHaversineMeters(a.lat, a.lon, b.lat, b.lon) <= SAME_HUB_METERS;
}

/** Whether a pattern leaves its first stop's hub and ends back there. */
export function isLoopPattern(stops: readonly PatternStop[]): boolean {
  const first = stops[0];
  const last = stops.at(-1);
  if (!first || !last || !sharesHub(first, last)) return false;
  return stops.some((stop) => !sharesHub(first, stop));
}
