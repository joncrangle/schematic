import * as Schema from "effect/Schema";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Entity = Schema.Struct({
  gtfsStopId: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
  gtfsRouteId: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
  globalRouteSettingId: Schema.optional(Schema.NullOr(Schema.Int)),
});
const Notice = Schema.Struct({
  causeText: Text,
  effectId: Schema.optional(Schema.NullOr(Schema.Int)),
  severity: Schema.optional(Schema.NullOr(Schema.Int)),
  activePeriodStart: Text,
  activePeriodEnd: Text,
  activePeriodDescription: Text,
  headerText: Text,
  fullDescriptionText: Text,
  moreInfoUrl: Text,
  effectedEntities: Schema.Array(Entity),
});
const Envelope = Schema.Struct({ success: Schema.Literal(true), result: Schema.Array(Notice) });

/** GTFS-RT `Effect` names, which the vendor's numeric effects follow. */
const EFFECTS = [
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
];
/** GTFS-RT `SeverityLevel` names; other values stay unstated. */
const SEVERITY = ["UNKNOWN_SEVERITY", "INFO", "WARNING", "SEVERE"];

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/u;

/**
 * A local wall-clock stamp for the shared decoder, which resolves it in the agency zone. A date
 * that ends at midnight is the last day the rider page lists, so its end runs through that day.
 */
function wallClock(value: string | null | undefined, end: boolean): string | undefined {
  const stamp = value?.trim();
  if (!stamp) return undefined;
  const parts = WALL_CLOCK.exec(stamp);
  if (!parts) throw new Error("Invalid advisory period");
  const date = new Date(`${stamp}.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== stamp)
    throw new Error("Invalid advisory period");
  const wholeDay = end && parts[4] === "00" && parts[5] === "00" && parts[6] === "00";
  return new Date(date.getTime() + (wholeDay ? 86_400_000 : 0)).toISOString();
}

/**
 * Reads the public service-alert list behind an eTransit rider tracker. Entities name only the
 * vendor's route setting id, so `routeIds` maps each to a static route id, or to `null` for a
 * route outside the feed. An id the map lacks, or an entity naming nothing, covers the whole
 * operator rather than going unseen.
 */
export function normalizeEtransitServiceAlerts(
  payload: unknown,
  routeIds: Readonly<Record<string, string | null>> = {},
) {
  const { result } = Schema.decodeUnknownSync(Envelope)(payload);
  const alerts = result.flatMap((notice) => {
    const title = notice.headerText?.trim();
    const body =
      (notice.fullDescriptionText?.trim() || notice.activePeriodDescription?.trim()) ?? "";
    if (!title && !body) throw new Error("Unreadable advisory");
    let whole = notice.effectedEntities.length === 0;
    const routes = new Set<string>();
    const stops = new Set<string>();
    let foreign = 0;
    for (const entity of notice.effectedEntities) {
      const stop = entity.gtfsStopId == null ? "" : String(entity.gtfsStopId).trim();
      const route = entity.gtfsRouteId == null ? "" : String(entity.gtfsRouteId).trim();
      const setting = entity.globalRouteSettingId;
      if (stop) stops.add(stop);
      if (route) routes.add(route);
      else if (setting != null) {
        const mapped = routeIds[String(setting)];
        if (typeof mapped === "string") routes.add(mapped);
        else if (mapped === null) foreign += 1;
        else whole = true;
      } else if (!stop) whole = true;
    }
    // Every entity names a route outside this feed, so the notice is not about this network.
    if (!whole && routes.size === 0 && stops.size === 0 && foreign > 0) return [];
    const start = wallClock(notice.activePeriodStart, false);
    const end = wallClock(notice.activePeriodEnd, true);
    const severity = SEVERITY[(notice.severity ?? 0) - 1];
    const link = notice.moreInfoUrl?.trim();
    return [
      {
        title: title || body,
        description: [body !== title ? body : "", link ?? ""].filter(Boolean).join("\n"),
        effect: EFFECTS[(notice.effectId ?? 0) - 1] ?? "UNKNOWN_EFFECT",
        ...(notice.causeText?.trim() ? { category: notice.causeText.trim() } : {}),
        ...(severity ? { severity } : {}),
        ...(whole
          ? { affectsAllRoutes: true, agencyWide: true }
          : { routes: [...routes], targets: [...stops].map((stopId) => ({ stopId })) }),
        activePeriod: { ...(start ? { start } : {}), ...(end ? { end } : {}) },
      },
    ];
  });
  // The rider tracker renders this list alone, so an empty array is a quiet board.
  return { alerts, partial: false };
}
