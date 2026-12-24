import type { RouteRunsOn } from "~/domain/surface/scheduledStopTimes";
import { logger } from "~/infrastructure/logging/logger";
import { processArchiveCsv, type GtfsArchive } from "./archive";
import {
  gtfsSeconds,
  INVENTED_CALENDAR_DATES,
  runsOnCalendars,
  type ServiceCalendar,
} from "./schedules/artifacts";
import { readServiceCalendars } from "./schedules/compile";

const DAY_SECONDS = 86_400;
/** D1 refuses a statement near 100KB, and the largest agency measured needs 22KB. */
const MAX_DAYS_BYTES = 90_000;

export interface FirstDeparture {
  readonly sequence: number;
  readonly seconds: number | undefined;
}

/** Start, end, weekdays from Monday, added dates, removed dates. */
type StoredCalendar = readonly [
  start: string,
  end: string,
  days: string,
  added: readonly string[],
  removed: readonly string[],
];
interface StoredServiceDays {
  readonly calendars: readonly StoredCalendar[];
  /** Positions in `calendars`, by route. */
  readonly routes: Readonly<Record<string, readonly number[]>>;
}

const isDate = (value: string | undefined) => value !== undefined && /^\d{8}$/.test(value);

function storedCalendar({ start, end, days, exceptions }: ServiceCalendar): StoredCalendar {
  const dated = (type: 1 | 2) =>
    Object.keys(exceptions)
      .filter((date) => isDate(date) && exceptions[date] === type)
      .sort();
  return isDate(start) && isDate(end) && days.includes("1")
    ? [start!, end!, days, dated(1), dated(2)]
    : ["", "", "0000000", dated(1), []];
}

/** The feed's own calendars, by service; the one we write for a vendor without any proves nothing. */
async function readCalendars(archive: GtfsArchive) {
  const calendars = Object.entries(await readServiceCalendars(archive, (id) => id));
  const [start, end] = INVENTED_CALENDAR_DATES;
  return new Map(
    calendars.filter(([, calendar]) => calendar.start !== start || calendar.end !== end),
  );
}

/**
 * The days each route runs, as one row per agency. A trip that first leaves after midnight
 * belongs to the day before, so it is no proof that its route runs on its service day.
 */
export async function projectServiceDays(
  sources: readonly GtfsArchive[],
  agencyId: string,
  /** Topology route IDs, by source and trip. */
  trips: ReadonlyMap<string, string>,
  firstDepartures: ReadonlyMap<string, FirstDeparture>,
): Promise<{ agency_id: string; days: string }> {
  const byRoute = new Map<string, Map<string, StoredCalendar>>();
  const readSource = async (source: number, archive: GtfsArchive) => {
    const calendars = await readCalendars(archive);
    if (!calendars.size) return;
    // A frequency's trip has a template time, so its first real departure is listed apart.
    const frequencyStarts = new Map<string, number>();
    if (archive.has("frequencies.txt"))
      await processArchiveCsv(archive, "frequencies.txt", ["trip_id", "start_time"], (get) => {
        const start = gtfsSeconds(get("start_time"));
        const known = frequencyStarts.get(get("trip_id")) ?? Infinity;
        if (start !== undefined) frequencyStarts.set(get("trip_id"), Math.min(known, start));
      });
    await processArchiveCsv(archive, "trips.txt", ["trip_id", "service_id"], (get) => {
      const tripId = get("trip_id");
      const serviceId = get("service_id");
      const tripKey = JSON.stringify([source, tripId]);
      const routeId = trips.get(tripKey);
      const calendar = calendars.get(serviceId);
      const first = firstDepartures.get(tripKey);
      if (!routeId || !calendar || !first) return;
      const start = frequencyStarts.get(tripId) ?? first.seconds;
      if (start !== undefined && start >= DAY_SECONDS) return;
      const services = byRoute.get(routeId) ?? new Map<string, StoredCalendar>();
      const key = JSON.stringify([source, serviceId]);
      if (!services.has(key)) services.set(key, storedCalendar(calendar));
      byRoute.set(routeId, services);
    });
  };
  for (const [source, archive] of sources.entries())
    await readSource(source, archive).catch((error: unknown) =>
      // A calendar no other table needs must not hold back the agency's stops and routes.
      logger.warn("GTFS service days could not be read", { agencyId, err: String(error) }),
    );
  const text = JSON.stringify(compact(byRoute));
  const isTooLarge = new TextEncoder().encode(text).byteLength > MAX_DAYS_BYTES;
  if (isTooLarge) logger.warn("Service days are too large to store", { agencyId });
  return { agency_id: agencyId, days: isTooLarge ? JSON.stringify(compact(new Map())) : text };
}

/** Shares equal calendars, in an order that does not depend on the feed's. */
function compact(
  byRoute: ReadonlyMap<string, ReadonlyMap<string, StoredCalendar>>,
): StoredServiceDays {
  const routes = [...byRoute]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([routeId, services]) => {
      const weekly = [...services.values()].filter(([start]) => start);
      const dates = [...services.values()].filter(([start]) => !start).flatMap(([, , , d]) => d);
      const dated: StoredCalendar[] = dates.length
        ? [["", "", "0000000", [...new Set(dates)].sort(), []]]
        : [];
      return [routeId, [...weekly, ...dated].map((value) => JSON.stringify(value))] as const;
    });
  const calendars = [...new Set(routes.flatMap(([, keys]) => keys))].sort();
  const position = new Map(calendars.map((key, index) => [key, index]));
  return {
    calendars: calendars.map((key) => JSON.parse(key) as StoredCalendar),
    routes: Object.fromEntries(
      routes.map(([routeId, keys]) => [
        routeId,
        [...new Set(keys.map((key) => position.get(key)!))].sort((a, b) => a - b),
      ]),
    ),
  };
}

/** Reads a stored row back into the days each route runs. */
export function readServiceDays(days: string): ReadonlyMap<string, RouteRunsOn> {
  const { calendars, routes } = JSON.parse(days) as StoredServiceDays;
  const services = calendars.map(([start, end, weekdays, added, removed]): ServiceCalendar => ({
    ...(start ? { start, end } : {}),
    days: weekdays,
    exceptions: Object.fromEntries([
      ...added.map((date) => [date, 1] as const),
      ...removed.map((date) => [date, 2] as const),
    ]),
  }));
  return new Map(
    Object.entries(routes).map(([routeId, positions]) => [
      routeId,
      runsOnCalendars(positions.map((index) => services[index]!)),
    ]),
  );
}
