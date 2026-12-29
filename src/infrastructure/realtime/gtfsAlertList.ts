type Fields = Readonly<Record<string, unknown>>;

/** GTFS-RT `Effect` names. */
const EFFECTS = new Set([
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "SIGNIFICANT_DELAYS",
  "DETOUR",
  "ADDITIONAL_SERVICE",
  "MODIFIED_SERVICE",
  "OTHER_EFFECT",
  "UNKNOWN_EFFECT",
  "STOP_MOVED",
  "NO_EFFECT",
  "ACCESSIBILITY_ISSUE",
]);
const CATEGORY = "gtfs-alert-list";
const INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-5][0-9](?:\.[0-9]{1,3})?Z$/;

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";

/** Whole epoch seconds from 2001 to 2286, so a millisecond or placeholder value is refused. */
const isEpochSeconds = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 1e9 && Number(value) < 1e10;

/** Epoch of a published bound, `undefined` when unstated and NaN when unreadable. */
function instant(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (isEpochSeconds(value)) return value * 1000;
  if (typeof value !== "string" || !INSTANT.test(value)) return Number.NaN;
  const epoch = Date.parse(value);
  const isReal =
    Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 19) === value.slice(0, 19);
  return isReal ? epoch : Number.NaN;
}

/** The records of a bare list, or of a `{status: "success", data: [...]}` answer. */
function records(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  const { status, data } = fields(payload);
  // Any other answer is an outage, never an empty board.
  if (status !== "success" || !Array.isArray(data)) throw new Error("Unrecognized alert list");
  return data;
}

/**
 * Reads a list of alerts that use GTFS-RT's camelCase field names with plain text and
 * ISO or epoch-second times instead of its JSON mapping. Only rider facts leave this function,
 * because such lists can also name the staff who wrote each notice.
 */
export function normalizeGtfsAlertList(payload: unknown, routeIdPattern?: string) {
  const entries = records(payload);
  // Nothing in the format tells a quiet board from a broken export.
  let isPartial = entries.length === 0;
  const alerts: Record<string, unknown>[] = [];
  const ownRoute = routeIdPattern ? new RegExp(routeIdPattern, "u") : undefined;
  let left = 0;
  for (const entry of entries) {
    const item = fields(entry);
    if (item.deletedAt !== undefined && item.deletedAt !== null) {
      left += 1;
      continue;
    }
    const description = text(item.descriptionText);
    const title = text(item.headerText) || description.split("\n")[0]!.trim();
    // One bad record must not hide the others.
    if (!title) {
      isPartial = true;
      continue;
    }
    const published = list(item.informedEntities).map((entity) => ({
      routeId: text(fields(entity).routeId),
      stopId: text(fields(entity).stopId),
    }));
    // A selector without a route may still be about this agency, so it stays.
    const entities = published.filter(
      ({ routeId }) => !routeId || (ownRoute?.test(routeId) ?? true),
    );
    if (published.length && !entities.length) {
      left += 1;
      continue;
    }
    // A selector naming neither covers the whole operator, whatever sits beside it.
    const isOperatorWide = entities.some(({ routeId, stopId }) => !routeId && !stopId);
    const targets = (isOperatorWide ? [] : entities).map(({ routeId, stopId }) => ({
      ...(routeId ? { routeId } : {}),
      ...(stopId ? { stopId } : {}),
    }));
    const stops = targets.filter(({ stopId }) => stopId).length;
    const id = text(item.id);
    const stated = text(item.effect);
    // A closure whose editor forgot the stop must not read as the whole operator shut.
    const isUnplacedLoss = stated === "NO_SERVICE" && !targets.length;
    const effect = EFFECTS.has(stated) && !isUnplacedLoss ? stated : "UNKNOWN_EFFECT";
    // Rules can't see selectors, so the category says when no route or no stop was named.
    const category = !targets.length
      ? `${CATEGORY}-unrouted`
      : stops
        ? undefined
        : `${CATEGORY}-routes`;
    const windows = list(item.activePeriods);
    const periods = windows.length ? windows : [item.activePeriod ?? {}];
    periods.forEach((period, index) => {
      const bounds = fields(period);
      const start = instant(bounds.start);
      const end = instant(bounds.end);
      const isUnreadable =
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        (start !== undefined && end !== undefined && end <= start);
      // A period this reader can't trust is left open, so the notice applies now.
      if (isUnreadable) isPartial = true;
      const iso = (bound: unknown) =>
        isUnreadable || !bound
          ? undefined
          : isEpochSeconds(bound)
            ? new Date(bound * 1000).toISOString()
            : bound;
      const [from, until] = [iso(bounds.start), iso(bounds.end)];
      alerts.push({
        ...(id ? { id: periods.length > 1 ? `${id}:${index}` : id } : {}),
        title,
        ...(description ? { description } : {}),
        effect,
        ...(category ? { category } : {}),
        routes: [...new Set(targets.flatMap(({ routeId }) => routeId ?? []))],
        targets,
        // A route selector beside the stops keeps the notice route-wide.
        ...(stops && stops < targets.length ? { stopScoped: false } : {}),
        activePeriod: {
          ...(from ? { start: from } : {}),
          ...(until ? { end: until } : {}),
        },
      });
    });
  }
  if (!alerts.length && left < entries.length) throw new Error("No readable alert in list");
  return { alerts, partial: isPartial };
}
