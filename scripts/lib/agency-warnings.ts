import type { AgencyProvider, Schematic } from "~/agencies/types";
import { processArchiveCsv, readGtfsArchive } from "~/infrastructure/gtfs/archive";

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface OverlappingLines {
  readonly lineIds: readonly [string, string];
  /** Drawn length of the runs that no station both lines serve explains. */
  readonly length: number;
  readonly near: Point;
}

/** Strokes are 8 units wide, so lines this close hide each other. */
const OVERLAP_DISTANCE = 4;
/** Shorter shared runs are crossings and joins, not lines drawn on top of each other. */
const OVERLAP_MIN_LENGTH = 60;
/** A station both lines serve explains a run it sits on or within this reach of. */
const SHARED_STATION_REACH = 26;
const SAMPLE_STEP = 2;
/** Parallel to about a degree, so the pair can only differ by a stroke over a run. */
const PARALLEL_TOLERANCE = 0.02;

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function polylineSamples(points: readonly Point[]): { at: Point; ux: number; uy: number }[] {
  const samples: { at: Point; ux: number; uy: number }[] = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length === 0) continue;
    const ux = (b.x - a.x) / length;
    const uy = (b.y - a.y) / length;
    for (let along = 0; along < length; along += SAMPLE_STEP)
      samples.push({ at: { x: a.x + ux * along, y: a.y + uy * along }, ux, uy });
  }
  return samples;
}

/**
 * Lines drawn on top of each other. Lines that share a trunk between stations
 * both serve are drawn that way on purpose, so a run only counts when no
 * station both lines serve sits on it or at its ends: the line then hides
 * another instead of sharing a stop with it.
 */
export function findOverlappingLines(
  schematic: Pick<Schematic, "lines" | "stations">,
): readonly OverlappingLines[] {
  const { lines, stations } = schematic;
  const found: OverlappingLines[] = [];
  for (const [leftIndex, left] of lines.entries()) {
    const samples = polylineSamples(left.points);
    for (const right of lines.slice(leftIndex + 1)) {
      const shared = stations.filter(
        (station) => station.lines.includes(left.id) && station.lines.includes(right.id),
      );
      const covered = samples.map(({ at, ux, uy }) =>
        right.points.slice(1).some((d, index) => {
          const c = right.points[index]!;
          const length = Math.hypot(d.x - c.x, d.y - c.y);
          if (length === 0) return false;
          const cross = ux * ((d.y - c.y) / length) - uy * ((d.x - c.x) / length);
          return (
            Math.abs(cross) <= PARALLEL_TOLERANCE && distanceToSegment(at, c, d) <= OVERLAP_DISTANCE
          );
        }),
      );
      let length = 0;
      let near: Point | undefined;
      for (let start = 0; start < samples.length; start += 1) {
        if (!covered[start]) continue;
        let end = start;
        while (end + 1 < samples.length && covered[end + 1]) end += 1;
        const run = samples.slice(start, end + 1);
        const runLength = run.length * SAMPLE_STEP;
        const explained = run.some(({ at }) =>
          shared.some(
            (station) => Math.hypot(station.x - at.x, station.y - at.y) <= SHARED_STATION_REACH,
          ),
        );
        if (runLength >= OVERLAP_MIN_LENGTH && !explained) {
          length += runLength;
          near ??= run[0]!.at;
        }
        start = end;
      }
      if (near) found.push({ lineIds: [left.id, right.id], length, near });
    }
  }
  return found;
}

export interface HiddenLoopOrigins {
  readonly feedIndexes: readonly number[];
  readonly tripCount: number;
  readonly routeIds: readonly string[];
}

/**
 * A trip-updates feed that writes stop_sequence 0 on a trip's first call has it
 * read as no sequence, which hides the departure when the trip starts and ends
 * at one stop. The static feed shows the first half of that: a zero-based trip
 * whose first and last stop are the same. Whether the live feed writes the 0
 * still needs a capture, so this only names the feeds to capture.
 */
export async function findHiddenLoopOrigins(
  archives: readonly Uint8Array[],
  provider: Pick<AgencyProvider, "realtime">,
): Promise<HiddenLoopOrigins | undefined> {
  const feedIndexes = (provider.realtime?.feeds ?? []).flatMap((feed, index) =>
    (feed.kind === "trip_updates" || feed.kind === "station_trip_updates") &&
    feed.stopSequenceZero !== "published" &&
    feed.completeTripUpdates !== true
      ? [index]
      : [],
  );
  if (feedIndexes.length === 0) return undefined;
  const routeIds = new Set<string>();
  let tripCount = 0;
  for (const bytes of archives) {
    const archive = readGtfsArchive(bytes);
    const routeByTrip = new Map<string, string>();
    await processArchiveCsv(archive, "trips.txt", ["trip_id", "route_id"], (get) => {
      routeByTrip.set(get("trip_id"), get("route_id"));
    });
    const calls = new Map<string, { first: number; origin: string; last: number; end: string }>();
    await processArchiveCsv(
      archive,
      "stop_times.txt",
      ["trip_id", "stop_id", "stop_sequence"],
      (get) => {
        const sequence = Number.parseInt(get("stop_sequence"), 10);
        if (!Number.isFinite(sequence)) return;
        const tripId = get("trip_id");
        const stopId = get("stop_id");
        const call = calls.get(tripId);
        if (!call)
          calls.set(tripId, { first: sequence, origin: stopId, last: sequence, end: stopId });
        else {
          if (sequence < call.first) Object.assign(call, { first: sequence, origin: stopId });
          if (sequence > call.last) Object.assign(call, { last: sequence, end: stopId });
        }
      },
    );
    for (const [tripId, call] of calls) {
      if (call.first !== 0 || call.last === 0 || call.origin !== call.end) continue;
      tripCount += 1;
      const routeId = routeByTrip.get(tripId);
      if (routeId) routeIds.add(routeId);
    }
  }
  return tripCount === 0 ? undefined : { feedIndexes, tripCount, routeIds: [...routeIds].sort() };
}
