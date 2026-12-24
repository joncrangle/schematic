import type { RealtimeFeedConfig } from "~/agencies/types";
import type { RealtimeFetchOptions } from "~/domain/surface/realtimeSource";
import { nearestInstant } from "./boardClock";
import { readBusListing } from "./busListings";
import {
  createStopBoardRealtimeSource,
  fetchStopBoardArrivals,
  type BoardEstimate,
  type BoardNames,
  type StopBoardOptions,
  type StopBoardVendor,
} from "./stopBoards";
import { stripHtml } from "./stripHtml";
import { readVendorDocument } from "./vendorDocument";
import { readRows } from "./vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "arrival_pages" }>;

/** Far more rows than a stop has within the page's half hour, so a busy one is never cut short. */
const MAX_ROWS = 100;
const ROW_TITLE =
  /<tr\b[^>]*\btitle="Bus #([^"]*?) - TripId: (\S+) - [^"]*\bSchedTime: (\d{1,2}):(\d{2}) ([AP])M"/u;
const HALF_DAY_SECONDS = 43_200;
/** How far past its minute a bus still listed is due now, not a leftover row. */
const DUE_MS = 120_000;

const secondsOf = (hour: string, minute: string) =>
  (Number(hour) % 12) * 3600 + Number(minute) * 60;

function field(row: string, name: string): string {
  const [, value] = new RegExp(`id="[^"]*_${name}_\\d+"[^>]*>([^<]*)<`, "u").exec(row) ?? [];
  return stripHtml(value ?? "").trim();
}

async function readBoard(
  feed: Feed,
  options: StopBoardOptions,
  stopId: string,
  names: BoardNames,
): Promise<{ items: BoardEstimate[]; partial: boolean }> {
  const url = new URL(feed.url);
  url.searchParams.set("take", String(MAX_ROWS));
  url.searchParams.set("stopId", stopId);
  const page = String(
    await readVendorDocument(options, url.href, {
      interval: feed.pollIntervalSeconds,
      text: true,
    }),
  );
  const loaded = /<input\b[^>]*\bid="[^"]*_txtLoadedStopId"[^>]*\bvalue="([^"]*)"/u.exec(page)?.[1];
  if (loaded !== stopId) throw new Error("Arrival page names another stop");
  // Found by a field every row has, so one that reads differently fails instead of going missing.
  const rows = page.split("</tr>").filter((row) => row.includes("_lbArrivalTime_"));
  if (!rows.length) {
    if (page.includes("No current prediction")) return { items: [], partial: false };
    throw new Error("Arrival page has no departures list");
  }
  const now = (options.now ?? Date.now)();
  return readRows(rows, (row): BoardEstimate | undefined => {
    // A bus that isn't reporting is the timetable's own time, however it is numbered.
    if (row.includes('alt="Bus is not reporting')) return undefined;
    const [, bus, tripId, hour, minute, half] = ROW_TITLE.exec(row) ?? [];
    const [, dueHour, dueMinute] = /^(\d{1,2}):(\d{2})$/u.exec(field(row, "lbArrivalTime")) ?? [];
    if (!row.includes('alt="Bus is reporting') || !tripId || !dueHour)
      throw new Error("Unreadable arrival page row");
    const routeIds = names.routesByShortName?.get(field(row, "lbRoutheShortName"));
    if (!routeIds?.length) throw new Error("Arrival page names an unknown route");
    const scheduled = nearestInstant(
      secondsOf(hour!, minute!) + (half === "P" ? HALF_DAY_SECONDS : 0),
      feed.timeZone,
      now,
    );
    // The prediction omits AM or PM, so it takes the half of the day nearest its schedule.
    const due = secondsOf(dueHour, dueMinute!);
    const [predicted] = [due, due + HALF_DAY_SECONDS]
      .map((seconds) => nearestInstant(seconds, feed.timeZone, scheduled))
      .sort((a, b) => Math.abs(a - scheduled) - Math.abs(b - scheduled));
    return {
      stopId,
      routeIds,
      tripId,
      scheduled,
      // Times are whole minutes, so a bus stays due until a read stops listing it.
      predicted:
        now - predicted! < DUE_MS
          ? Math.max(predicted!, now + (feed.pollIntervalSeconds ?? 30) * 1000)
          : predicted!,
      vehicleId: /^\d+$/u.test(bus!) ? bus : undefined,
      destination: field(row, "lbTripHeadSign") || undefined,
    };
  });
}

const vendor = (feed: Feed, options: StopBoardOptions): StopBoardVendor => ({
  kind: feed.kind,
  readBoard: (stopId, _vendorStopId, names) =>
    (feed.layout === "bus-listing" ? readBusListing : readBoard)(feed, options, stopId, names),
});

export const fetchArrivalPages = (feed: Feed, options: StopBoardOptions & RealtimeFetchOptions) =>
  fetchStopBoardArrivals(vendor(feed, options), options);

export const createArrivalPagesRealtimeSource = ({
  feed,
  ...options
}: StopBoardOptions & { readonly feed: Feed }) =>
  createStopBoardRealtimeSource(vendor(feed, options), options);
