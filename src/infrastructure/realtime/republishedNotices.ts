import type { AlertKind } from "~/agencies/types";
import { PLACEHOLDER_ALERT_TITLE } from "~/domain/alerts/placeholderTitle";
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
/** The whole notice, without the page's link and time stamp or a title its text repeats. */
const statement = (alert: GenericAlert) => {
  const body = wording(alert)
    .replace(/\s*\[details\]\([^)]*\)$/u, "")
    .replace(/^updated: [a-z]{3} \d{1,2} \d{4} @ \d{1,2}:\d{2} [ap]m /u, "");
  if (alert.title === PLACEHOLDER_ALERT_TITLE) return body;
  const title = alert.title
    .replace(/\s+/gu, " ")
    .replace(/(?:\.\.\.|…)$/u, "")
    .trim()
    .toLowerCase();
  return body.startsWith(title) ? body : `${title} ${body}`.trim();
};
const minute = (time: number | undefined) =>
  time === undefined ? undefined : Math.floor(time / 60_000);

/**
 * The copy of a page notice that gives no time or routes. The copy must be in force now, and one
 * that selects routes reaches fewer riders, so it only stands in for plain information.
 */
function untimedCopies(
  notice: GenericAlert,
  others: readonly GenericAlert[],
  impactOf: (alert: GenericAlert) => Impact,
  now: number,
): GenericAlert[] {
  const impact = impactOf(notice);
  if (impact.severity === "severe") return [];
  const text = statement(notice);
  return others.filter(
    (other) =>
      !other.tripScoped &&
      (notice.partialSourceOnly || !other.partialSourceOnly) &&
      (impact.severity === "normal" || (!other.routeIds?.length && !isStopScoped(other))) &&
      other.startsAt <= now &&
      (other.endsAt === undefined || other.endsAt > now) &&
      (other.activePeriods?.length ?? 0) <= 1 &&
      statement(other) === text &&
      keepsImpact(impactOf(other), impact),
  );
}

/**
 * Drops page notices another source already states with the same wording and period
 * for every listed route, or with the same words where the page gives neither. The other
 * copy keeps its structured effect and scope; any difference, a trip-only copy or a weaker
 * impact leaves both. Each copy that replaces a notice is reported with it.
 */
export function omitRepublishedNotices(
  notices: readonly GenericAlert[],
  others: readonly GenericAlert[],
  impactOf: (alert: GenericAlert) => Impact,
  now: number,
  openEndedEndTimestamp?: number,
  onReplaced?: (notice: GenericAlert, copy: GenericAlert) => void,
): GenericAlert[] {
  return notices.filter((notice) => {
    if (notice.startsAt <= 0 && notice.endsAt === undefined && !notice.routeIds?.length) {
      if (isStopScoped(notice)) return true;
      const copies = untimedCopies(notice, others, impactOf, now);
      for (const copy of copies) onReplaced?.(notice, copy);
      return copies.length === 0;
    }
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
