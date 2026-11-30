import type { AgencyAlert } from "~/agencies/types";

type NetworkAlertEvidence = Pick<AgencyAlert, "scope" | "severity" | "lifecycle"> & {
  readonly kind: string;
};

/** A current disruption with no route or stop to bound it, so it covers every line and route. */
export function isNetworkDisruption(alert: NetworkAlertEvidence): boolean {
  return (
    alert.scope === "network" &&
    alert.severity !== "normal" &&
    alert.lifecycle === "active" &&
    alert.kind !== "upcoming" &&
    alert.kind !== "accessibility"
  );
}

/** The severe form also reaches station cards and every favourite's push. */
export function isSevereNetworkDisruption(alert: NetworkAlertEvidence): boolean {
  return alert.severity === "severe" && isNetworkDisruption(alert);
}
