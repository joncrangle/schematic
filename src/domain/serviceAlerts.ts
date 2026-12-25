import { DEFAULT_UI_LOCALE } from "./locale";
import type { AlertKind, AgencyAlert } from "~/agencies/types";
import type { Severity } from "~/domain/severity";
import type { FavouriteLineRef } from "~/domain/preferences/UserPreferences";
import { PLACEHOLDER_ALERT_TITLE } from "./alerts/placeholderTitle";
import { lineColorFor } from "./lineColors";
import {
  canonicalAlertRouteId,
  riderRouteName,
  stationBadgeName,
  riderStationName,
  riderStationNames,
  type RouteNaming,
  type SeededShortName,
} from "./riderNames";
import { alertStationReferences } from "./stationAlerts";

/** The only schematic slice alert presentation reads: line names and colours. */
interface LightLines {
  readonly lines: readonly { readonly id: string; readonly name: string; readonly color: string }[];
}

/** One line or route chip on an alert card, or the label standing in for none. */
export interface AlertBadge {
  readonly name: string;
  readonly color?: string;
}

export interface ServiceAlert {
  id: string;
  lineId?: string;
  scope: "line" | "station" | "trip" | "systemwide";
  badges: readonly AlertBadge[];
  title: string;
  description: string;
  severity: Severity;
  kind: AlertKind;
  updatedAt: number;
  updatedAtLabel: string;
}

export type AlertBucket = "delays" | "rsz" | "accessibility";

export function bucketForKind(kind: AlertKind): AlertBucket {
  if (kind === "accessibility") return "accessibility";
  if (kind === "slow-service") return "rsz";
  return "delays";
}

export interface UpcomingClosure {
  id: string;
  lineId?: string;
  badges: readonly AlertBadge[];
  dateRange: string;
  startsAt?: number;
  endsAt?: number;
  title: string;
  segment: string;
  reason?: string;
}

export function formatUpcomingDateRange(
  startsAt?: number,
  endsAt?: number,
  presentation: ServiceAlertPresentation = {},
): string {
  if (!startsAt || startsAt <= 0)
    return presentation.plannedServiceAdjustment ?? "Planned Service Adjustment";
  const formatDate =
    presentation.formatDate ??
    ((value: Date | number, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(presentation.locale ?? DEFAULT_UI_LOCALE, options).format(value));
  const formatTime = presentation.formatTime ?? formatDate;
  const startDate = new Date(startsAt);
  const timeOptions = { hour: "numeric", minute: "2-digit" } as const;
  const dateOptions = { month: "short", day: "numeric" } as const;
  const start = `${formatDate(startDate, dateOptions)}, ${formatTime(startDate, timeOptions)}`;
  if (!endsAt || endsAt <= 0) return presentation.starts?.(start) ?? `Starts ${start}`;
  const endDate = new Date(endsAt);
  const end = `${formatDate(endDate, dateOptions)}, ${formatTime(endDate, timeOptions)}`;
  return startDate.toDateString() === endDate.toDateString()
    ? `${start} – ${formatTime(endDate, timeOptions)}`
    : `${start} – ${end}`;
}

export interface ServiceAlertPresentation {
  readonly locale?: string;
  readonly routeNaming?: RouteNaming;
  readonly seededShortName?: SeededShortName;
  readonly formatDate?: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  readonly formatTime?: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  readonly line?: (lineId: string) => string;
  readonly accessibility?: string;
  readonly systemwide?: string;
  readonly certainTrips?: string;
  readonly certainRoutes?: string;
  readonly affectedStops?: string;
  readonly stopClosure?: string;
  readonly serviceAlert?: string;
  readonly plannedWork?: string;
  readonly plannedServiceAdjustment?: string;
  readonly network?: string;
  readonly segment?: (from: string, to: string) => string;
  readonly starts?: (formattedStart: string) => string;
}

export function compareByFavouriteLine(
  favourites: readonly FavouriteLineRef[],
  agencyId: string,
): (a: { lineId?: string }, b: { lineId?: string }) => number {
  const favouriteSet = new Set(
    favourites.filter((ref) => ref.agencyId === agencyId).map((ref) => ref.lineId),
  );
  return (a, b) =>
    Number(b.lineId !== undefined && favouriteSet.has(b.lineId)) -
    Number(a.lineId !== undefined && favouriteSet.has(a.lineId));
}

function lineIdForAlert(alert: AgencyAlert): string | undefined {
  // Equipment outages are station-scoped even when the operator includes a
  // comma-separated list of every connecting route. That list is coverage
  // metadata, not a genuine line attribution for the alert heading.
  if (alert.kind === "accessibility") return undefined;
  return alert.affectedLineIds?.[0] ?? alert.affectedRouteIds?.[0];
}

/** Trips on no known route. One still severe also states a wider loss, so it stays systemwide. */
function isUnplacedTripNotice(alert: AgencyAlert): boolean {
  return alert.scope === "trip" && !lineIdForAlert(alert) && alert.severity !== "severe";
}

/** Some route has no service, but the notice's words match none the agency lists. */
function isUnplacedRouteNotice(alert: AgencyAlert): boolean {
  return alert.scope === "route" && !lineIdForAlert(alert);
}

function cleanAlertTitle(title: string | undefined): string {
  return (title || "")
    .trim()
    .replace(/^[\s\-–—:]+/, "")
    .trim();
}

function alertSignature(alert: AgencyAlert): string {
  const stationKey = (station: AgencyAlert["fromStation"]) =>
    station?.stationId ?? station?.stationName ?? "";
  return JSON.stringify([
    lineIdForAlert(alert),
    alert.kind,
    alert.severity,
    cleanAlertTitle(alert.title).toLowerCase(),
    (alert.description || alert.title || "").trim().toLowerCase(),
    alert.scope,
    [...(alert.affectedLineIds ?? [])].sort(),
    [...(alert.affectedRouteIds ?? [])].sort(),
    (alert.affectedStations ?? []).map(stationKey).sort(),
    (alert.targets ?? [])
      .map((target) => `${target.routeId ?? ""}:${stationKey(target.station)}`)
      .sort(),
    stationKey(alert.fromStation),
    stationKey(alert.toStation),
    alert.startsAt,
    alert.endsAt,
    alert.activePeriods,
    alert.impactPeriods,
  ]);
}

function uniqueAlerts(alerts: readonly AgencyAlert[]): readonly AgencyAlert[] {
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  return alerts.filter((alert) => {
    const signature = alertSignature(alert);
    if (seenIds.has(alert.id) || seenSignatures.has(signature)) return false;
    seenIds.add(alert.id);
    seenSignatures.add(signature);
    return true;
  });
}

function upcomingSegment(alert: AgencyAlert, presentation: ServiceAlertPresentation): string {
  const from = riderStationName(alert.fromStation);
  const to = riderStationName(alert.toStation);
  if (from && to) return presentation.segment?.(from, to) ?? `${from} to ${to}`;
  const targeted = alert.targets?.flatMap((t) => (t.station ? [t.station] : [])) ?? [];
  const stations = riderStationNames([...(alert.affectedStations ?? []), ...targeted]);
  const named = from ?? to ?? stations.join(", ");
  if (named) return named;
  if (alert.scope === "station" || alertStationReferences(alert).length > 0) {
    return presentation.affectedStops ?? "Affected stops";
  }
  if (isUnplacedTripNotice(alert)) return presentation.certainTrips ?? "Certain trips";
  if (isUnplacedRouteNotice(alert)) return presentation.certainRoutes ?? "Certain routes";
  // A route or line notice is not network-wide, so its chip stands alone.
  const attributed =
    alert.affectedLineIds?.length || alert.affectedRouteIds?.length || alert.targets?.length;
  return attributed && alert.scope !== "network" ? "" : (presentation.network ?? "Transit Network");
}

function lineBadge(
  id: string,
  isDrawnLine: boolean,
  schematic: LightLines | undefined,
  { line: lineLabel, routeNaming, seededShortName }: ServiceAlertPresentation,
): AlertBadge {
  const drawnId = isDrawnLine ? id : canonicalAlertRouteId(id, routeNaming);
  const line = schematic?.lines.find((candidate) => candidate.id === drawnId);
  let name = line?.name;
  if (!name && isDrawnLine) {
    // Shows the ID until the seeded names load.
    const shortName = stationBadgeName(id, routeNaming, seededShortName);
    name = lineLabel?.(shortName) ?? shortName;
  }
  return {
    name: name ?? riderRouteName(id, routeNaming, seededShortName),
    color: line?.color ?? lineColorFor(drawnId, schematic?.lines),
  };
}

/** A chip for every line and route the notice covers; `fallbackName` stands in for none. */
function alertBadges(
  alert: AgencyAlert,
  schematic: LightLines | undefined,
  fallbackName: string,
  presentation: ServiceAlertPresentation,
): readonly AlertBadge[] {
  if (!lineIdForAlert(alert)) return [{ name: fallbackName }];
  const lineIds = alert.affectedLineIds ?? [];
  // A route the map folds into a listed line is already covered by that line's chip.
  const routeIds = (alert.affectedRouteIds ?? []).filter(
    (id) => !lineIds.includes(canonicalAlertRouteId(id, presentation.routeNaming)),
  );
  const badges = [
    ...lineIds.map((id) => lineBadge(id, true, schematic, presentation)),
    ...routeIds.map((id) => lineBadge(id, false, schematic, presentation)),
  ];
  return [...new Map(badges.map((badge) => [badge.name, badge])).values()];
}

export function toServiceAlerts(
  alerts: readonly AgencyAlert[],
  schematic?: LightLines,
  presentation: ServiceAlertPresentation = {},
): ServiceAlert[] {
  const activeAlerts = alerts.filter(
    (alert) => alert.lifecycle === "active" && alert.kind !== "upcoming",
  );
  return uniqueAlerts(activeAlerts).map((alert) => {
    const lineId = lineIdForAlert(alert);
    const placeholder =
      cleanAlertTitle(alert.title).toLowerCase() === PLACEHOLDER_ALERT_TITLE.toLowerCase();
    const title = placeholder
      ? alert.scope === "station" && alert.kind === "suspension"
        ? (presentation.stopClosure ?? "Stop closure")
        : (presentation.serviceAlert ?? "Service alert")
      : cleanAlertTitle(alert.title);
    // A stop notice widened to the network still names its stops when it has no text.
    const description =
      (alert.description || (placeholder ? "" : alert.title) || "").trim() ||
      (alert.scope === "station" || alert.scope === "network"
        ? riderStationNames(alert.affectedStations).join(", ")
        : "");
    return {
      id: alert.id,
      lineId,
      scope: lineId
        ? "line"
        : alert.scope === "station"
          ? "station"
          : isUnplacedTripNotice(alert)
            ? "trip"
            : isUnplacedRouteNotice(alert)
              ? "line"
              : "systemwide",
      badges: alertBadges(
        alert,
        schematic,
        alert.kind === "accessibility"
          ? (presentation.accessibility ?? "Accessibility")
          : alert.scope === "station"
            ? (presentation.affectedStops ?? "Affected stops")
            : isUnplacedTripNotice(alert)
              ? (presentation.certainTrips ?? "Certain trips")
              : isUnplacedRouteNotice(alert)
                ? (presentation.certainRoutes ?? "Certain routes")
                : (presentation.systemwide ?? "Systemwide"),
        presentation,
      ),
      title,
      description,
      severity: alert.severity,
      kind: alert.kind,
      updatedAt: alert.updatedAt,
      updatedAtLabel: (
        presentation.formatTime ??
        ((value, options) =>
          new Intl.DateTimeFormat(presentation.locale ?? DEFAULT_UI_LOCALE, options).format(value))
      )(alert.updatedAt, {
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
  });
}

export function toUpcomingClosures(
  alerts: readonly AgencyAlert[],
  schematic?: LightLines,
  presentation: ServiceAlertPresentation = {},
): UpcomingClosure[] {
  // Alerts lists only active notices, so a notice filtered out here would appear nowhere.
  const upcomingAlerts = alerts.filter(
    (alert) =>
      alert.lifecycle !== "expired" &&
      (alert.lifecycle === "upcoming" || alert.kind === "upcoming"),
  );
  return uniqueAlerts(upcomingAlerts)
    .map((alert) => {
      const lineId = lineIdForAlert(alert);
      const title = cleanAlertTitle(alert.title);
      return {
        id: alert.id,
        lineId,
        badges: alertBadges(
          alert,
          schematic,
          presentation.plannedWork ?? "Planned Work",
          presentation,
        ),
        dateRange: formatUpcomingDateRange(alert.startsAt, alert.endsAt, presentation),
        startsAt: alert.startsAt,
        endsAt: alert.endsAt,
        title,
        segment: upcomingSegment(alert, presentation),
        reason:
          alert.description && alert.description.trim().toLowerCase() !== title.toLowerCase()
            ? alert.description.trim()
            : undefined,
      };
    })
    .sort(
      (a, b) =>
        (a.startsAt && a.startsAt > 0 ? a.startsAt : Infinity) -
        (b.startsAt && b.startsAt > 0 ? b.startsAt : Infinity),
    );
}
