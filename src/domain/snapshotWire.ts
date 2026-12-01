import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";

/**
 * Merged source IDs, severe copies, unresolved trips and rule raises only steer pushes, so
 * they never leave the server.
 */
export function toClientAlert({
  mergedAlertIds: _ids,
  severeCopies: _copies,
  unresolvedTrips: _trips,
  raisedFrom: _raised,
  ...alert
}: AgencyAlert): AgencyAlert {
  return alert;
}

/**
 * An open page keeps the schema it was built with, which rejects unknown alert
 * keys, so copy scopes travel beside the alerts in a key it drops instead.
 */
export function toWireSnapshot(snapshot: AgencySnapshot): AgencySnapshot {
  const copyStationScopes = snapshot.alerts.flatMap(({ id, copyStationScopes: scopes }) =>
    scopes ? [{ alertId: id, scopes }] : [],
  );
  const hasServerFields = snapshot.alerts.some(
    (alert) =>
      alert.mergedAlertIds || alert.severeCopies || alert.unresolvedTrips || alert.raisedFrom,
  );
  if (copyStationScopes.length === 0 && !hasServerFields) return snapshot;
  return {
    ...snapshot,
    alerts: snapshot.alerts.map(({ copyStationScopes: _scopes, ...alert }) => toClientAlert(alert)),
    ...(copyStationScopes.length > 0 ? { copyStationScopes } : {}),
  };
}

export function fromWireSnapshot({
  copyStationScopes,
  ...snapshot
}: AgencySnapshot): AgencySnapshot {
  if (!copyStationScopes) return snapshot;
  const byAlert = new Map<string, NonNullable<AgencyAlert["copyStationScopes"]>>();
  for (const { alertId, scopes } of copyStationScopes)
    byAlert.set(alertId, [...(byAlert.get(alertId) ?? []), ...scopes]);
  return {
    ...snapshot,
    alerts: snapshot.alerts.map((alert) => {
      const scopes = byAlert.get(alert.id);
      return scopes ? { ...alert, copyStationScopes: scopes } : alert;
    }),
  };
}
