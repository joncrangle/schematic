import * as Schema from "effect/Schema";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const RouteRef = Schema.Struct({ mode: Text, shortName: Text });
const StopRef = Schema.Struct({
  gtfsId: Text,
  name: Text,
  vehicleMode: Text,
  locationType: Text,
});
/** One member of the `AlertEntity` union, with the fields each type is asked for. */
const Entity = Schema.Struct({
  __typename: Schema.String,
  ...StopRef.fields,
  ...RouteRef.fields,
  routeType: Schema.optional(Schema.NullOr(Schema.Int)),
  route: Schema.optional(Schema.NullOr(RouteRef)),
  trip: Schema.optional(Schema.NullOr(Schema.Struct({ route: RouteRef }))),
});
const Row = Schema.Struct({
  id: Schema.String,
  alertHeaderText: Schema.NullOr(Schema.String),
  alertDescriptionText: Schema.NullOr(Schema.String),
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

interface Coverage {
  readonly modes: readonly string[];
  /** GTFS route types that are known to be another mode, basic and extended. */
  readonly isOtherRouteType: (type: number) => boolean;
}
const COVERAGE = {
  subway: {
    modes: ["SUBWAY"],
    isOtherRouteType: (type) =>
      [0, 2, 3, 4, 5, 6, 7, 11, 12].includes(type) ||
      (type >= 200 && type < 300) ||
      (type >= 700 && type < 1000),
  },
  bus: {
    modes: ["BUS", "COACH", "TROLLEYBUS"],
    isOtherRouteType: (type) =>
      [0, 1, 2, 4, 5, 6, 7, 12].includes(type) ||
      (type >= 100 && type < 200) ||
      (type >= 400 && type < 500) ||
      (type >= 900 && type < 1400),
  },
} satisfies Record<string, Coverage>;

type Scope = { route: string } | { stop: typeof StopRef.Type } | "network" | "other";

function routeScope({ modes }: Coverage, route: typeof RouteRef.Type | null | undefined): Scope {
  if (!route?.mode) return "network";
  if (!modes.includes(route.mode)) return "other";
  return route.shortName ? { route: route.shortName } : "network";
}

function stopScope({ modes }: Coverage, stop: typeof StopRef.Type | null | undefined): Scope {
  if (!stop) return "network";
  // A station's mode is drawn from all its bays, so one shared by both modes reports either.
  if (stop.vehicleMode && !modes.includes(stop.vehicleMode) && stop.locationType !== "STATION")
    return "other";
  return stop.gtfsId && stop.name ? { stop } : "network";
}

/** What one entity says the alert covers. Anything it doesn't say plainly is the whole network. */
function scopeOf(coverage: Coverage, entity: typeof Entity.Type): Scope {
  switch (entity.__typename) {
    case "Route":
      return routeScope(coverage, entity);
    case "Stop":
      return stopScope(coverage, entity);
    case "Pattern":
    case "StopOnRoute":
    case "Trip":
      return routeScope(coverage, entity.route);
    case "StopOnTrip":
      return routeScope(coverage, entity.trip?.route);
    case "RouteType":
      return typeof entity.routeType === "number" && coverage.isOtherRouteType(entity.routeType)
        ? "other"
        : "network";
    default:
      return "network";
  }
}

const instant = (seconds: number) => new Date(seconds * 1000).toISOString();
/** Planner ids are `FEED:id`; the part after the feed is the static one. */
const staticId = (id: string) => id.slice(id.indexOf(":") + 1);

/**
 * Reads an OpenTripPlanner `alerts` query for one mode of a planner that carries several. A row is
 * dropped only when every entity positively names another mode. A row that can't be read leaves
 * the read partial.
 */
export function normalizeOpenTripPlannerAlerts(payload: unknown, mode: keyof typeof COVERAGE) {
  const coverage = COVERAGE[mode];
  const document = Schema.decodeUnknownSync(Document)(payload);
  // GraphQL answers 200 for a failed resolver, which must not read as a quiet board.
  if (document.errors?.length) throw new Error("OpenTripPlanner returned errors");
  const rows = document.data.alerts;
  let unread = 0;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeRow(value);
    const row = decoded._tag === "Some" ? decoded.value : undefined;
    const header = row?.alertHeaderText?.trim();
    const description = row?.alertDescriptionText?.trim() || header;
    if (!row || !description) {
      unread++;
      return [];
    }
    const scopes = row.entities.map((entity) => scopeOf(coverage, entity));
    if (scopes.length && scopes.every((scope) => scope === "other")) return [];
    const isNetwork = !scopes.length || scopes.includes("network");
    const routes = isNetwork
      ? []
      : [...new Set(scopes.flatMap((s) => (typeof s === "object" && "route" in s ? s.route : [])))];
    const stops = isNetwork
      ? []
      : scopes.flatMap((s) => (typeof s === "object" && "stop" in s ? [s.stop] : []));
    const isAccess = row.alertEffect === "ACCESSIBILITY_ISSUE";
    // An alert that names a line covers it; only one naming stations alone is held to them.
    const stopScoped = !routes.length && stops.length > 0;
    return [
      {
        id: row.id,
        title: header || description,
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
