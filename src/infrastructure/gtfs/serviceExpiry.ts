import { logger } from "~/infrastructure/logging/logger";
import { processArchiveCsv, readGtfsArchive } from "./archive";
import type { GtfsProjectionConfig } from "./config";
import { gtfsRouteScope } from "./routeScope";
import { dateId, publishedServiceDates, serviceDate } from "./schedules/artifacts";
import { readServiceCalendars } from "./schedules/compile";

const WARNING_DAYS = 14;
const DAY_MS = 86_400_000;

export function serviceExpiry(last: string | undefined, now: number) {
  const end = last ? serviceDate(last) : undefined;
  if (!end) return undefined;
  const today = serviceDate(dateId(new Date(now)))!;
  const daysLeft = Math.round((end.getTime() - today.getTime()) / DAY_MS);
  if (daysLeft > WARNING_DAYS) return undefined;
  return {
    message: daysLeft < 0 ? "Static GTFS calendar has ended" : "Static GTFS calendar ends soon",
    lastServiceDate: end.toISOString().slice(0, 10),
    daysLeft,
  };
}

/** First and last dates any of the agency's own trips is scheduled, across all its archives. */
export async function serviceWindow(
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
): Promise<{ readonly from: string; readonly to: string } | undefined> {
  const inScope = gtfsRouteScope(config);
  let window: { from: string; to: string } | undefined;
  for (const [source, bytes] of archives.entries()) {
    const archive = readGtfsArchive(bytes, config.feedIdentities?.[source]);
    if (!archive.has("calendar.txt") && !archive.has("calendar_dates.txt")) continue;
    const calendars = await readServiceCalendars(archive, (id) => id);
    const routes = new Set<string>();
    await processArchiveCsv(archive, "routes.txt", ["route_id", "route_type"], (get) => {
      if (inScope(get)) routes.add(get("route_id"));
    });
    const services = new Set<string>();
    await processArchiveCsv(archive, "trips.txt", ["route_id", "service_id"], (get) => {
      if (routes.has(get("route_id"))) services.add(get("service_id"));
    });
    const dates = publishedServiceDates(
      [...services].flatMap((id) => (calendars[id] ? [calendars[id]] : [])),
    );
    if (!dates) continue;
    window = {
      from: !window || dates.from < window.from ? dates.from : window.from,
      to: !window || dates.to > window.to ? dates.to : window.to,
    };
  }
  return window;
}

/** Last date any of the agency's own trips is scheduled, across all its archives. */
export async function lastServiceDate(
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
): Promise<string | undefined> {
  return (await serviceWindow(archives, config))?.to;
}

/** The agency's current service date, YYYYMMDD, in its own time zone. */
export function localServiceDate(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}${part("month")}${part("day")}`;
}

/** Overnight trips belong to the previous service day until 03:00 local time. */
const SERVICE_DAY_CUTOFF_MS = 3 * 60 * 60_000;

/** The YYYYMMDD service day now falls in, in the agency's time zone. */
export function currentServiceDay(now: number, timeZone: string): string {
  return localServiceDate(now - SERVICE_DAY_CUTOFF_MS, timeZone);
}

/** Whether a calendar's last service day is over. An unknown last day never is. */
export function calendarHasEnded(last: string | undefined, now: number, timeZone: string): boolean {
  const end = last ? serviceDate(last) : undefined;
  // No time zone is past that service day at noon UTC, so a current calendar skips the formatter.
  return end !== undefined && now > end.getTime() && currentServiceDay(now, timeZone) > last!;
}

/** Warning only: a lapsed calendar must never fail the refresh that could replace it. */
export async function warnOnServiceExpiry(
  archives: readonly Uint8Array[],
  config: GtfsProjectionConfig,
  now: number,
  log: Pick<typeof logger, "warn"> = logger,
): Promise<void> {
  try {
    const expiry = serviceExpiry(await lastServiceDate(archives, config), now);
    if (!expiry) return;
    const { message, ...details } = expiry;
    log.warn(message, { agencyId: config.id, ...details });
  } catch {
    log.warn("Static GTFS calendar could not be checked for expiry", { agencyId: config.id });
  }
}

/** The same warnings from the service dates recorded with published schedule assets. */
export function scheduleExpiryWarnings(
  agencies: Readonly<Record<string, { readonly serviceDates: { readonly to: string } }>>,
  now: number,
): string[] {
  return Object.entries(agencies).flatMap(([agencyId, { serviceDates }]) => {
    const expiry = serviceExpiry(serviceDates.to, now);
    return expiry
      ? [
          `${expiry.message} (agency ${agencyId}, last service date ${expiry.lastServiceDate}, ${expiry.daysLeft} days left)`,
        ]
      : [];
  });
}
