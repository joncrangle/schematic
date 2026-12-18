import { createHash } from "node:crypto";
import {
  scheduleBucket,
  type CompiledRoute,
  type ScheduleVariant,
  type SchedulePackData,
  type ServiceCalendar,
} from "./artifacts";

/** A pack aims under this size, so a refresh that reads a few stays small to decode. */
export const SCHEDULE_PACK_TARGET_BYTES = 256 * 1024;
/** How much the target grows per attempt when an agency needs more packs than it may read. */
const SCHEDULE_PACK_TARGET_STEP_BYTES = 16 * 1024;

/** Each time as seconds after the one before it, the first after the base, and null when missing. */
function encodeTimes(calls: ScheduleVariant["calls"]): {
  base: number;
  times: (number | null)[];
} {
  const all = calls.flatMap((call) => [call[2], call[3]]);
  const base = all.find((time) => time !== null) ?? 0;
  let previous = base;
  const times = all.map((time) => {
    if (time === null) return null;
    const delta = time - previous;
    previous = time;
    return delta;
  });
  return { base, times };
}

/** A route's trips, or one bucket of them, as compiled. */
interface PackItem {
  route: string;
  count: number;
  bucket: number;
  trips: [string, ScheduleVariant[]][];
  services: Record<string, ServiceCalendar>;
}

function interned<T>(table: Map<string, number>, list: T[], value: T): number {
  const key = JSON.stringify(value);
  let index = table.get(key);
  if (index === undefined) {
    index = list.length;
    list.push(value);
    table.set(key, index);
  }
  return index;
}

function encodePack(agencyId: string, items: readonly PackItem[]): SchedulePackData {
  const calendars: ServiceCalendar[] = [],
    stops: SchedulePackData["stops"][number][] = [],
    timings: SchedulePackData["timings"][number][] = [];
  const calendarIndex = new Map<string, number>(),
    stopIndex = new Map<string, number>(),
    timingIndex = new Map<string, number>();
  const routes = items.map((item) => {
    const trips: Record<string, [number, number, number][]> = Object.create(null);
    for (const [tripId, variants] of item.trips) {
      const encoded: [number, number, number][] = [];
      for (const variant of variants) {
        // A trip with no call has nothing to compare.
        if (!variant.calls.length) continue;
        const { base, times } = encodeTimes(variant.calls);
        encoded.push([
          interned(calendarIndex, calendars, item.services[variant.service]),
          base,
          interned(timingIndex, timings, {
            stops: interned(
              stopIndex,
              stops,
              variant.calls.map((call) => [call[0], call[1], call[4] ? 1 : 0] as const),
            ),
            times,
            frequencies: variant.frequencies,
          }),
        ]);
      }
      if (encoded.length) trips[tripId] = encoded;
    }
    return { route: item.route, count: item.count, bucket: item.bucket, trips };
  });
  return { version: 2, agencyId, calendars, stops, timings, routes };
}

function serialize(agencyId: string, items: readonly PackItem[]): string {
  return JSON.stringify(encodePack(agencyId, items));
}

/** The compiled route cut into `count` trip buckets, each with only the calendars it uses. */
function splitRoute(route: string, data: CompiledRoute, count: number): PackItem[] {
  const pieces: PackItem[] = Array.from({ length: count }, (_, bucket) => ({
    route,
    count,
    bucket,
    trips: [],
    services: Object.create(null),
  }));
  for (const [tripId, variants] of Object.entries(data.trips).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const piece = pieces[scheduleBucket(tripId, count)];
    piece.trips.push([tripId, variants]);
    for (const variant of variants)
      piece.services[variant.service] = data.services[variant.service];
  }
  return pieces;
}

export interface PublishedPack {
  readonly text: string;
  readonly hash: string;
  readonly bytes: number;
  /** Every calendar the pack carries, for the agency's published dates. */
  readonly calendars: readonly ServiceCalendar[];
}

/** Packs routes in order, starting a new pack at the target; an oversized route splits into trip buckets. */
function packRoutes(
  agencyId: string,
  compiled: ReadonlyMap<string, CompiledRoute>,
  target: number,
): { packs: PublishedPack[]; routes: Record<string, number[]> } {
  const items: { item: PackItem; size: number }[] = [];
  for (const [route, data] of [...compiled].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (let count = 1; ; count *= 2) {
      const pieces = splitRoute(route, data, count).map((item) => ({
        item,
        size: Buffer.byteLength(serialize(agencyId, [item])),
      }));
      if (pieces.every((piece) => piece.size <= target)) {
        items.push(...pieces);
        break;
      }
      if (count >= 4096) throw new Error("Static trip cannot fit schedule pack");
    }
  }
  const groups: PackItem[][] = [];
  let size = 0;
  for (const piece of items) {
    if (!groups.length || size + piece.size > target) {
      groups.push([]);
      size = 0;
    }
    groups[groups.length - 1].push(piece.item);
    size += piece.size;
  }
  const routes: Record<string, number[]> = Object.create(null);
  const packs = groups.map((group, index) => {
    const data = encodePack(agencyId, group);
    const text = JSON.stringify(data);
    for (const item of group) (routes[item.route] ??= [])[item.bucket] = index;
    return {
      text,
      bytes: Buffer.byteLength(text),
      hash: createHash("sha256").update(text).digest("hex"),
      calendars: data.calendars,
    };
  });
  return { packs, routes };
}

/** Packs at the preferred size, growing toward `maxBytes` only while there are more than `maxPacks`. */
export function buildSchedulePacks(
  agencyId: string,
  compiled: ReadonlyMap<string, CompiledRoute>,
  options: { targetBytes?: number; maxBytes: number; maxPacks?: number } = { maxBytes: Infinity },
): { packs: PublishedPack[]; routes: Record<string, number[]> } {
  const { maxBytes, maxPacks = Infinity } = options;
  const fits = ({ packs }: { packs: PublishedPack[] }) =>
    packs.every((pack) => pack.bytes <= maxBytes);
  let target = options.targetBytes ?? SCHEDULE_PACK_TARGET_BYTES;
  let built = packRoutes(agencyId, compiled, target);
  if (!fits(built)) throw new Error("Static schedule pack exceeds its byte limit");
  while (built.packs.length > maxPacks && target < maxBytes) {
    target = Math.min(maxBytes, target + SCHEDULE_PACK_TARGET_STEP_BYTES);
    const larger = packRoutes(agencyId, compiled, target);
    // Shared tables can push a combined pack just past the sum of its parts.
    if (!fits(larger)) break;
    built = larger;
  }
  return built;
}
