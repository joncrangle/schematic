import type { RealtimeFeedConfig } from "~/agencies/types";
import { nearestInstant } from "./boardClock";
import type { BoardEstimate, BoardNames, StopBoardOptions } from "./stopBoards";
import { stripHtml } from "./stripHtml";
import { readVendorDocument } from "./vendorDocument";
import { readRows } from "./vendorRows";

type Feed = Extract<RealtimeFeedConfig, { kind: "arrival_pages" }>;

const MINUTE = 60_000;
/** The page restates its times every two minutes, so an older one has stopped updating. */
const MAX_AGE_MS = 5 * MINUTE;
/** How far past its minute a bus still listed is due now, not a leftover row. */
const DUE_MS = 2 * MINUTE;
const CLOCK = /^(\d{1,2}):(\d{2}) ([AP])M$/u;

function instantOf(clock: string, timeZone: string, near: number): number {
  const [, hour, minute, half] = CLOCK.exec(clock) ?? [];
  if (!hour) throw new Error("Unreadable bus listing time");
  const seconds = (Number(hour) % 12) * 3600 + Number(minute) * 60 + (half === "P" ? 43_200 : 0);
  return nearestInstant(seconds, timeZone, near);
}

/** When a tracked bus is due, or nothing for one that has left. */
function dueAt(text: string, feed: Feed, observedAt: number, now: number): number | undefined {
  if (/^departed$/iu.test(text)) return undefined;
  const soonest = now + (feed.pollIntervalSeconds ?? 30) * 1000;
  if (/^(?:arriving|departing)(?: now)?$/iu.test(text)) return soonest;
  const minutes = /^arriving in (\d{1,3}) minutes?$/iu.exec(text)?.[1];
  if (minutes) return Math.max(soonest, observedAt + Number(minutes) * MINUTE);
  const due = instantOf(text, feed.timeZone, now);
  return now - due < DUE_MS ? Math.max(soonest, due) : due;
}

/** One page of upcoming buses at a stop, which names a tracked bus but never its trip. */
export async function readBusListing(
  feed: Feed,
  options: StopBoardOptions,
  stopId: string,
  names: BoardNames,
): Promise<{ items: BoardEstimate[]; partial: boolean }> {
  const url = new URL(feed.url);
  url.searchParams.set("s", stopId);
  const page = String(
    await readVendorDocument(options, url.href, {
      interval: feed.pollIntervalSeconds,
      text: true,
    }),
  );
  if (/<h2\b[^>]*>[^<]*\(Stop: ([^)<]+)\)\s*<\/h2>/u.exec(page)?.[1] !== stopId)
    throw new Error("Bus listing names another stop");
  const now = (options.now ?? Date.now)();
  const clock = /last update: <span id="t">([^<]*)</u.exec(page)?.[1]?.trim() ?? "";
  const observedAt = instantOf(clock, feed.timeZone, now);
  if (Math.abs(now - observedAt) > MAX_AGE_MS) throw new Error("Bus listing is out of date");
  const [, listing] = /<div id="listing">([\s\S]*?)<\/div>/u.exec(page) ?? [];
  if (!listing) throw new Error("Bus listing has no departures list");
  if (/no arrivals scheduled/iu.test(listing)) return { items: [], partial: false };
  const rows = listing.split(/<li\b/u).slice(1);
  if (!rows.length) throw new Error("Bus listing has no departures list");
  return readRows(rows, (row): BoardEstimate | undefined => {
    const [, link = "", title = "", detail = ""] =
      /<a href='([^']*)'><b>([\s\S]*?)<\/b><br><i>([\s\S]*?)<\/i><\/a>/u.exec(row) ?? [];
    const lastLine = stripHtml(detail.split("<br>").at(-1)!).trim();
    // Without a bus number, the time is the timetable's own.
    if (/^scheduled\b/iu.test(lastLine)) return undefined;
    const [, vehicleId, text] = /^Bus (\S+) · (.+)$/u.exec(lastLine) ?? [];
    const label = new URL(link.replaceAll("&amp;", "&"), url).searchParams.get("r")?.trim();
    if (!vehicleId || !text || !label) throw new Error("Unreadable bus listing row");
    const routeIds = names.routesByShortName?.get(label);
    if (!routeIds?.length) throw new Error("Bus listing names an unknown route");
    const predicted = dueAt(text, feed, observedAt, now);
    if (predicted === undefined) return undefined;
    const sign = stripHtml(title).replace(/\s+/gu, " ").trim();
    const destination = sign.startsWith(`${label} `) ? sign.slice(label.length).trim() : sign;
    return { stopId, routeIds, predicted, vehicleId, destination: destination || undefined };
  });
}
