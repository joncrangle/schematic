import type { AgencyAlert, GenericAlert } from "~/agencies/types";
import {
  resolveAgencyStationReference,
  type StationReferenceResolutionOptions,
} from "~/domain/stationAlerts";

/** Whether an operator's equipment list states this outage, rather than a notice's wording. */
export const isListedOutage = (alert: Pick<GenericAlert, "equipmentOutages">): boolean =>
  alert.equipmentOutages !== undefined;

/**
 * A listed outage is a station's accessibility notice and nothing more. Its wording is never
 * read, because "to New Carrollton" or "no access to station" would widen or worsen it.
 */
export function listedOutageAlert(
  alert: GenericAlert,
  now: number,
  options: StationReferenceResolutionOptions,
): AgencyAlert {
  const [outage] = alert.equipmentOutages ?? [];
  const published = outage?.location ?? "";
  const stations = [
    ...new Map(
      (alert.targets ?? [])
        .flatMap(({ stopId }) => {
          const station = resolveAgencyStationReference(stopId, options);
          // An ID the station index lacks says nothing to a rider, so the name stands for it.
          return station && (station.stationId || station.stationName !== stopId) ? [station] : [];
        })
        .map((station) => [station.stationId ?? station.stationName, station] as const),
    ).values(),
  ];
  const named = resolveAgencyStationReference(published, options);
  const places = stations.length > 0 ? stations : named ? [named] : [];
  // The operator can leave a station's name out while still giving its code.
  const prefix = published || !places[0] ? "" : `${places[0].stationName}: `;
  return {
    id: alert.id,
    kind: "accessibility",
    severity: "normal",
    lifecycle: "active",
    scope: places.length > 0 ? "station" : "network",
    targets: places.length > 0 ? places.map((station) => ({ station })) : undefined,
    equipmentOutages: alert.equipmentOutages?.map((unit) => ({
      ...unit,
      location: unit.location || (places[0]?.stationName ?? ""),
      rawText: `${prefix}${unit.rawText}`,
    })),
    title: `${prefix}${alert.title}`,
    description: alert.description,
    // A listed unit is out now, whatever its record says.
    startsAt: Math.min(alert.startsAt, now),
    updatedAt: alert.updatedAt,
    partialSourceOnly: alert.partialSourceOnly,
  };
}

/** Whether a listed outage's station is missing from the station index. */
export const isUnplacedOutage = (alert: AgencyAlert): boolean =>
  !alert.targets?.some(({ station }) => station?.stationId);
