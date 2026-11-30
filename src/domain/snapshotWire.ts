import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";

/**
 * An open page keeps the schema it was built with, which rejects unknown alert
 * keys, so copy scopes travel beside the alerts in a key it drops instead.
 */
export function toWireSnapshot(snapshot: AgencySnapshot): AgencySnapshot {
  const copyStationScopes = snapshot.alerts.flatMap(({ id, copyStationScopes: scopes }) =>
    scopes ? [{ alertId: id, scopes }] : [],
  );
  if (copyStationScopes.length === 0) return snapshot;
  return {
    ...snapshot,
    alerts: snapshot.alerts.map(({ copyStationScopes: _scopes, ...alert }) => alert),
    copyStationScopes,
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
