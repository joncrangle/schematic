import type { Point } from "./MapCamera";

/** A drawn station, or one end of the stretch between two. */
interface GeoStation {
  readonly lat: number;
  readonly lon: number;
  readonly platformIds?: readonly string[];
}

/** The stretch between two neighbouring stations, as it really lies and as it is drawn. */
export interface LineStretch {
  readonly from: GeoStation;
  readonly to: GeoStation;
  readonly drawn: readonly Point[];
}

export interface LinePlacement {
  readonly point: Point;
  readonly stretch: LineStretch;
}

export interface PlacedVehicle {
  readonly latitude: number;
  readonly longitude: number;
  readonly stopId?: string;
}

const METERS_PER_DEGREE = 111_195;
/** Track curves away from the straight line between stations, more so on longer stretches. */
const MIN_REACH_METERS = 1_000;
const REACH_PER_STRETCH = 0.5;
/** Two stretches this evenly near are told apart by the stop ahead or the last placement. */
const TIE_METERS = 200;

function measure(stretch: LineStretch, { latitude, longitude }: PlacedVehicle) {
  const { from, to } = stretch;
  const metersPerLon = METERS_PER_DEGREE * Math.cos((latitude * Math.PI) / 180);
  const x = (to.lon - from.lon) * metersPerLon;
  const y = (to.lat - from.lat) * METERS_PER_DEGREE;
  const px = (longitude - from.lon) * metersPerLon;
  const py = (latitude - from.lat) * METERS_PER_DEGREE;
  const lengthSquared = x * x + y * y;
  const along = lengthSquared === 0 ? 0 : (px * x + py * y) / lengthSquared;
  const share = Math.max(0, Math.min(1, along));
  return {
    stretch,
    share,
    isBeside: along > 0 && along < 1,
    meters: Math.hypot(px - share * x, py - share * y),
    reach: Math.max(MIN_REACH_METERS, Math.sqrt(lengthSquared) * REACH_PER_STRETCH),
  };
}

function pointAlong(drawn: readonly Point[], share: number): Point {
  const lengths = drawn
    .slice(1)
    .map((point, index) => Math.hypot(point.x - drawn[index]!.x, point.y - drawn[index]!.y));
  let left = share * lengths.reduce((sum, length) => sum + length, 0);
  for (const [index, length] of lengths.entries()) {
    if (left <= length && length > 0) {
      const [start, end] = [drawn[index]!, drawn[index + 1]!];
      const part = left / length;
      return { x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part };
    }
    left -= length;
  }
  return drawn.at(-1)!;
}

/**
 * Draws a vehicle between the two stations it is really between. A schematic isn't to scale, so
 * its position can't be projected onto the drawing directly. Undefined when it is not near the
 * line, and the caller then keeps the projected position.
 */
export function placeOnLine(
  stretches: readonly LineStretch[],
  vehicle: PlacedVehicle,
  previous?: LineStretch,
): LinePlacement | undefined {
  const near = stretches
    .map((stretch) => measure(stretch, vehicle))
    .filter(({ meters, reach }) => meters <= reach)
    .sort((first, second) => first.meters - second.meters);
  const nearest = near[0];
  if (!nearest) return undefined;
  const tied = near.filter(({ meters }) => meters <= nearest.meters + TIE_METERS);
  const { stopId } = vehicle;
  const calling = tied.filter(
    ({ stretch: { from, to } }) =>
      stopId && (from.platformIds?.includes(stopId) || to.platformIds?.includes(stopId)),
  );
  const candidates = calling.length > 0 ? calling : tied;
  // Past either end the neighbouring stretch takes over at the same point, so nothing jumps.
  const kept = candidates.find(({ stretch, isBeside }) => isBeside && stretch === previous);
  const { stretch, share } = kept ?? candidates[0]!;
  return { stretch, point: pointAlong(stretch.drawn, share) };
}
