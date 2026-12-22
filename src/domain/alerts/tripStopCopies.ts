import type { GenericAlert } from "~/agencies/types";
import { ROUTE_LOSS_TRIP_COUNT } from "~/domain/alerts/routeLossTrips";
import { normalizedNoticeText } from "~/domain/alerts/noticeText";
import { PLACEHOLDER_ALERT_TITLE } from "~/domain/alerts/placeholderTitle";
import { stableAlertFallbackId } from "~/domain/alerts/stableAlertId";
import { SEVERITY_RANK, type Severity } from "~/domain/severity";

export interface TripStopCopyOptions {
  /** The severity an alert's own evidence supports. */
  readonly severityOf: (alert: GenericAlert) => Severity;
  /** Stops of a known station, the only ones that can change what a notice rates. */
  readonly stationStopIds: ReadonlySet<string>;
}

/** The contents of a notice about trips at stops, without its ID, stops or read time. */
function sharedContent(alert: GenericAlert) {
  const {
    id: _id,
    copyIds: _copyIds,
    updatedAt: _updatedAt,
    affectedStations: _affectedStations,
    targets,
    tripIds,
    ...content
  } = alert;
  const targetsWithoutStops = (targets ?? []).map(
    ({ stopId: _stopId, stopCode: _stopCode, ...target }) => JSON.stringify(target),
  );
  return {
    ...content,
    tripIds: [...new Set(tripIds)].sort(),
    targets: [...new Set(targetsWithoutStops)].sort(),
  };
}

/** One ID for every stop's copy, whichever copies a read lists and in whichever language. */
function sharedId(alert: GenericAlert): string {
  const { title, description, startsAt, endsAt, ...content } = sharedContent(alert);
  // A notice publishing no start takes the read time, which changes on every read.
  const isStartPublished = startsAt !== alert.updatedAt;
  return stableAlertFallbackId("trip-notice", "", {
    ...content,
    ...(alert.activePeriods ? {} : { startsAt: isStartPublished ? startsAt : undefined, endsAt }),
    ...(alert.sourceTranslations?.length ? {} : { title, description }),
  });
}

const tripSetKey = (alert: GenericAlert) => JSON.stringify([...new Set(alert.tripIds)].sort());

const statesText = (alert: GenericAlert) =>
  Boolean(alert.description) ||
  normalizedNoticeText(alert.title) !== normalizedNoticeText(PLACEHOLDER_ALERT_TITLE);

/** Names stops of too few trips to ever be severe, so no push can depend on its ID or stops. */
function isTripStopNotice(alert: GenericAlert): boolean {
  const stops = new Set(alert.affectedStations);
  const trips = new Set(alert.tripIds).size;
  return (
    alert.tripScoped === true &&
    !alert.agencyWide &&
    trips > 0 &&
    trips < ROUTE_LOSS_TRIP_COUNT &&
    stops.size > 0 &&
    // Stops without targets could read as the two ends of a span.
    !alert.fromStationId &&
    !alert.toStationId &&
    alert.targets !== undefined &&
    alert.targets.every((target) => target.stopId !== undefined && stops.has(target.stopId)) &&
    new Set(alert.targets.map((target) => target.stopId)).size === stops.size
  );
}

/**
 * Lists a notice about one or two trips once, with every stop, when its publisher repeats
 * it per stop. Copies fold only when everything but their ID and stops is equal. Such a
 * notice never pushes, but a row sent while one of its IDs was severe must stay held, so
 * the shared ID holds across reads and `copyIds` keeps every published one.
 */
export function foldTripStopCopies(
  alerts: readonly GenericAlert[],
  { severityOf, stationStopIds }: TripStopCopyOptions,
): readonly GenericAlert[] {
  const published = new Map<string, number>();
  // A wider or text-free notice about the same trips still pairs with each stop's own copy.
  const pairedTrips = new Set<string>();
  for (const alert of alerts) {
    published.set(alert.id, (published.get(alert.id) ?? 0) + 1);
    if (alert.tripIds?.length && (!alert.tripScoped || alert.agencyWide || !statesText(alert)))
      pairedTrips.add(tripSetKey(alert));
  }
  const groups = new Map<string, [GenericAlert, ...GenericAlert[]]>();
  const listed: (GenericAlert | [GenericAlert, ...GenericAlert[]])[] = [];
  for (const alert of alerts) {
    if (
      !isTripStopNotice(alert) ||
      // Copies sharing an ID are merged by it later.
      published.get(alert.id)! > 1 ||
      pairedTrips.has(tripSetKey(alert))
    ) {
      listed.push(alert);
      continue;
    }
    const key = JSON.stringify(sharedContent(alert));
    const group = groups.get(key);
    if (group) {
      group.push(alert);
    } else {
      const started: [GenericAlert, ...GenericAlert[]] = [alert];
      groups.set(key, started);
      listed.push(started);
    }
  }
  if (groups.size === 0) return alerts;
  return listed.flatMap((entry) => {
    if (!isGroup(entry)) return [entry];
    const folded = foldGroup(entry);
    // One platform can rate worse than all of a station's, so such copies stay apart.
    const rank = SEVERITY_RANK[severityOf(folded)];
    const isMilder = entry.some(
      (copy) =>
        copy.affectedStations?.some((stop) => stationStopIds.has(stop)) &&
        SEVERITY_RANK[severityOf(copy)] > rank,
    );
    return isMilder ? entry : [folded];
  });
}

const isGroup = (
  entry: GenericAlert | [GenericAlert, ...GenericAlert[]],
): entry is [GenericAlert, ...GenericAlert[]] => Array.isArray(entry);

function foldGroup(copies: readonly [GenericAlert, ...GenericAlert[]]): GenericAlert {
  const targets = new Map(
    copies.flatMap((copy) =>
      (copy.targets ?? []).map((target) => [JSON.stringify(target), target] as const),
    ),
  );
  return {
    ...copies[0],
    id: sharedId(copies[0]),
    copyIds: copies.map((copy) => copy.id),
    affectedStations: [...new Set(copies.flatMap((copy) => copy.affectedStations ?? []))],
    targets: [...targets.values()],
    updatedAt: Math.max(...copies.map((copy) => copy.updatedAt)),
  };
}
