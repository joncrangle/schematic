import { mostlyUnrouted } from "~/infrastructure/realtime/unknownRoutes";

export interface LiveTrip {
  readonly tripId: string;
  /** Absent when the feed names none and the published trip index lacks the trip. */
  readonly routeId?: string;
}

/** One D1 answer holds several agencies' trips, and Wrangler buffers it whole. */
const AGENCIES_PER_READ = 6;
const CONCURRENT_READS = 3;

type TripRows = readonly Readonly<Record<string, unknown>>[];

/**
 * The agencies whose live trips are mostly missing from D1 but not from the operator's published
 * feed. A mismatch alone proves little: some feeds name trips their operator never publishes, or
 * run routes the agency excludes.
 */
export async function findOutdatedTimetables(
  live: ReadonlyMap<string, readonly LiveTrip[]>,
  read: {
    /** `route_direction_trips` rows as D1 holds them. */
    readonly readTrips: (agencyIds: readonly string[]) => Promise<TripRows>;
    readonly readHashes: () => Promise<ReadonlyMap<string, string>>;
    /** The same rows from the published feed, or undefined when D1 already holds that feed. */
    readonly readPublishedTrips: (
      agencyId: string,
      appliedHash: string | undefined,
    ) => Promise<TripRows | undefined>;
  },
): Promise<{
  readonly outdated: readonly string[];
  readonly unmatched: readonly string[];
  readonly unread: readonly string[];
}> {
  const agencyIds = [...live].flatMap(([id, trips]) => (trips.length ? [id] : []));
  const missing: string[] = [];
  const batches = Array.from({ length: Math.ceil(agencyIds.length / AGENCIES_PER_READ) }, (_, i) =>
    agencyIds.slice(i * AGENCIES_PER_READ, (i + 1) * AGENCIES_PER_READ),
  );
  const work = batches.values();
  await Promise.all(
    Array.from({ length: CONCURRENT_READS }, async () => {
      for (const batch of work) {
        const rows = await read.readTrips(batch);
        for (const id of batch) {
          const own = rows.filter((row) => row.agency_id === id);
          if (isMostlyMissing(live.get(id)!, own)) missing.push(id);
        }
      }
    }),
  );

  const outdated: string[] = [];
  const unmatched: string[] = [];
  const unread: string[] = [];
  const applied = missing.length ? await read.readHashes() : new Map<string, string>();
  for (const id of missing) {
    try {
      const published = await read.readPublishedTrips(id, applied.get(id));
      if (!published || isMostlyMissing(live.get(id)!, published)) unmatched.push(id);
      else outdated.push(id);
    } catch {
      unread.push(id);
    }
  }
  return { outdated, unmatched, unread };
}

function isMostlyMissing(trips: readonly LiveTrip[], rows: TripRows): boolean {
  const routes = new Set(rows.map((row) => String(row.route_id)));
  const stored = new Set(rows.flatMap((row) => JSON.parse(String(row.trip_ids)) as string[]));
  const found = new Set<string>();
  const missing = new Set<string>();
  for (const { tripId, routeId } of trips) {
    if (stored.has(tripId)) found.add(tripId);
    // A route D1 has no trips for is excluded, or unknown and reported as that.
    else if (!routeId || routes.has(routeId)) missing.add(tripId);
  }
  return mostlyUnrouted(found, missing);
}
