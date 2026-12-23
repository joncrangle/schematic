import * as Schema from "effect/Schema";

const Entity = Schema.Struct({
  __typename: Schema.String,
  gtfsId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  shortName: Schema.optional(Schema.NullOr(Schema.String)),
  mode: Schema.optional(Schema.NullOr(Schema.String)),
  vehicleMode: Schema.optional(Schema.NullOr(Schema.String)),
});
const Row = Schema.Struct({
  id: Schema.String,
  alertHeaderText: Schema.NullOr(Schema.String),
  alertDescriptionText: Schema.String,
  alertEffect: Schema.NullOr(Schema.String),
  effectiveStartDate: Schema.NullOr(Schema.Int),
  effectiveEndDate: Schema.NullOr(Schema.Int),
  entities: Schema.Array(Entity),
});
const decodeRow = Schema.decodeUnknownOption(Row);
const Document = Schema.Struct({
  errors: Schema.optional(Schema.Array(Schema.Unknown)),
  data: Schema.Struct({ alerts: Schema.Array(Schema.Unknown) }),
});

const instant = (seconds: number) => new Date(seconds * 1000).toISOString();
/** Planner ids are `FEED:id`; the part after the feed is the static one. */
const staticId = (id: string) => id.slice(id.indexOf(":") + 1);

/**
 * Reads an OpenTripPlanner `alerts` query for a subway operator that shares its planner with
 * buses. A row is kept when it names a subway line or station, or names nothing. A row that
 * can't be read leaves the read partial.
 */
export function normalizeOpenTripPlannerSubwayAlerts(payload: unknown) {
  const document = Schema.decodeUnknownSync(Document)(payload);
  // GraphQL answers 200 for a failed resolver, which must not read as a quiet board.
  if (document.errors?.length) throw new Error("OpenTripPlanner returned errors");
  const rows = document.data.alerts;
  let unread = 0;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeRow(value);
    const row = decoded._tag === "Some" ? decoded.value : undefined;
    const description = row?.alertDescriptionText.trim();
    if (!row || !description) {
      unread++;
      return [];
    }
    const { entities } = row;
    if (
      entities.length &&
      !entities.some((entity) => entity.mode === "SUBWAY" || entity.vehicleMode === "SUBWAY")
    )
      return [];
    const routes = entities.flatMap((entity) =>
      entity.__typename === "Route" && entity.mode === "SUBWAY" && entity.shortName
        ? [entity.shortName]
        : [],
    );
    const stops = entities.flatMap((entity) =>
      entity.__typename === "Stop" && entity.gtfsId && entity.name ? [entity] : [],
    );
    const isAccess = row.alertEffect === "ACCESSIBILITY_ISSUE";
    // An alert that names a line covers it; only one naming stations alone is held to them.
    const stopScoped = !routes.length && stops.length > 0;
    return [
      {
        id: row.id,
        title: row.alertHeaderText?.trim() || description,
        description,
        category: isAccess ? "accessibility" : "service",
        effect: row.alertEffect ?? "UNKNOWN_EFFECT",
        ...(row.effectiveStartDate === null ? {} : { start_time: instant(row.effectiveStartDate) }),
        ...(row.effectiveEndDate === null ? {} : { expires_at: instant(row.effectiveEndDate) }),
        ...(routes.length ? { routes } : {}),
        ...(stops.length ? { stops: stops.map((stop) => stop.name!) } : {}),
        ...(stopScoped
          ? { targets: stops.map((stop) => ({ stopId: staticId(stop.gtfsId!) })) }
          : {}),
        stopScoped,
      },
    ];
  });
  if (unread > 0 && unread === rows.length) throw new Error("Unreadable OpenTripPlanner alerts");
  return { alerts, partial: unread > 0 };
}
