import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";

/**
 * Merged source IDs, severe copies, unresolved trips, unknown lines, rule raises, fixed routes, whole
 * modes, closed stops, closed days, shared wording and wording in other languages only steer pushes,
 * so they never leave the server.
 */
export function toClientAlert({
  mergedAlertIds: _ids,
  copyIds: _copyIds,
  severeCopies: _copies,
  unresolvedTrips: _trips,
  hasUnknownLines: _unknownLines,
  raisedFrom: _raised,
  routesFixed: _fixed,
  wholeModes: _wholeModes,
  leavesRoutesRunning: _leavesRoutesRunning,
  closedDay: _closedDay,
  sharedText: _sharedText,
  otherWordings: _otherWordings,
  ...alert
}: AgencyAlert): AgencyAlert {
  return alert;
}

/**
 * An open page keeps the schema it was built with, which rejects unknown alert
 * keys, so newer alert fields travel beside the alerts in keys it drops instead.
 */
export function toWireSnapshot(snapshot: AgencySnapshot): AgencySnapshot {
  const copyStationScopes = snapshot.alerts.flatMap(({ id, copyStationScopes: scopes }) =>
    scopes ? [{ alertId: id, scopes }] : [],
  );
  const wholeRouteIds = snapshot.alerts.flatMap(({ id, wholeRouteIds: routeIds }) =>
    routeIds ? [{ alertId: id, routeIds }] : [],
  );
  const stopClosureAlertIds = snapshot.alerts.flatMap(({ id, onlyClosesStop }) =>
    onlyClosesStop ? [id] : [],
  );
  const hasSideKeys =
    copyStationScopes.length > 0 || wholeRouteIds.length > 0 || stopClosureAlertIds.length > 0;
  const hasServerFields = snapshot.alerts.some(
    (alert) =>
      alert.mergedAlertIds ||
      alert.copyIds ||
      alert.severeCopies ||
      alert.unresolvedTrips ||
      alert.hasUnknownLines ||
      alert.raisedFrom ||
      alert.routesFixed ||
      alert.wholeModes ||
      alert.leavesRoutesRunning ||
      alert.closedDay ||
      alert.sharedText ||
      alert.otherWordings,
  );
  if (!hasSideKeys && !hasServerFields) return snapshot;
  return {
    ...snapshot,
    alerts: snapshot.alerts.map(
      ({ copyStationScopes: _scopes, wholeRouteIds: _routes, onlyClosesStop: _stop, ...alert }) =>
        toClientAlert(alert),
    ),
    ...(copyStationScopes.length > 0 ? { copyStationScopes } : {}),
    ...(wholeRouteIds.length > 0 ? { wholeRouteIds } : {}),
    ...(stopClosureAlertIds.length > 0 ? { stopClosureAlertIds } : {}),
  };
}

function valuesByAlert<Value>(
  entries: readonly { readonly alertId: string; readonly values: readonly Value[] }[],
): ReadonlyMap<string, readonly Value[]> {
  const byAlert = new Map<string, Value[]>();
  for (const { alertId, values } of entries)
    byAlert.set(alertId, [...(byAlert.get(alertId) ?? []), ...values]);
  return byAlert;
}

export function fromWireSnapshot({
  copyStationScopes,
  wholeRouteIds,
  stopClosureAlertIds,
  ...snapshot
}: AgencySnapshot): AgencySnapshot {
  if (!copyStationScopes && !wholeRouteIds && !stopClosureAlertIds) return snapshot;
  const scopesByAlert = valuesByAlert(
    (copyStationScopes ?? []).map(({ alertId, scopes }) => ({ alertId, values: scopes })),
  );
  const routesByAlert = valuesByAlert(
    (wholeRouteIds ?? []).map(({ alertId, routeIds }) => ({ alertId, values: routeIds })),
  );
  return {
    ...snapshot,
    alerts: snapshot.alerts.map((alert) => {
      const scopes = scopesByAlert.get(alert.id);
      const routeIds = routesByAlert.get(alert.id);
      const onlyClosesStop = stopClosureAlertIds?.includes(alert.id);
      return scopes || routeIds || onlyClosesStop
        ? {
            ...alert,
            ...(scopes ? { copyStationScopes: scopes } : {}),
            ...(routeIds ? { wholeRouteIds: routeIds } : {}),
            ...(onlyClosesStop ? { onlyClosesStop: true as const } : {}),
          }
        : alert;
    }),
  };
}
