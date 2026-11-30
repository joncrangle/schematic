import type { GenericAlert } from "./gtfsRealtimeDecoder";

const wording = (alert: GenericAlert) =>
  (alert.description ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
const minute = (time: number | undefined) =>
  time === undefined ? undefined : Math.floor(time / 60_000);

/**
 * Drops page notices another source already states with the same wording and period
 * for every listed route. The other copy keeps its structured effect and scope;
 * any difference leaves both.
 */
export function omitRepublishedNotices(
  notices: readonly GenericAlert[],
  others: readonly GenericAlert[],
  openEndedEndTimestamp?: number,
): GenericAlert[] {
  return notices.filter((notice) => {
    const text = wording(notice);
    if (!text || notice.startsAt <= 0 || !notice.routeIds?.length) return true;
    const copies = others.filter(
      (other) =>
        wording(other) === text &&
        minute(other.startsAt) === minute(notice.startsAt) &&
        (other.activePeriods?.length ?? 0) <= 1 &&
        (notice.endsAt === undefined
          ? other.endsAt === undefined || other.endsAt === openEndedEndTimestamp
          : minute(other.endsAt) === minute(notice.endsAt)),
    );
    return !notice.routeIds.every((route) => copies.some((copy) => copy.routeIds?.includes(route)));
  });
}
