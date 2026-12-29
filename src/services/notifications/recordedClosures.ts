import type { AgencyManifest, AgencySnapshot, AlertSource } from "~/agencies/types";
import {
  agencyDate,
  isRecordedClosure,
  manifestClosures,
  recordedClosureIdentity,
} from "~/domain/alerts/manifestClosures";
import { readsPartly } from "~/domain/alerts/listedOutages";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { UiLocale } from "~/domain/locale";

/** Whether an agency's closed days push by their date: it records some, or reads a partial source. */
const pushesClosedDays = (manifest: AgencyManifest, sources: readonly AlertSource[] = []) =>
  manifest.alertInterpretation?.statedClosures !== undefined || sources.some(readsPartly);

/**
 * What push evaluation reads for an agency whose closed days push by their date. The clock ends
 * them, so a failed read is still evaluated, and nothing else pushes from it.
 */
export function recordedClosureSnapshot(
  manifest: AgencyManifest,
  snapshot: AgencySnapshot | undefined,
  now: number,
  sources?: readonly AlertSource[],
  /** The riders' language, for when nothing was read; the agency's own by default. */
  locale?: UiLocale,
): AgencySnapshot | undefined {
  if (!pushesClosedDays(manifest, sources)) return snapshot;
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
      { agencyId: manifest.id, now, manifest, locale, feedIsStale: true },
    );
  const recorded = manifest.alertInterpretation?.statedClosures ?? [];
  const isRecorded = (value: string) => recorded.some(({ date }) => value.startsWith(date));
  return {
    ...read,
    freshness: "stale",
    partialRead: true,
    partialCoverage: undefined,
    alerts: read.alerts.map((alert) => ({
      ...alert,
      partialSourceOnly: true,
      // A complete source's own notices wait for a read that can push them.
      incidentIdentity:
        !alert.partialSourceOnly &&
        isRecordedClosure(alert) &&
        !isRecorded(alert.incidentIdentity!.value)
          ? undefined
          : alert.incidentIdentity,
    })),
  };
}

/** Today at an agency whose closed days push by their date, as the clock alone ends them. */
export const closedDayClock = (
  manifest: AgencyManifest,
  now: number,
  sources?: readonly AlertSource[],
) => (pushesClosedDays(manifest, sources) ? agencyDate(now, manifest.timezone) : undefined);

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
