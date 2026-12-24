import type { SchedulePackData, ServiceCalendar } from "./artifacts";

/** A call's times in seconds after its trip's base. */
export interface PackCall {
  readonly sequence: number;
  readonly stopId: string;
  readonly arrival: number | null;
  readonly departure: number | null;
  readonly pickup: boolean;
}
export interface PackTiming {
  readonly calls: readonly PackCall[];
  readonly frequencies: SchedulePackData["timings"][number]["frequencies"];
  /** The first call's departure, else arrival, after the trip's base. */
  readonly first: number | null;
}
export interface PackVariant {
  readonly calendar: ServiceCalendar;
  readonly base: number;
  readonly timing: PackTiming;
}
export interface SchedulePack {
  has(route: string, bucket: number, count: number): boolean;
  variants(route: string, tripId: string): readonly PackVariant[];
  tripIds(route: string): readonly string[];
  /** Each calendar the route's trips here run on. */
  calendars(route: string): readonly ServiceCalendar[];
}

/** The hash in the catalog vouches for a pack, so only scope is checked; timings expand on first use. */
export function readSchedulePack(value: unknown, agencyId: string): SchedulePack {
  const pack = value as SchedulePackData;
  if (
    pack?.version !== 2 ||
    pack.agencyId !== agencyId ||
    !Array.isArray(pack.routes) ||
    !Array.isArray(pack.timings) ||
    !Array.isArray(pack.stops) ||
    !Array.isArray(pack.calendars)
  )
    throw new Error("Static schedule scope mismatch");
  const expanded: (PackTiming | undefined)[] = [];
  const timingAt = (index: number): PackTiming | undefined => {
    const hit = expanded[index];
    if (hit) return hit;
    const raw = pack.timings[index],
      list = raw && pack.stops[raw.stops];
    if (!raw || !list) return undefined;
    let previous = 0;
    const next = (delta: number | null) => (delta === null ? null : (previous += delta));
    const calls = list.map(([sequence, stopId, pickup], call): PackCall => {
      const arrival = next(raw.times[2 * call] ?? null);
      return {
        sequence,
        stopId,
        arrival,
        departure: next(raw.times[2 * call + 1] ?? null),
        pickup: pickup === 1,
      };
    });
    const timing = {
      calls,
      frequencies: raw.frequencies,
      first: calls[0] ? (calls[0].departure ?? calls[0].arrival) : null,
    };
    expanded[index] = timing;
    return timing;
  };
  const byRoute = new Map<string, SchedulePackData["routes"][number][]>();
  for (const entry of pack.routes)
    byRoute.set(entry.route, [...(byRoute.get(entry.route) ?? []), entry]);
  return {
    has: (route, bucket, count) =>
      byRoute.get(route)?.some((entry) => entry.bucket === bucket && entry.count === count) ??
      false,
    tripIds: (route) => (byRoute.get(route) ?? []).flatMap((entry) => Object.keys(entry.trips)),
    calendars(route) {
      const used = new Set(
        (byRoute.get(route) ?? []).flatMap((entry) =>
          Object.values(entry.trips).flatMap((trip) => trip.map(([calendar]) => calendar)),
        ),
      );
      return [...used].flatMap((index) => pack.calendars[index] ?? []);
    },
    variants(route, tripId) {
      const found: PackVariant[] = [];
      for (const entry of byRoute.get(route) ?? [])
        if (Object.hasOwn(entry.trips, tripId))
          for (const [calendar, base, timingIndex] of entry.trips[tripId]) {
            const timing = timingAt(timingIndex);
            if (timing && pack.calendars[calendar])
              found.push({ calendar: pack.calendars[calendar], base, timing });
          }
      return found;
    },
  };
}
