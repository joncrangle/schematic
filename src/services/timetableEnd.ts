import "server-only";
import stationData from "~/generated/station-data.json";
import { calendarHasEnded } from "~/infrastructure/gtfs/serviceExpiry";

const agencies = stationData.agencies as Readonly<
  Record<string, { readonly lastServiceDate?: string }>
>;

/**
 * Whether the agency's stored timetable is over, so an empty live board can't be told from an
 * operator who loaded no timetable. Bundled, because D1 would cost a read for every empty board.
 */
export function timetableEndCheck(
  { id, timezone = "UTC" }: { readonly id: string; readonly timezone?: string },
  now: () => number = Date.now,
): () => boolean {
  return () => calendarHasEnded(agencies[id]?.lastServiceDate, now(), timezone);
}
