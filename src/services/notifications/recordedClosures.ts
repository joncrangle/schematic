import type { AgencyManifest, AgencySnapshot } from "~/agencies/types";
import { manifestClosures, recordedClosureIdentity } from "~/domain/alerts/manifestClosures";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

/**
 * What push evaluation reads for an agency whose manifest records closures. Their start and end
 * come from the clock, so a failed read still evaluates them, and nothing else pushes from it.
 */
export function recordedClosureSnapshot(
  manifest: AgencyManifest,
  snapshot: AgencySnapshot | undefined,
  now: number,
): AgencySnapshot | undefined {
  if (!manifest.alertInterpretation?.statedClosures) return snapshot;
  if (snapshot && (snapshot.freshness === "live" || snapshot.partialRead)) return snapshot;
  const read =
    snapshot ??
    interpretSnapshot(
      {
        header: { version: "recorded", timestamp: now },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [],
      },
      { agencyId: manifest.id, now, manifest, feedIsStale: true },
    );
  return {
    ...read,
    freshness: "stale",
    partialRead: true,
    partialCoverage: undefined,
    alerts: read.alerts.map((alert) => ({ ...alert, partialSourceOnly: true })),
  };
}

/** The recorded closures whose day is over, as identities the evaluator keys its rows by. */
export function endedClosureIdentities(manifest: AgencyManifest, now: number) {
  const recorded = manifest.alertInterpretation?.statedClosures;
  const ahead = new Set(
    manifestClosures(recorded, manifest.timezone, now).map(
      ({ alert }) => alert.incidentIdentity?.value,
    ),
  );
  return (recorded ?? [])
    .map(({ date, routeIds }) => recordedClosureIdentity(date, routeIds))
    .filter(({ value }) => !ahead.has(value));
}
