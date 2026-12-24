import type { AgencyAlert, AlertSource, GenericAlert } from "~/agencies/types";
import {
  resolveAgencyStationReference,
  type StationReferenceResolutionOptions,
} from "~/domain/stationAlerts";

export const listsOutages = (source: AlertSource): boolean =>
  source.type === "json" && source.parser === "equipment-outages";

/** Whether the source leaves the agency's service notices incomplete. An outage list never does. */
export const readsPartly = (source: AlertSource): boolean =>
  source.coverage === "partial" && !listsOutages(source);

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
          return station?.stationId ? [station] : [];
        })
        .map((station) => [station.stationId ?? station.stationName, station] as const),
    ).values(),
  ];
  // A listed station we don't draw can share its name with one we do.
  const named = alert.targets?.some(({ stopId }) => stopId)
    ? { stationName: published }
    : resolveAgencyStationReference(published, options);
  const places = stations.length > 0 ? stations : published && named ? [named] : [];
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

/** Whether a listed outage missed a station we draw under its own name, so its ID needs mapping. */
export const isUnplacedOutage = (
  alert: AgencyAlert,
  options: StationReferenceResolutionOptions,
): boolean =>
  !alert.targets?.some(({ station }) => station?.stationId) &&
  resolveAgencyStationReference(alert.equipmentOutages?.[0]?.location, options)?.stationId !==
    undefined;
