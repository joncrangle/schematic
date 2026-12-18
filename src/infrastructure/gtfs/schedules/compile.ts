import { readGtfsArchive, processArchiveCsv, GtfsArchiveError } from "../archive";
import type { FeedIdentity } from "../feedIdentity";
import { gtfsRouteScope, gtfsTopologyRouteId, type GtfsRouteScope } from "../routeScope";
import type { GtfsProjectionConfig } from "../config";
import {
  dateId,
  gtfsSeconds,
  publishedServiceDates,
  type CompiledRoute,
  type ScheduleVariant,
  type ServiceCalendar,
} from "./artifacts";

/** Weekly calendars and their dated exceptions, keyed by the caller's service identity. */
export async function readServiceCalendars(
  archive: ReturnType<typeof readGtfsArchive>,
  serviceKey: (serviceId: string) => string,
): Promise<Record<string, ServiceCalendar>> {
  const services: Record<string, ServiceCalendar> = Object.create(null);
  if (archive.has("calendar.txt"))
    await processArchiveCsv(
      archive,
      "calendar.txt",
      ["service_id", "start_date", "end_date"],
      (get) => {
        services[serviceKey(get("service_id"))] = {
          start: get("start_date"),
          end: get("end_date"),
          days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
            .map((d) => (get(d) === "1" ? "1" : "0"))
            .join(""),
          exceptions: {},
        };
      },
    );
  if (archive.has("calendar_dates.txt"))
    await processArchiveCsv(
      archive,
      "calendar_dates.txt",
      ["service_id", "date", "exception_type"],
      (get) => {
        const key = serviceKey(get("service_id")),
          type = Number(get("exception_type"));
        if (type !== 1 && type !== 2)
          throw new GtfsArchiveError({ reason: "Invalid calendar exception" });
        const old = services[key] ?? { days: "0000000", exceptions: {} };
        services[key] = {
          ...old,
          exceptions: { ...old.exceptions, [get("date")]: type },
        };
      },
    );
  return services;
}

/** The raw route ids behind each topology id that differs from them, since schedules stay raw. */
export async function compileRouteAliases(
  bytes: readonly Uint8Array[],
  identities: readonly FeedIdentity[] | undefined,
  routeIdField: GtfsProjectionConfig["routeIdField"],
  published: ReadonlySet<string>,
): Promise<Record<string, string[]>> {
  const aliases = new Map<string, Set<string>>();
  for (const [source, buffer] of bytes.entries())
    await processArchiveCsv(
      readGtfsArchive(buffer, identities?.[source]),
      "routes.txt",
      ["route_id"],
      (get) => {
        const rawId = get("route_id"),
          id = gtfsTopologyRouteId(get, routeIdField);
        if (id !== rawId && published.has(rawId))
          aliases.set(id, (aliases.get(id) ?? new Set()).add(rawId));
      },
    );
  return Object.fromEntries(
    [...aliases].sort(([a], [b]) => a.localeCompare(b)).map(([id, raw]) => [id, [...raw].sort()]),
  );
}

/** Compiles calendar variants without putting stop_times in a database. */
export async function compileGtfsSchedules(
  bytes: readonly Uint8Array[],
  identities?: readonly FeedIdentity[],
  scope?: GtfsRouteScope,
): Promise<ReadonlyMap<string, CompiledRoute>> {
  const inScope = scope && gtfsRouteScope(scope);
  const routes = new Map<
    string,
    {
      services: Record<string, ServiceCalendar>;
      trips: Record<string, ScheduleVariant[]>;
    }
  >();
  for (const [source, buffer] of bytes.entries()) {
    const archive = readGtfsArchive(buffer, identities?.[source]);
    const serviceKey = (id: string) => `${source}:${id}`;
    const services = await readServiceCalendars(archive, serviceKey);
    const scoped = new Set<string>();
    if (inScope)
      await processArchiveCsv(archive, "routes.txt", ["route_id", "route_type"], (get) => {
        if (inScope(get)) scoped.add(get("route_id"));
      });
    const trips = new Map<
      string,
      {
        route: string;
        variant: {
          service: string;
          calls: ScheduleVariant["calls"][number][];
          frequencies: ScheduleVariant["frequencies"][number][];
        };
      }
    >();
    await processArchiveCsv(archive, "trips.txt", ["trip_id", "route_id", "service_id"], (get) => {
      const id = get("trip_id"),
        route = get("route_id"),
        service = serviceKey(get("service_id"));
      if (inScope && !scoped.has(route)) return;
      if (trips.has(id))
        throw new GtfsArchiveError({ reason: "Duplicate trip identity within static board" });
      if (!services[service]) return;
      trips.set(id, {
        route,
        variant: { service, calls: [], frequencies: [] },
      });
    });
    await processArchiveCsv(
      archive,
      "stop_times.txt",
      ["trip_id", "stop_id", "stop_sequence", "arrival_time", "departure_time"],
      (get) => {
        const trip = trips.get(get("trip_id"));
        if (!trip) return;
        trip.variant.calls.push([
          Number(get("stop_sequence")),
          get("stop_id"),
          gtfsSeconds(get("arrival_time")) ?? null,
          gtfsSeconds(get("departure_time")) ?? null,
          get("pickup_type") !== "1",
        ]);
      },
    );
    if (archive.has("frequencies.txt"))
      await processArchiveCsv(
        archive,
        "frequencies.txt",
        ["trip_id", "start_time", "end_time", "headway_secs"],
        (get) => {
          const trip = trips.get(get("trip_id"));
          if (!trip) return;
          const start = gtfsSeconds(get("start_time")),
            end = gtfsSeconds(get("end_time")),
            headway = Number(get("headway_secs"));
          if (
            start === undefined ||
            end === undefined ||
            !Number.isSafeInteger(headway) ||
            headway <= 0
          )
            throw new GtfsArchiveError({ reason: "Invalid frequency window" });
          trip.variant.frequencies.push([start, end, headway, get("exact_times") === "1"]);
        },
      );
    for (const [id, { route, variant }] of trips) {
      variant.calls.sort((a, b) => a[0] - b[0]);
      const target = routes.get(route) ?? {
        services: Object.create(null),
        trips: Object.create(null),
      };
      target.services[variant.service] = services[variant.service];
      (target.trips[id] ??= []).push(variant);
      routes.set(route, target);
    }
  }
  return new Map([...routes].sort(([a], [b]) => a.localeCompare(b)));
}

/** Days an ended calendar is kept, covering local dates behind UTC and trips running past midnight. */
const ENDED_SERVICE_MARGIN_MS = 2 * 86400000;

/** Drops trips that can no longer run. A wholly ended board stays, so its expiry is still reported. */
export function pruneEndedService(
  compiled: ReadonlyMap<string, CompiledRoute>,
  now: number,
): ReadonlyMap<string, CompiledRoute> {
  const cutoff = dateId(new Date(now - ENDED_SERVICE_MARGIN_MS));
  const current = new Map<string, CompiledRoute>();
  for (const [route, { services, trips }] of compiled) {
    const live = new Set(
      Object.keys(services).filter(
        (id) => (publishedServiceDates([services[id]!])?.to ?? "") >= cutoff,
      ),
    );
    const kept = Object.entries(trips).flatMap(([id, variants]) => {
      const running = variants.filter((variant) => live.has(variant.service));
      return running.length ? [[id, running] as const] : [];
    });
    if (!kept.length) continue;
    const used = new Set(kept.flatMap(([, variants]) => variants.map((v) => v.service)));
    current.set(route, {
      services: Object.fromEntries([...used].map((id) => [id, services[id]!])),
      trips: Object.fromEntries(kept),
    });
  }
  return current.size ? current : compiled;
}
