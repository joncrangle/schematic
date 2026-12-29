import type {
  AgencyAlert,
  AgencyStationReference,
  EquipmentOutage,
  SchematicStation,
  SchematicStationId,
  SchematicStationIndexEntry,
} from "~/agencies/types";
import { STATION_SPAN_CONNECTORS } from "~/domain/alerts/rules";
import { alertNamedRoutes, alertTargetRoutes } from "~/domain/alerts/runLines";
import { isSevereNetworkDisruption } from "~/domain/networkAlerts";
import { canonicalAlertRouteId, type RouteNaming } from "~/domain/riderNames";
import { SEVERITY_RANK } from "~/domain/severity";
import { classifySurfaceAlert, createPatternCache } from "~/domain/surface/surfaceAlerts";

export type { EquipmentOutage };

export interface GroupedStationOutages {
  readonly escalators: readonly EquipmentOutage[];
  readonly elevators: readonly EquipmentOutage[];
  readonly others: readonly AgencyAlert[];
}

export interface StationStatusDisplay {
  readonly text: "Normal Service" | "No Service" | "Service Delay" | "Reduced Speed Zone";
  readonly color: string;
}

export const alertStationKey = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bstation\b/g, "")
    .replace(/\s+/g, " ")
    .trim();

export interface StationReferenceResolutionOptions {
  readonly stationIndex?: readonly SchematicStationIndexEntry[];
  readonly stationAliases?: Readonly<Record<string, SchematicStationId>>;
  readonly schematicStations?: readonly Pick<SchematicStation, "id" | "name">[];
}

function schematicStationsFor(
  options: StationReferenceResolutionOptions,
): readonly Pick<SchematicStation, "id" | "name">[] {
  if (options.schematicStations) return options.schematicStations;
  return (options.stationIndex ?? [])
    .filter(
      (station): station is SchematicStationIndexEntry & { schematicId: SchematicStationId } =>
        Boolean(station.schematicId),
    )
    .map((station) => ({ id: station.schematicId, name: station.name }));
}

/**
 * Resolves one raw feed/name reference at the alert adapter boundary.
 *
 * Feed and platform ids are authoritative only when the station index links
 * them to a schematic id. Names and aliases are resolved only against an
 * unambiguous schematic station; every other input remains name-only.
 */
const stationResolvers = new WeakMap<
  StationReferenceResolutionOptions,
  (value: string | undefined) => AgencyStationReference | undefined
>();

function stationResolver(options: StationReferenceResolutionOptions) {
  const exact = new Map<string, SchematicStationIndexEntry[]>();
  const names = new Map<string, Set<SchematicStationId>>();
  const aliases = new Map<string, Set<SchematicStationId>>();
  const canonical = new Map<SchematicStationId, string>();
  for (const station of schematicStationsFor(options)) {
    if (!canonical.has(station.id)) canonical.set(station.id, station.name);
    const key = alertStationKey(station.name);
    const ids = names.get(key) ?? new Set<SchematicStationId>();
    ids.add(station.id);
    names.set(key, ids);
  }
  for (const station of options.stationIndex ?? []) {
    if (station.schematicId && !canonical.has(station.schematicId))
      canonical.set(station.schematicId, station.name);
    for (const key of new Set([station.id, station.schematicId, ...station.platformIds])) {
      if (!key) continue;
      const matches = exact.get(key) ?? [];
      matches.push(station);
      exact.set(key, matches);
    }
  }
  for (const [alias, id] of Object.entries(options.stationAliases ?? {})) {
    const key = alertStationKey(alias);
    const ids = aliases.get(key) ?? new Set<SchematicStationId>();
    ids.add(id);
    aliases.set(key, ids);
  }
  const resolved = new Map<string, AgencyStationReference>();
  return (value: string | undefined): AgencyStationReference | undefined => {
    const trimmed = value?.trim();
    if (!trimmed) return undefined;
    const cached = resolved.get(trimmed);
    if (cached) return cached;
    const matches = exact.get(trimmed) ?? [];
    let reference: AgencyStationReference = { stationName: trimmed };
    if (matches.length === 1) {
      const station = matches[0]!;
      reference = station.schematicId
        ? {
            stationId: station.schematicId,
            stationName: canonical.get(station.schematicId) ?? station.name,
          }
        : { stationName: station.name };
    } else if (matches.length === 0) {
      const key = alertStationKey(trimmed);
      const aliasIds = aliases.get(key);
      const aliasId = aliasIds?.size === 1 ? aliasIds.values().next().value : undefined;
      const ids =
        aliasIds?.size && (!aliasId || canonical.has(aliasId)) ? aliasIds : names.get(key);
      if (ids?.size === 1) {
        const id = ids.values().next().value!;
        const name = canonical.get(id);
        if (name) reference = { stationId: id, stationName: name };
      }
    }
    resolved.set(trimmed, reference);
    return reference;
  };
}

export function resolveAgencyStationReference(
  value: string | undefined,
  options: StationReferenceResolutionOptions = {},
): AgencyStationReference | undefined {
  let resolve = stationResolvers.get(options);
  if (!resolve) {
    resolve = stationResolver(options);
    stationResolvers.set(options, resolve);
  }
  return resolve(value);
}

export function resolveStationNameFromId(
  id?: string,
  stationIndex?: readonly SchematicStationIndexEntry[],
): string | undefined {
  const trimmed = id?.trim();
  if (!trimmed) return undefined;
  const station = stationIndex?.find(
    (candidate) =>
      candidate.id === trimmed ||
      candidate.schematicId === trimmed ||
      candidate.platformIds.includes(trimmed),
  );
  if (station) return station.name;
  return trimmed;
}

/** Resolves a feed-owned station or platform id to the schematic identity. */
export function resolveSchematicStationIdFromFeedId(
  feedId: string | undefined,
  stationIndex?: readonly SchematicStationIndexEntry[],
): SchematicStationId | undefined {
  const trimmed = feedId?.trim();
  if (!trimmed) return undefined;
  return stationIndex?.find(
    (candidate) => candidate.id === trimmed || candidate.platformIds.includes(trimmed),
  )?.schematicId;
}

/** The stations a notice names itself, leaving out those only a span runs through. */
export function alertNamedStationReferences(
  alert: Pick<AgencyAlert, "affectedStations" | "fromStation" | "toStation" | "targets">,
): readonly AgencyStationReference[] {
  return [
    ...(alert.fromStation ? [alert.fromStation] : []),
    ...(alert.toStation ? [alert.toStation] : []),
    ...(alert.affectedStations ?? []),
    ...(alert.targets ?? []).flatMap((target) => (target.station ? [target.station] : [])),
  ];
}

// Prose without structured station evidence must explicitly name a station.
// A bare name can identify a road, neighbourhood, or surface stop instead.
// The shared cache escapes names and bounds memory across subscriptions.
const stationPattern = createPatternCache((key) => {
  const namedStation = /(?:^|\s)stations?$/i.test(key)
    ? key
    : `(?:${key}\\s+stations?|station\\s+${key})`;
  // "Between A and B stations" explicitly qualifies both endpoints.
  const spans = STATION_SPAN_CONNECTORS.map(
    ({ between, separator }) =>
      `${between}\\s+${key}\\s+${separator}\\s+[\\p{L}\\p{N}][\\p{L}\\p{N} '’().-]*?\\s+stations?`,
  );
  return new RegExp(
    `(^|[^\\p{L}\\p{N}])(?:${[namedStation, ...spans].join("|")})(?![\\p{L}\\p{N}])`,
    "iu",
  );
});

/**
 * Whether a notice's words name a station that its references leave out. Fully resolved station
 * identities are authoritative; only absent or unresolved ones need prose recovery, such as a
 * JSON header prefix.
 */
export function namesStationInWords(
  alert: Pick<
    AgencyAlert,
    "title" | "description" | "affectedStations" | "fromStation" | "toStation" | "targets"
  >,
  stationName: string,
): boolean {
  const references = alertNamedStationReferences(alert);
  if (references.length > 0 && references.every((station) => station.stationId)) return false;
  const pattern = stationPattern(stationName);
  return pattern.test(alert.title) || pattern.test(alert.description ?? "");
}

/** Every station is matched against the same notices, so each list's own are picked once. */
const severeStationNotices = new WeakMap<
  readonly AgencyAlert[],
  readonly { readonly alert: AgencyAlert; readonly words: string }[]
>();

/** The suspensions whose words alone push a station's followers, whichever routes they name. */
function pushedByWords(
  alerts: readonly AgencyAlert[],
  stationName: string,
): ReadonlySet<AgencyAlert> {
  let notices = severeStationNotices.get(alerts);
  if (!notices) {
    notices = alerts.flatMap((alert) => {
      if (
        alert.severity !== "severe" ||
        alert.kind === "accessibility" ||
        alert.kind === "upcoming" ||
        alert.lifecycle !== "active"
      ) {
        return [];
      }
      // Every language's copy reads alike, as its pushes do.
      const { title, description } = { ...alert, ...alert.sharedText };
      const words = `${title}\n${description ?? ""}`.toLowerCase();
      return words.includes("station") ? [{ alert, words }] : [];
    });
    severeStationNotices.set(alerts, notices);
  }
  const name = stationName.toLowerCase();
  return new Set(
    notices
      .filter(
        ({ alert, words }) =>
          words.includes(name) &&
          namesStationInWords(
            alert.sharedText ? { ...alert, ...alert.sharedText } : alert,
            stationName,
          ),
      )
      .map(({ alert }) => alert),
  );
}

export function alertStationReferences(
  alert: Pick<
    AgencyAlert,
    "affectedStations" | "fromStation" | "toStation" | "targets" | "copyStationScopes"
  >,
): readonly AgencyStationReference[] {
  return [
    ...alertNamedStationReferences(alert),
    ...(alert.copyStationScopes ?? []).flatMap((scope) => (scope.span ? [scope.station] : [])),
  ];
}

/** References station cards and map dots read, including those only a merged copy states. */
export function alertDisplayStationReferences(
  alert: Pick<
    AgencyAlert,
    "affectedStations" | "fromStation" | "toStation" | "targets" | "copyStationScopes"
  >,
): readonly AgencyStationReference[] {
  return [
    ...alertStationReferences(alert),
    ...(alert.copyStationScopes ?? []).map((scope) => scope.station),
  ];
}

function isSameStation(
  reference: AgencyStationReference,
  stationId: SchematicStationId,
  nameKey: string,
): boolean {
  if (reference.stationId) return reference.stationId === stationId;
  return nameKey !== "" && alertStationKey(reference.stationName) === nameKey;
}

export interface AlertStationRouteImpact {
  /** Whether targets or a merged copy's own scope identify this station at all. */
  readonly matched: boolean;
  /** Routes/lines targeted at this station; empty when the impact is station-wide. */
  readonly routeIds: readonly string[];
}

/**
 * Narrows alert-wide route attribution to one station when the feed preserved
 * informed-entity route/stop pairs. An alert-wide route union is only a safe
 * fallback for legacy snapshots that have no structured station targets.
 */
export function alertStationRouteImpact(
  alert: Pick<
    AgencyAlert,
    "affectedLineIds" | "affectedRouteIds" | "targets" | "copyStationScopes"
  >,
  stationId: SchematicStationId,
  stationName?: string,
): AlertStationRouteImpact {
  const nameKey = stationName === undefined ? "" : alertStationKey(stationName);
  const targeted = targetedRouteImpact(alert, stationId, nameKey);
  const copies = (alert.copyStationScopes ?? []).filter((scope) =>
    isSameStation(scope.station, stationId, nameKey),
  );
  if (copies.length === 0) return targeted;
  const routeSets = [
    ...(targeted.matched ? [targeted.routeIds] : []),
    ...copies.map((scope) => scope.routeIds ?? []),
  ];
  return {
    matched: true,
    routeIds: routeSets.some((routes) => routes.length === 0) ? [] : [...new Set(routeSets.flat())],
  };
}

function targetedRouteImpact(
  alert: Pick<AgencyAlert, "affectedLineIds" | "affectedRouteIds" | "targets">,
  stationId: SchematicStationId,
  nameKey: string,
): AlertStationRouteImpact {
  const targets = alert.targets ?? [];
  const stationTargets = targets.filter(
    ({ station }) => station && isSameStation(station, stationId, nameKey),
  );
  // A target without a route, or with only its trip's, covers the whole station.
  const stationWide = stationTargets.some((target) => !target.routeId || target.routeFromTrip);
  // A routed name cannot narrow an alert that identifies no station.
  if (!stationWide && !targets.some((target) => target.station?.stationId)) {
    // A trip's route narrows nothing either, so it leaves the alert covering the whole station.
    const tripRouted = targets.some((target) => target.routeFromTrip);
    return { matched: true, routeIds: tripRouted ? [] : alertTargetRoutes(alert) };
  }
  return {
    matched: stationTargets.length > 0,
    routeIds: stationWide
      ? []
      : [...new Set(stationTargets.flatMap((target) => (target.routeId ? [target.routeId] : [])))],
  };
}

/** Every drawn line and boarding route serving a station, under the keys alerts are read by. */
export interface StationRoutes {
  readonly keys: readonly string[];
  /** The keys an alert's line or route ID stands for. */
  readonly keysOf: (id: string) => readonly string[];
}

export function stationRoutes(
  station: Pick<SchematicStation, "id" | "lines">,
  stationIndex?: readonly Pick<SchematicStationIndexEntry, "schematicId" | "departureRouteIds">[],
  naming?: RouteNaming,
): StationRoutes {
  const routeKey = (id: string) => canonicalAlertRouteId(id, naming);
  const boarding = (stationIndex ?? []).flatMap((entry) =>
    entry.schematicId === station.id ? (entry.departureRouteIds ?? []) : [],
  );
  return {
    keys: [...new Set([...station.lines, ...boarding.map(routeKey)])],
    keysOf: (id) => [id, routeKey(id)],
  };
}

export function servesAny(routes: StationRoutes, ids: readonly string[]): boolean {
  return ids.some((id) => routes.keysOf(id).some((key) => routes.keys.includes(key)));
}

/** Routes stated on their own, by a selector, a merged copy, or an undrawn span. */
export function wholeRoutes(
  alert: Pick<AgencyAlert, "targets" | "wholeRouteIds">,
): readonly string[] {
  return [
    ...(alert.targets ?? []).flatMap((target) => (target.station ? [] : (target.routeId ?? []))),
    ...(alert.wholeRouteIds ?? []),
  ];
}

/** The routes no stop bounds, so the notice reaches every station they serve. */
export function routeWideRoutes(
  alert: Pick<
    AgencyAlert,
    | "kind"
    | "scope"
    | "affectedLineIds"
    | "affectedRouteIds"
    | "affectedStations"
    | "fromStation"
    | "toStation"
    | "targets"
    | "copyStationScopes"
    | "wholeRouteIds"
  >,
): readonly string[] {
  if (alert.kind === "accessibility") return [];
  if (alert.scope === "line" || alert.scope === "route") return alertNamedRoutes(alert);
  if (alert.scope === "trip")
    return alertDisplayStationReferences(alert).length === 0 ? alertNamedRoutes(alert) : [];
  // A merged copy or a separate selector can name a whole route beside another's stops.
  if (alert.scope === "station") return wholeRoutes(alert);
  // A span bounds its own route selector, so only routes stated whole widen it.
  return alert.scope === "segment" ? (alert.wholeRouteIds ?? []) : [];
}

/** Whether a current disruption reaches stations through routes alone. */
export function isRouteWideDisruption(alert: AgencyAlert): boolean {
  return (
    alert.lifecycle === "active" &&
    alert.kind !== "upcoming" &&
    alert.severity !== "normal" &&
    routeWideRoutes(alert).length > 0
  );
}

/**
 * Whether routes keep an alert off a station: none read at its stop serves it, and nothing
 * names a serving route by itself. A stop named without a route of its own reads no route, so it
 * always reaches the station.
 */
export function isOffStationLines(
  alert: Pick<AgencyAlert, "targets" | "wholeRouteIds">,
  stationLines: readonly string[],
  readRoutes: readonly string[],
  routes?: StationRoutes,
): boolean {
  const serves = (route: string | undefined) =>
    route !== undefined &&
    (stationLines.includes(route) || (!!routes && servesAny(routes, [route])));
  return readRoutes.length > 0 && !readRoutes.some(serves) && !wholeRoutes(alert).some(serves);
}

export function isStationInAlertSpan(
  stationId: SchematicStationId,
  stationName: string,
  alert: AgencyAlert,
  stationLines?: readonly string[],
  routes?: StationRoutes,
): boolean {
  if (
    alert.lifecycle === "expired" ||
    alert.lifecycle === "upcoming" ||
    alert.kind === "upcoming"
  ) {
    return false;
  }
  // Degraded network notices stay off station cards: they describe no particular station.
  if (isSevereNetworkDisruption(alert)) return true;
  if (routes && servesAny(routes, routeWideRoutes(alert))) return true;
  const key = alertStationKey(stationName);
  const references = alertDisplayStationReferences(alert);
  const stationMatches = references.some((station) =>
    station.stationId
      ? station.stationId === stationId
      : alertStationKey(station.stationName) === key,
  );
  if (!stationMatches) return false;

  // Station cards only display alerts directly impacting the station or its routes,
  // unless the alert is accessibility.
  if (stationLines && stationLines.length > 0 && alert.kind !== "accessibility") {
    const { matched, routeIds } = alertStationRouteImpact(alert, stationId, stationName);
    if (!matched) return false;
    if (isOffStationLines(alert, stationLines, routeIds, routes)) return false;
  }

  return true;
}

export function filterStationAlerts(
  alerts: readonly AgencyAlert[] | undefined,
  stationId: SchematicStationId,
  stationName: string,
  stationLines?: readonly string[],
  routes?: StationRoutes,
): readonly AgencyAlert[] {
  return (alerts ?? []).filter((alert) =>
    isStationInAlertSpan(stationId, stationName, alert, stationLines, routes),
  );
}

export function getUniqueServiceAlerts(
  stationAlerts: readonly AgencyAlert[],
): readonly AgencyAlert[] {
  const seen = new Set<string>();
  // The copy listed for a repeated notice is the one drawn worst.
  return [...stationAlerts]
    .sort(
      (a, b) =>
        classifySurfaceAlert(b).rank - classifySurfaceAlert(a).rank ||
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
        Number(b.kind === "suspension") - Number(a.kind === "suspension"),
    )
    .filter((alert) => {
      if (alert.kind === "accessibility") return false;
      const key = JSON.stringify([alert.scope === "network", alert.title, alert.description]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Whether an advisory description adds information beyond its title. */
export function hasDistinctAlertDescription(
  alert: Pick<AgencyAlert, "title" | "description">,
): boolean {
  const description = alert.description?.trim();
  return Boolean(description && description.toLowerCase() !== alert.title.trim().toLowerCase());
}

export interface StationServiceAlertGroup {
  readonly alerts: readonly AgencyAlert[];
  readonly representative: AgencyAlert;
}

/**
 * Groups concurrent service advisories that describe the same line-level
 * condition at a station. Feed adapters commonly publish one advisory per
 * direction or segment; a station card should expose one summary row and let
 * the rider expand the underlying advisories when needed.
 */
export function getStationServiceAlertGroups(
  stationAlerts: readonly AgencyAlert[],
): readonly StationServiceAlertGroup[] {
  const grouped = new Map<string, AgencyAlert[]>();

  for (const alert of stationAlerts) {
    const lineIds = [...(alert.affectedLineIds ?? []), ...(alert.affectedRouteIds ?? [])].sort();
    const key =
      lineIds.length > 0
        ? `${alert.kind}|${alert.severity}|${lineIds.join(",")}`
        : `alert:${alert.id}`;
    const alerts = grouped.get(key);
    if (alerts) alerts.push(alert);
    else grouped.set(key, [alert]);
  }

  return [...grouped.values()]
    .map((alerts) => {
      const ordered = [...alerts].sort((a, b) => b.updatedAt - a.updatedAt);
      return { alerts: ordered, representative: ordered[0]! };
    })
    .sort(
      (a, b) =>
        classifySurfaceAlert(b.representative).rank - classifySurfaceAlert(a.representative).rank ||
        SEVERITY_RANK[b.representative.severity] - SEVERITY_RANK[a.representative.severity] ||
        b.representative.updatedAt - a.representative.updatedAt,
    );
}

export function getGroupedStationOutages(
  stationAlerts: readonly AgencyAlert[],
): GroupedStationOutages {
  const escalators: EquipmentOutage[] = [];
  const elevators: EquipmentOutage[] = [];
  const others: AgencyAlert[] = [];
  const seen = new Set<string>();

  for (const alert of stationAlerts.filter((candidate) => candidate.kind === "accessibility")) {
    const outages = alert.equipmentOutages ?? [];
    // Outage ids follow the alert id, so only their content identifies a repeat.
    const key = JSON.stringify([
      alert.title,
      alert.description,
      outages.map(({ type, equipment, location, rawText }) => [type, equipment, location, rawText]),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const outage of outages) {
      if (outage.type === "escalator") escalators.push(outage);
      else if (outage.type === "elevator") elevators.push(outage);
    }
    if (!outages.some((outage) => outage.type === "escalator" || outage.type === "elevator")) {
      others.push(alert);
    }
  }
  return { escalators, elevators, others };
}

/** The station's card, only while it reads "No Service". */
export function closedStationCard(
  alerts: readonly AgencyAlert[],
  station: Pick<SchematicStation, "id" | "name" | "lines">,
  stationIndex?: readonly SchematicStationIndexEntry[],
  naming?: RouteNaming,
) {
  const routes = stationRoutes(station, stationIndex, naming);
  const card = readStationCard(alerts, station, station.name, routes);
  return card.status.text === "No Service" ? card : undefined;
}

/**
 * By alert ID, the stations an equipment title names whose card reads "No Service" with
 * that severe notice on it. Their favourites push as the card reads, and no wider.
 */
export function equipmentTitleClosures(
  alerts: readonly AgencyAlert[],
  stations: readonly Pick<SchematicStation, "id" | "name" | "lines">[],
  stationIndex?: readonly SchematicStationIndexEntry[],
  naming?: RouteNaming,
): ReadonlyMap<string, ReadonlySet<string>> {
  const closures = new Map<string, ReadonlySet<string>>();
  for (const alert of alerts) {
    const titled = alert.copyStationScopes?.filter((scope) => scope.equipmentTitle) ?? [];
    // An accessibility notice never counts towards a card's status.
    if (titled.length === 0 || alert.severity !== "severe" || alert.kind === "accessibility")
      continue;
    const closed = stations.filter((station) => {
      const nameKey = alertStationKey(station.name);
      if (!titled.some((scope) => isSameStation(scope.station, station.id, nameKey))) return false;
      const card = closedStationCard(alerts, station, stationIndex, naming);
      return card?.alerts.includes(alert) === true;
    });
    if (closed.length > 0) closures.set(alert.id, new Set(closed.map((station) => station.name)));
  }
  return closures;
}

export const STATUS_RANK: Record<StationStatusDisplay["text"], number> = {
  "Normal Service": 0,
  "Reduced Speed Zone": 1,
  "Service Delay": 2,
  "No Service": 3,
};

const SERVICE_DELAY: StationStatusDisplay = {
  text: "Service Delay",
  color: "text-warning-400",
};

/** A station card's notices and status, read over every route serving the station. */
export function readStationCard(
  alerts: readonly AgencyAlert[] | undefined,
  station: Pick<SchematicStation, "id" | "lines">,
  stationName: string,
  routes: StationRoutes,
): { readonly alerts: readonly AgencyAlert[]; readonly status: StationStatusDisplay } {
  const { id, lines } = station;
  const linked = filterStationAlerts(alerts, id, stationName, lines, routes);
  const named = pushedByWords(alerts ?? [], stationName);
  const reached = new Set([...linked, ...named]);
  const card =
    reached.size > linked.length ? (alerts ?? []).filter((alert) => reached.has(alert)) : linked;
  const drawn = getStationOverallStatus(
    filterStationAlerts(alerts, id, stationName, lines),
    lines,
    id,
    stationName,
  );
  const served = getStationOverallStatus(linked, lines, id, stationName, routes);
  // Undrawn routes only ever worsen what the drawn lines already report.
  const status = STATUS_RANK[served.text] > STATUS_RANK[drawn.text] ? served : drawn;
  // Words alone may only mention the station, as in "Buses still run at Union Station".
  const mentioned = card.length > linked.length;
  return {
    alerts: card,
    status:
      mentioned && STATUS_RANK[status.text] < STATUS_RANK["Service Delay"] ? SERVICE_DELAY : status,
  };
}

/** Takes every copy of a notice: repeated text can name different routes. */
export function getStationOverallStatus(
  stationAlerts: readonly AgencyAlert[],
  stationLines?: readonly string[],
  stationId?: SchematicStationId,
  stationName?: string,
  routes?: StationRoutes,
): StationStatusDisplay {
  const namesStation = (alert: AgencyAlert) =>
    alertDisplayStationReferences(alert).some((station) =>
      isSameStation(station, stationId!, alertStationKey(stationName ?? "")),
    );
  // A station the notice's own stops don't cover is still reached through its whole routes.
  const reachesByRoute = (alert: AgencyAlert) =>
    routes !== undefined &&
    servesAny(routes, routeWideRoutes(alert)) &&
    !(namesStation(alert) && alertStationRouteImpact(alert, stationId!, stationName).matched);
  const relevantAlerts = stationAlerts.filter((alert) => {
    if (alert.kind === "accessibility") return false;
    if (!stationId || isSevereNetworkDisruption(alert) || reachesByRoute(alert)) return true;
    const hasExplicitStationTarget = alert.targets?.some((target) => target.station?.stationId);
    return (
      !hasExplicitStationTarget || alertStationRouteImpact(alert, stationId, stationName).matched
    );
  });
  if (relevantAlerts.length === 0) return { text: "Normal Service", color: "text-live-400" };

  const severeAlerts = relevantAlerts.filter((alert) => alert.severity === "severe");
  if (severeAlerts.length > 0) {
    const serving = routes?.keys ?? stationLines;
    if (serving && serving.length > 1) {
      const routesForStation = (alert: AgencyAlert): readonly string[] => {
        const alertRoutes = alertTargetRoutes(alert);
        if (!stationId) return alertRoutes;
        if (reachesByRoute(alert) && !isSevereNetworkDisruption(alert))
          return routeWideRoutes(alert);
        const impact = alertStationRouteImpact(alert, stationId, stationName);
        if (!isSevereNetworkDisruption(alert))
          return routes && impact.routeIds.length > 0
            ? [...impact.routeIds, ...wholeRoutes(alert)]
            : impact.routeIds;
        if (!impact.matched) return alertRoutes;
        // Network scope must not lighten a station the notice names, so no routes stays station-wide.
        return alertRoutes.length === 0 || impact.routeIds.length === 0
          ? []
          : [...alertRoutes, ...impact.routeIds];
      };
      const hasStationWideSevere = severeAlerts.some(
        (alert) => routesForStation(alert).length === 0,
      );
      const severeLineIds = new Set(
        severeAlerts.flatMap(routesForStation).flatMap((id) => routes?.keysOf(id) ?? [id]),
      );
      const allLinesSevere = serving.every((lineId) => severeLineIds.has(lineId));

      if (hasStationWideSevere || allLinesSevere) {
        return { text: "No Service", color: "text-destructive" };
      }
      return SERVICE_DELAY;
    }

    return { text: "No Service", color: "text-destructive" };
  }

  // A delay outranks a slow zone, so one never hides the other.
  if (relevantAlerts.some((a) => a.severity === "degraded" && a.kind !== "slow-service")) {
    return SERVICE_DELAY;
  }
  if (relevantAlerts.some((alert) => alert.kind === "slow-service")) {
    return { text: "Reduced Speed Zone", color: "text-warning-400" };
  }
  return { text: "Normal Service", color: "text-live-400" };
}
