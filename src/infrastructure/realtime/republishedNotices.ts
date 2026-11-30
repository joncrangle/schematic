import type { AlertKind } from "~/agencies/types";
import { SEVERITY_RANK, type Severity } from "~/domain/severity";
import type { GenericAlert } from "./gtfsRealtimeDecoder";

interface Impact {
  readonly kind: AlertKind;
  readonly severity: Severity;
}

/** A copy may stand in for a notice only if it is stronger, or states the same impact. */
const keepsImpact = (copy: Impact, notice: Impact) =>
  SEVERITY_RANK[copy.severity] > SEVERITY_RANK[notice.severity] ||
  (copy.severity === notice.severity && copy.kind === notice.kind);

const isStopScoped = (alert: GenericAlert) =>
  alert.stopScoped === true ||
  (alert.affectedStations?.length ?? 0) > 0 ||
  (alert.targets ?? []).some((target) => target.stopId !== undefined);

const wording = (alert: GenericAlert) =>
  (alert.description ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
const minute = (time: number | undefined) =>
  time === undefined ? undefined : Math.floor(time / 60_000);

/**
 * Drops page notices another source already states with the same wording and period
 * for every listed route. The other copy keeps its structured effect and scope;
 * any difference, a trip-only copy or a weaker impact leaves both. Each copy that
 * replaces a notice is reported with it.
 */
export function omitRepublishedNotices(
  notices: readonly GenericAlert[],
  others: readonly GenericAlert[],
  impactOf: (alert: GenericAlert) => Impact,
  openEndedEndTimestamp?: number,
  onReplaced?: (notice: GenericAlert, copy: GenericAlert) => void,
): GenericAlert[] {
  return notices.filter((notice) => {
    const text = wording(notice);
    if (!text || notice.startsAt <= 0 || !notice.routeIds?.length) return true;
    // A stop-scoped copy would cap a severe route notice's line status, so keep the notice.
    const severe = impactOf(notice).severity === "severe";
    const copies = others.filter(
      (other) =>
        !other.tripScoped &&
        // A partial-source copy cannot replace a notice that may push.
        (notice.partialSourceOnly || !other.partialSourceOnly) &&
        !(severe && isStopScoped(other)) &&
        wording(other) === text &&
        minute(other.startsAt) === minute(notice.startsAt) &&
        (other.activePeriods?.length ?? 0) <= 1 &&
        (notice.endsAt === undefined
          ? other.endsAt === undefined || other.endsAt === openEndedEndTimestamp
          : minute(other.endsAt) === minute(notice.endsAt)) &&
        keepsImpact(impactOf(other), impactOf(notice)),
    );
    const replaced = notice.routeIds.every((route) =>
      copies.some((copy) => copy.routeIds?.includes(route)),
    );
    if (replaced) {
      for (const copy of copies) {
        if (copy.routeIds?.some((route) => notice.routeIds?.includes(route)))
          onReplaced?.(notice, copy);
      }
    }
    return !replaced;
  });
}
