type Fields = Readonly<Record<string, unknown>>;

const CATEGORY = "flagged-service-alerts";
const EQUIPMENT = /\b(?:elevator|escalator)s?\b/i;
const STOP = /\b(?:stop|station|platform)s?\b/i;
/** Wording that loses more than a lift or a stop, whatever else the notice names. */
const LINE_LOSS =
  /\b(?:suspend|cancel|disrupt)|\bshuttles?\b|\bservice between\b|\bservice (?:to|at) (?:all|any)\b|\bno (?:[a-z0-9]+ ){0,3}(?:trains|buses|trips)\b|\bno (?:[a-z0-9]+ ){1,3}service\b|\b(?:line|station|platform)s? (?:is |are |will be )?(?:temporarily )?closed\b/i;

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";

/** ISO time of a whole epoch-millisecond bound, `undefined` when unstated, NaN when unreadable. */
function bound(value: unknown): string | number | undefined {
  if (value === undefined || value === null) return undefined;
  return Number.isInteger(value) && Number(value) >= 1e12 && Number(value) < 1e13
    ? new Date(Number(value)).toISOString()
    : Number.NaN;
}

interface Selectors {
  readonly all: readonly string[];
  readonly closed: readonly string[];
  readonly unreadable: boolean;
}

function selectors(value: unknown): Selectors {
  const listed = Array.isArray(value) ? (value as readonly unknown[]) : [];
  const read = listed.map((entry) => ({
    id: text(fields(entry).id),
    isClosed: fields(entry).no_service_flag === true,
  }));
  const named = read.filter(({ id }) => id);
  return {
    all: [...new Set(named.map(({ id }) => id))],
    closed: [...new Set(named.filter(({ isClosed }) => isClosed).map(({ id }) => id))],
    unreadable:
      named.length < read.length ||
      (value !== undefined && value !== null && !Array.isArray(value)),
  };
}

/**
 * Reads a `resultSet` of alerts that list routes and stops apart and flag the ones without
 * service. A flagged route is closed outright; a flagged stop is closed on its own.
 */
export function normalizeFlaggedServiceAlerts(payload: unknown) {
  const listed = fields(fields(payload).resultSet).alert;
  // A refused request answers with an error and no list.
  if (!Array.isArray(listed)) throw new Error("Unrecognized flagged alert list");
  // Nothing in the format tells a quiet board from a broken export.
  let isPartial = listed.length === 0;
  const alerts: Record<string, unknown>[] = [];
  for (const entry of listed as readonly unknown[]) {
    const item = fields(entry);
    const description = text(item.desc);
    const title = text(item.header_text) || description.split("\n")[0]!.trim();
    // One bad record must not hide the others.
    if (!title) {
      isPartial = true;
      continue;
    }
    const routes = selectors(item.route);
    const stops = selectors(item.location);
    const wording = `${title}\n${description}`;
    const isSystemWide = item.system_wide_flag === true;
    const losesLine = LINE_LOSS.test(wording);
    const isEquipment =
      !isSystemWide &&
      !routes.closed.length &&
      !stops.closed.length &&
      !losesLine &&
      EQUIPMENT.test(wording);
    // A listed stop bounds the notice only when its wording is about stops.
    const isAboutStops = !losesLine && STOP.test(wording);
    const start = bound(item.begin);
    const end = bound(item.end);
    const isUnreadable =
      typeof start === "number" ||
      typeof end === "number" ||
      (start !== undefined && end !== undefined && end <= start);
    // A period or selector this reader can't trust leaves the notice wide and current.
    if (isUnreadable || routes.unreadable || stops.unreadable) isPartial = true;
    const id = text(item.id);
    const common = {
      title,
      // One notice can become several parts, and a rider reached by two gets one push.
      ...(id ? { incidentIdentity: { namespace: CATEGORY, value: `${id} ${title}` } } : {}),
      ...(description ? { description } : {}),
      activePeriod: isUnreadable ? {} : { ...(start ? { start } : {}), ...(end ? { end } : {}) },
    };
    const add = (part: {
      readonly suffix?: string;
      readonly effect: string;
      readonly kind: string;
      readonly routeIds?: readonly string[];
      readonly stopIds?: readonly string[];
      readonly stopScoped?: false;
      readonly agencyWide?: true;
    }) =>
      alerts.push({
        ...(id ? { id: part.suffix ? `${id}:${part.suffix}` : id } : {}),
        ...common,
        effect: part.effect,
        category: `${CATEGORY}-${part.kind}`,
        routes: part.routeIds ?? [],
        targets: [
          ...(part.stopScoped === false || !part.stopIds?.length
            ? (part.routeIds ?? []).map((routeId) => ({ routeId }))
            : []),
          ...(part.stopIds ?? []).map((stopId) => ({ stopId })),
        ],
        ...(part.stopScoped === false ? { stopScoped: false } : {}),
        ...(part.agencyWide ? { agencyWide: true } : {}),
      });
    const isBoundToStops = isAboutStops && stops.all.length > 0;
    const closesOwnStops = isBoundToStops && !isSystemWide && !routes.closed.length;
    if (isSystemWide) {
      add({ effect: "UNKNOWN_EFFECT", kind: "system", agencyWide: true });
    } else if (isEquipment) {
      add({
        effect: "ACCESSIBILITY_ISSUE",
        kind: "equipment",
        routeIds: routes.all,
        stopIds: stops.all,
      });
    } else if (routes.closed.length) {
      add({
        effect: "NO_SERVICE",
        kind: "routes",
        routeIds: routes.closed,
        stopScoped: false,
      });
      const others = routes.all.filter((routeId) => !routes.closed.includes(routeId));
      if (others.length)
        add({ suffix: "others", effect: "UNKNOWN_EFFECT", kind: "routes", routeIds: others });
    } else if (isBoundToStops) {
      const others = stops.all.filter((stopId) => !stops.closed.includes(stopId));
      if (stops.closed.length)
        add({
          effect: "NO_SERVICE",
          kind: "stops",
          routeIds: routes.all,
          stopIds: stops.closed,
        });
      if (others.length)
        add({
          ...(stops.closed.length ? { suffix: "others" } : {}),
          effect: "UNKNOWN_EFFECT",
          kind: "stops",
          routeIds: routes.all,
          stopIds: others,
        });
    } else {
      add({
        effect: "UNKNOWN_EFFECT",
        // Riders see the stop only in the wording, so rules can rate it below a lost route.
        kind:
          !routes.all.length && !stops.all.length
            ? "unrouted"
            : isAboutStops
              ? "unlisted-stops"
              : "routes",
        routeIds: routes.all,
        stopIds: stops.all,
        ...(stops.all.length ? { stopScoped: false as const } : {}),
      });
    }
    // A flagged stop is shut whatever else the notice says, and other routes may serve it.
    if (stops.closed.length && !closesOwnStops)
      add({
        suffix: "stops",
        effect: "NO_SERVICE",
        kind: "stops",
        routeIds: routes.all,
        stopIds: stops.closed,
      });
  }
  if (!alerts.length && listed.length) throw new Error("No readable flagged alert");
  return { alerts, partial: isPartial };
}
