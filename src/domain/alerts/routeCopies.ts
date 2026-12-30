import type { AgencyAlert } from "~/agencies/types";
import { stableAlertFallbackId } from "~/domain/alerts/stableAlertId";
import { toClientAlert } from "~/domain/snapshotWire";
import { alertDisplayStationReferences } from "~/domain/stationAlerts";

/** Whether a notice reaches whole routes alone, so another route's copy adds only that route. */
const reachesOnlyRoutes = (alert: AgencyAlert): boolean =>
  (alert.scope === "line" || alert.scope === "route") &&
  alertDisplayStationReferences(alert).length === 0 &&
  (alert.targets ?? []).every((target) =>
    Object.entries(target).every(([field, value]) => field === "routeId" || value === undefined),
  );

/** An elevator or escalator notice at a station, which reads the same whichever route lists it. */
const isStationEquipment = (alert: AgencyAlert): boolean =>
  alert.scope === "station" &&
  alert.severity === "normal" &&
  (alert.equipmentOutages?.length ?? 0) > 0 &&
  !alert.copyStationScopes?.length &&
  !alert.fromStation &&
  !alert.toStation &&
  (alert.targets ?? []).every((target) =>
    Object.entries(target).every(
      ([field, value]) => field === "routeId" || field === "station" || value === undefined,
    ),
  );

const isFoldable = (alert: AgencyAlert): boolean =>
  reachesOnlyRoutes(alert) || isStationEquipment(alert);

/**
 * Lists a notice once, with every route, when its publisher repeats it per route under a new ID.
 * Only for riders' screens: pushes follow each published copy.
 * It takes interpreted notices, because a stretch reaches each route's own stations; copies that
 * name a station stay apart, except elevator and escalator notices. The shared ID comes from the
 * wording, so it holds while routes join or leave.
 */
export function foldRouteCopies(alerts: readonly AgencyAlert[]): readonly AgencyAlert[] {
  const groups = new Map<unknown, [AgencyAlert, ...AgencyAlert[]]>();
  for (const alert of alerts) {
    const key = isFoldable(alert) ? JSON.stringify(sharedContent(alert)) : alert;
    const group = groups.get(key);
    if (group) group.push(alert);
    else groups.set(key, [alert]);
  }
  const notices = [...groups.values()];
  const wordings = new Map<string, number>();
  for (const [first] of notices)
    if (isFoldable(first)) wordings.set(wording(first), (wordings.get(wording(first)) ?? 0) + 1);
  return notices.map((copies) => {
    const [first] = copies;
    if (!isFoldable(first)) return first;
    const union = (field: "affectedLineIds" | "affectedRouteIds" | "wholeRouteIds") => {
      const ids = [...new Set(copies.flatMap((copy) => copy[field] ?? []))];
      return ids.length > 0 ? { [field]: ids } : {};
    };
    const targets = new Map(
      copies
        .flatMap((copy) => copy.targets ?? [])
        .map((target) => [JSON.stringify(target), target]),
    );
    // The same words for other routes at other times are another notice.
    const isShared = wordings.get(wording(first))! > 1;
    return {
      ...first,
      id: stableAlertFallbackId(
        "route-notice",
        "",
        isShared ? sharedContent(first) : wording(first),
      ),
      scope: copies.find(({ scope }) => scope === "line")?.scope ?? first.scope,
      ...union("affectedLineIds"),
      ...union("affectedRouteIds"),
      ...union("wholeRouteIds"),
      ...(targets.size > 0 ? { targets: [...targets.values()] } : {}),
      updatedAt: Math.max(...copies.map((copy) => copy.updatedAt)),
    };
  });
}

/** What copies of one notice have in common, leaving out what only pushes read. */
function sharedContent(alert: AgencyAlert) {
  const {
    id: _id,
    updatedAt: _updatedAt,
    scope: _scope,
    affectedLineIds: _lines,
    affectedRouteIds: _routes,
    wholeRouteIds: _wholeRoutes,
    targets: _targets,
    equipmentOutages,
    ...content
  } = toClientAlert(alert);
  // An outage takes its ID from the copy that lists it.
  return {
    ...content,
    equipmentOutages: equipmentOutages?.map(({ id: _outage, ...rest }) => rest),
  };
}

const wording = ({ title, description, kind }: AgencyAlert) =>
  JSON.stringify([title, description, kind]);
