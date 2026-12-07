import type { AgencyProvider, Schematic } from "~/agencies/types";

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface OverlappingLines {
  readonly lineIds: readonly [string, string];
  /** Drawn length that lies on both lines, outside the markers of stations they share. */
  readonly length: number;
  readonly near: Point;
}

/** Strokes are 8 units wide, so lines this close hide each other. */
const OVERLAP_DISTANCE = 4;
/** Shorter shared runs are crossings and joins, not lines drawn on top of each other. */
const OVERLAP_MIN_LENGTH = 6;
/** A shared station's marker covers its own lines' strands this far from its centre. */
const STATION_MARKER_REACH = 24;

type Interval = readonly [number, number];

function subtractIntervals(intervals: readonly Interval[], cut: Interval): Interval[] {
  return intervals.flatMap(([lo, hi]): Interval[] => {
    if (cut[1] <= lo || cut[0] >= hi) return [[lo, hi]];
    return [
      ...(cut[0] > lo ? ([[lo, cut[0]]] as Interval[]) : []),
      ...(cut[1] < hi ? ([[cut[1], hi]] as Interval[]) : []),
    ];
  });
}

/**
 * Lines drawn on top of each other. A run inside the marker of a station both
 * lines serve is the shared stop itself, so only runs outside one count.
 */
export function findOverlappingLines(
  schematic: Pick<Schematic, "lines" | "stations">,
): readonly OverlappingLines[] {
  const found = new Map<string, { length: number; near: Point }>();
  const { lines, stations } = schematic;
  for (const [leftIndex, left] of lines.entries()) {
    for (const right of lines.slice(leftIndex + 1)) {
      const shared = stations.filter(
        (station) => station.lines.includes(left.id) && station.lines.includes(right.id),
      );
      for (let i = 0; i + 1 < left.points.length; i += 1) {
        const a = left.points[i]!;
        const b = left.points[i + 1]!;
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        if (length === 0) continue;
        const ux = (b.x - a.x) / length;
        const uy = (b.y - a.y) / length;
        for (let j = 0; j + 1 < right.points.length; j += 1) {
          const c = right.points[j]!;
          const d = right.points[j + 1]!;
          const otherLength = Math.hypot(d.x - c.x, d.y - c.y);
          if (otherLength === 0) continue;
          // Parallel to about a degree, so the pair can only differ by a stroke over a run.
          if (Math.abs(ux * ((d.y - c.y) / otherLength) - uy * ((d.x - c.x) / otherLength)) > 0.02)
            continue;
          const offset = Math.abs((c.x - a.x) * -uy + (c.y - a.y) * ux);
          if (offset > OVERLAP_DISTANCE) continue;
          const along = [(c.x - a.x) * ux + (c.y - a.y) * uy, (d.x - a.x) * ux + (d.y - a.y) * uy];
          let runs: Interval[] = [
            [Math.max(0, Math.min(...along)), Math.min(length, Math.max(...along))],
          ];
          if (runs[0]![1] <= runs[0]![0]) continue;
          for (const station of shared) {
            const t = (station.x - a.x) * ux + (station.y - a.y) * uy;
            const gap = Math.abs((station.x - a.x) * -uy + (station.y - a.y) * ux);
            if (gap >= STATION_MARKER_REACH) continue;
            const reach = Math.sqrt(STATION_MARKER_REACH ** 2 - gap ** 2);
            runs = subtractIntervals(runs, [t - reach, t + reach]);
          }
          const covered = runs.reduce((sum, [lo, hi]) => sum + (hi - lo), 0);
          if (covered < OVERLAP_MIN_LENGTH) continue;
          const key = `${left.id}\u0000${right.id}`;
          const entry = found.get(key) ?? {
            length: 0,
            near: { x: a.x + ux * runs[0]![0], y: a.y + uy * runs[0]![0] },
          };
          found.set(key, { ...entry, length: entry.length + covered });
        }
      }
    }
  }
  return [...found.entries()].map(([key, value]) => {
    const [first, second] = key.split("\u0000") as [string, string];
    return { lineIds: [first, second], length: value.length, near: value.near };
  });
}

/** A drawn line that returns to where it started is a circuit. */
export function closedLineIds(schematic: Pick<Schematic, "lines">): readonly string[] {
  return schematic.lines
    .filter((line) => {
      const first = line.points[0];
      const last = line.points.at(-1);
      return (
        line.points.length > 2 &&
        first !== undefined &&
        last !== undefined &&
        Math.hypot(first.x - last.x, first.y - last.y) < 0.5
      );
    })
    .map((line) => line.id);
}

/**
 * Trip-update feeds that read a published stop_sequence of 0 as no sequence
 * hide the origin departure of a trip that starts and ends at one stop. The
 * check is offline, so it flags the agencies that draw a circuit and read
 * trip updates without declaring `stopSequenceZero`.
 */
export function findHiddenLoopOrigins(
  provider: Pick<AgencyProvider, "realtime" | "schematic">,
): readonly { readonly feedIndex: number; readonly lineIds: readonly string[] }[] {
  if (!provider.schematic) return [];
  const lineIds = closedLineIds(provider.schematic);
  if (lineIds.length === 0) return [];
  return (provider.realtime?.feeds ?? []).flatMap((feed, feedIndex) =>
    (feed.kind === "trip_updates" || feed.kind === "station_trip_updates") &&
    feed.stopSequenceZero !== "published"
      ? [{ feedIndex, lineIds }]
      : [],
  );
}
