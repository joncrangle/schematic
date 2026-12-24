import { hasUnroutedTrip } from "./unroutedTrips";
import * as Schema from "effect/Schema";

const Token = Schema.Union([Schema.String, Schema.Int]);
const Text = Schema.Struct({
  text: Schema.optional(Schema.NullOr(Schema.String)),
  language: Schema.optional(Schema.NullOr(Schema.String)),
});
const Entity = Schema.Struct({
  route_id: Schema.optional(Schema.NullOr(Token)),
  stop_id: Schema.optional(Schema.NullOr(Token)),
  trip_id: Schema.optional(Schema.NullOr(Token)),
});
const Notice = Schema.Struct({
  uuid: Schema.String,
  effect: Schema.optional(Schema.NullOr(Schema.Int)),
  severityLevel: Schema.optional(Schema.NullOr(Schema.Int)),
  header_text: Schema.Array(Text),
  description_text: Schema.optional(Schema.NullOr(Schema.Array(Text))),
  informed_entity: Schema.Array(Entity),
  active_period: Schema.Array(
    Schema.Struct({
      start: Schema.optional(Schema.NullOr(Schema.Int)),
      end: Schema.optional(Schema.NullOr(Schema.Int)),
    }),
  ),
});
/** GTFS-RT `SeverityLevel`; other values stay unstated. */
const SEVERITY = ["UNKNOWN_SEVERITY", "INFO", "WARNING", "SEVERE"];

/** GTFS-RT `Effect` names; the shared numeric table leaves STOP_MOVED unnamed. */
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

/** The last second of year 9999. */
const LAST_SECOND = 253_402_300_799;

const clean = (value: string | number | null | undefined) => String(value ?? "").trim();
type Texts =
  | readonly { readonly text?: string | null; readonly language?: string | null }[]
  | null
  | undefined;
const inLanguage = (items: Texts, language: string) =>
  items?.find((item) => item.language === language && item.text?.trim())?.text?.trim();
/** English wins; any other readable language keeps a notice from reading as blank. */
const pick = (items: Texts) =>
  inLanguage(items, "en") ?? items?.find((item) => item.text?.trim())?.text?.trim() ?? "";

function instant(seconds: number | null | undefined): string | undefined {
  if (seconds == null) return undefined;
  const date = new Date(seconds * 1000);
  if (seconds < 0 || seconds > LAST_SECOND || !Number.isFinite(date.getTime()))
    throw new Error("Invalid advisory period");
  return date.toISOString();
}

/** Reads the public notice list behind a Simplify Transit rider alerts page. */
export function normalizeSimplifyTransitAlerts(payload: unknown) {
  const notices = Schema.decodeUnknownSync(Schema.Array(Notice))(payload);
  const alerts = notices.flatMap((notice) => {
    const id = notice.uuid.trim();
    const title = pick(notice.header_text);
    if (!id || !title) throw new Error("Unreadable advisory");
    const description = pick(notice.description_text);
    const spanishTitle = inLanguage(notice.header_text, "es") ?? title;
    const spanishDescription = inLanguage(notice.description_text, "es") ?? description;
    const hasSpanish = spanishTitle !== title || spanishDescription !== description;
    const published = notice.informed_entity.map((entity) => ({
      routeId: clean(entity.route_id),
      stopId: clean(entity.stop_id),
      tripId: clean(entity.trip_id),
    }));
    // An entity naming no route, stop or trip covers the whole operator.
    const wholeOperator = published.some(
      (entity) => !entity.routeId && !entity.stopId && !entity.tripId,
    );
    const entities = wholeOperator ? [] : published;
    const routes = [
      ...new Set(entities.flatMap((entity) => (entity.routeId ? [entity.routeId] : []))),
    ];
    const targets = entities.flatMap((entity) =>
      entity.routeId || entity.stopId
        ? [
            {
              ...(entity.routeId ? { routeId: entity.routeId } : {}),
              ...(entity.stopId ? { stopId: entity.stopId } : {}),
            },
          ]
        : [],
    );
    const tripIds = [
      ...new Set(entities.flatMap((entity) => (entity.tripId ? [entity.tripId] : []))),
    ];
    const unresolvedTrips = hasUnroutedTrip(entities);
    const severity = SEVERITY[(notice.severityLevel ?? 0) - 1];
    const periods = notice.active_period.length
      ? notice.active_period
      : [{ start: null, end: null }];
    return periods.map((period, index) => {
      const start = instant(period.start);
      const end = instant(period.end);
      if (start && end && end <= start) throw new Error("Reversed advisory period");
      return {
        id: periods.length > 1 ? `${id}:${index}` : id,
        title,
        ...(description ? { description } : {}),
        ...(hasSpanish
          ? {
              spanishCopy: {
                title: spanishTitle,
                ...(spanishDescription ? { description: spanishDescription } : {}),
              },
            }
          : {}),
        routes,
        targets,
        tripIds,
        ...(severity ? { severity } : {}),
        tripScoped: entities.length > 0 && entities.every((entity) => Boolean(entity.tripId)),
        ...(unresolvedTrips ? { unresolvedTrips: true } : {}),
        effect: EFFECTS[(notice.effect ?? 0) - 1] ?? "UNKNOWN_EFFECT",
        activePeriod: { ...(start ? { start } : {}), ...(end ? { end } : {}) },
      };
    });
  });
  // The rider page renders this list, so an empty array is a quiet board.
  return { alerts, partial: false };
}
