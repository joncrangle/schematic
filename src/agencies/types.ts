import type {
  TripTerminalLookup,
  TripDirectionLookup,
  TripRouteLookup,
} from "~/domain/surface/boarding";
import * as Schema from "effect/Schema";

import { SeveritySchema } from "~/domain/severitySchema";
import { lookupLocaleTag, type UiLocale } from "~/domain/locale";
import type { RequestScopedEffectCache } from "~/domain/requestScopedEffectCache";
import type { HostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";

export const NonBlankStringSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.trim().length > 0 ? undefined : "must contain at least one non-whitespace character",
  ),
);
const LocaleSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) => {
    try {
      Intl.getCanonicalLocales(value);
      return undefined;
    } catch {
      return "must be a valid BCP 47 locale";
    }
  }),
);
// Constructing an Intl.DateTimeFormat is the dearest step of manifest
// validation, and a manifest repeats a handful of zones hundreds of times.
const validTimeZones = new Set<string>();
const TimeZoneSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) => {
    if (validTimeZones.has(value)) return undefined;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
      validTimeZones.add(value);
      return undefined;
    } catch {
      return "must be a valid IANA time zone";
    }
  }),
);
const FiniteNumberSchema = Schema.Finite;
const PositiveFiniteNumberSchema = FiniteNumberSchema.check(Schema.isGreaterThan(0));
const NonNegativeFiniteNumberSchema = FiniteNumberSchema.check(Schema.isGreaterThanOrEqualTo(0));
const LatitudeSchema = FiniteNumberSchema.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const LongitudeSchema = FiniteNumberSchema.check(Schema.isBetween({ minimum: -180, maximum: 180 }));
const NonEmptyStringArraySchema = Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1));

function duplicateValues(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}

function duplicateIssue(
  path: readonly PropertyKey[],
  values: readonly string[],
): Schema.FilterIssue[] {
  return duplicateValues(values).map((value) => ({
    path,
    issue: `duplicate value "${value}"`,
  }));
}

/**
 * Agency provider contract, core-owned.
 *
 * Every data shape here is an Effect Schema: the schema is the single
 * source of truth and the plain type is derived via `Schema.Type<typeof …>`,
 * so compile-time types and wire validation cannot drift. Function-bearing
 * shapes (ProviderRuntimeContext, AgencyProvider) stay plain interfaces.
 * Providers import these; core never imports providers except via registry.
 */

export const BoundingBoxSchema = Schema.Struct({
  minLat: LatitudeSchema,
  maxLat: LatitudeSchema,
  minLon: LongitudeSchema,
  maxLon: LongitudeSchema,
}).check(
  Schema.makeFilter((box) => {
    const issues: Schema.FilterIssue[] = [];
    if (box.minLat > box.maxLat) {
      issues.push({ path: ["minLat"], issue: "must be less than or equal to maxLat" });
    }
    if (box.minLon > box.maxLon) {
      issues.push({ path: ["minLon"], issue: "must be less than or equal to maxLon" });
    }
    return issues;
  }),
);
export type BoundingBox = Schema.Schema.Type<typeof BoundingBoxSchema>;

export const TransitModeSchema = Schema.Union([
  Schema.Literal("subway"),
  Schema.Literal("ferry"),
  Schema.Literal("rail"),
  Schema.Literal("streetcar"),
  Schema.Literal("bus"),
  Schema.Literal("express"),
]);
export type TransitMode = Schema.Schema.Type<typeof TransitModeSchema>;

const DirectionInferenceModeSchema = Schema.Union([
  Schema.Literal("east-west"),
  Schema.Literal("north-south"),
]);

const RouteTypeRuleSchema = Schema.Struct({
  routeType: TransitModeSchema,
  routeIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  minId: Schema.optional(Schema.Int),
  maxId: Schema.optional(Schema.Int),
}).check(
  Schema.makeFilter((rule) => {
    const issues: Schema.FilterIssue[] = [];
    if (!rule.routeIds && rule.minId === undefined && rule.maxId === undefined) {
      issues.push({
        path: [],
        issue: "must declare routeIds, minId, or maxId as a matcher",
      });
    }
    if (rule.minId !== undefined && rule.maxId !== undefined && rule.minId > rule.maxId) {
      issues.push({ path: ["minId"], issue: "must be less than or equal to maxId" });
    }
    if (rule.routeIds && duplicateValues(rule.routeIds).length > 0) {
      issues.push(...duplicateIssue(["routeIds"], rule.routeIds));
    }
    return issues;
  }),
);

/** Declarative policy for provider-specific route and bearing interpretation. */
export const RouteInterpretationConfigSchema = Schema.Struct({
  routeTypeRules: Schema.optional(Schema.Array(RouteTypeRuleSchema)),
  directionInference: Schema.optional(
    Schema.Struct({
      default: Schema.optional(DirectionInferenceModeSchema),
      routeOverrides: Schema.optional(Schema.Record(Schema.String, DirectionInferenceModeSchema)),
      /** North-south feeds where direction_id 0 means southbound and 1 means northbound. */
      invertNorthSouth: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type RouteInterpretationConfig = Schema.Schema.Type<typeof RouteInterpretationConfigSchema>;

export const StationRouteTypeSchema = Schema.Union([
  Schema.Literal("subway"),
  Schema.Literal("ferry"),
  Schema.Literal("rail"),
  Schema.Literal("streetcar"),
  Schema.Literal("bus"),
]);
export type StationRouteType = Schema.Schema.Type<typeof StationRouteTypeSchema>;

/** Declarative configuration for an agency's geographic station-arrivals port. */
export const StationServiceConfigSchema = Schema.Struct({
  routeType: StationRouteTypeSchema,
  /** Whether each served line should render as its own station card. */
  splitByLine: Schema.optional(Schema.Boolean),
  /**
   * `false` when the realtime feeds leave out some of this mode's departures:
   * no predictions at all, or none until a trip has started. Its cards say only
   * tracked departures appear instead of reading an empty board as no service.
   */
  livePredictions: Schema.optional(Schema.Boolean),
  /**
   * Lines whose arriving vehicles were seen to leave again from the same
   * terminal, in a mode where Core does not assume it. An arrival there stands
   * in for a departure while the line lists none.
   */
  turnaroundLineIds: Schema.optional(Schema.NonEmptyArray(Schema.String)),
  /**
   * The one feed kind this mode's boards read, where the agency's other arrival feeds would answer
   * wrongly or cost more. Those still serve routes and Nearby.
   */
  boardFeed: Schema.optional(Schema.Literal("station_departures")),
  /**
   * Nearby and Saved list this mode's stations instead of its routes, for boards that say
   * what a route card can't, such as a cancelled sailing.
   */
  nearbyCards: Schema.optional(Schema.Literal(true)),
});
export type StationServiceConfig = Schema.Schema.Type<typeof StationServiceConfigSchema>;

/**
 * One agency may serve station panels in more than one mode (GRT serves ION
 * light rail as `rail` and its terminals as `bus`). The manifest accepts a
 * single entry or a non-empty array with unique route types; a single entry
 * decodes unchanged so existing manifests keep working.
 */
export const StationServiceSchema = Schema.Union([
  StationServiceConfigSchema,
  Schema.Array(StationServiceConfigSchema)
    .check(Schema.isMinLength(1))
    .check(
      Schema.makeFilter((services) =>
        duplicateValues(services.map((service) => service.routeType)).length > 0
          ? duplicateIssue(
              [],
              services.map((service) => service.routeType),
            )
          : undefined,
      ),
    ),
]);
export type StationService = Schema.Schema.Type<typeof StationServiceSchema>;

/**
 * Normalizes the manifest's stationService into its array form. Single-entry
 * manifests decode as a lone object and behave exactly as before; multi-mode
 * agencies fan out one stations source per entry.
 */
export function normalizeStationServices(
  service: StationService | undefined,
): readonly StationServiceConfig[] {
  if (service === undefined) return [];
  if (typeof service === "object" && "routeType" in service) return [service];
  return service;
}

/** Optional per-agency proximity policy; Core supplies safe defaults. */
export const ProximityConfigSchema = Schema.Struct({
  radiusMeters: PositiveFiniteNumberSchema,
  bucketMeters: PositiveFiniteNumberSchema,
}).check(
  Schema.makeFilter((config) =>
    config.bucketMeters <= config.radiusMeters
      ? undefined
      : { path: ["bucketMeters"], issue: "must be less than or equal to radiusMeters" },
  ),
);
export type ProximityConfig = Schema.Schema.Type<typeof ProximityConfigSchema>;

export const AgencyScopeSchema = Schema.Union([
  Schema.Literal("regional"),
  Schema.Literal("national"),
  Schema.Literal("international"),
]);
export type AgencyScope = Schema.Schema.Type<typeof AgencyScopeSchema>;

export const AgencyJurisdictionSchema = Schema.Struct({
  country: NonBlankStringSchema,
  region: Schema.optional(NonBlankStringSchema),
  coverage: Schema.optional(Schema.Array(NonBlankStringSchema)),
});
export type AgencyJurisdiction = Schema.Schema.Type<typeof AgencyJurisdictionSchema>;

export const HttpUrlSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0
        ? undefined
        : "must be an HTTP or HTTPS URL with a hostname";
    } catch {
      return "must be a valid HTTP or HTTPS URL";
    }
  }),
);
export type HttpUrl = Schema.Schema.Type<typeof HttpUrlSchema>;

export const FeedAuthSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("none") }),
  Schema.Struct({
    type: Schema.Literal("query_param"),
    parameterName: NonBlankStringSchema,
    secretName: Schema.optional(NonBlankStringSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("header"),
    headerName: NonBlankStringSchema,
    /** Sent before the secret, for a stored key without it. Absent sends the secret as it is. */
    scheme: Schema.optional(Schema.Literal("Bearer")),
    secretName: Schema.optional(NonBlankStringSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("custom"),
    scheme: Schema.Literal("sha256-minute"),
    keySecretName: NonBlankStringSchema,
    secretName: NonBlankStringSchema,
    keyParameter: NonBlankStringSchema,
    signatureParameter: NonBlankStringSchema,
  }),
  /** Trades a username and password for a temporary token, sent as a form field in a POST. */
  Schema.Struct({
    type: Schema.Literal("token_login"),
    loginUrl: HttpUrlSchema.check(
      Schema.makeFilter((url) => (url.startsWith("https:") ? undefined : "must use HTTPS")),
    ),
    usernameSecretName: NonBlankStringSchema,
    /** The password's secret. */
    secretName: NonBlankStringSchema,
    /** Field of the login's JSON answer that holds the token. */
    responseTokenField: NonBlankStringSchema,
    /** Form field that carries the token to the feed. */
    tokenField: NonBlankStringSchema,
    /** Most logins any 24 hours may see, across every isolate and refresh job. */
    maxLoginsPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  }),
]);
export type FeedAuth = Schema.Schema.Type<typeof FeedAuthSchema>;

/** Explicit HTTP content-negotiation overrides supported by GTFS-RT adapters. */
export const FeedAcceptSchema = Schema.Union([
  Schema.Literal("*/*"),
  Schema.Literal("application/octet-stream"),
  Schema.Literal("application/protocol-buffer"),
  Schema.Literal("text/plain"),
]);
export type FeedAccept = Schema.Schema.Type<typeof FeedAcceptSchema>;

export const RealtimeFeedKindSchema = Schema.Union([
  Schema.Literal("vehicle_positions"),
  Schema.Literal("trip_updates"),
  /** Optional mode-specific trip feed used by station proximity adapters. */
  Schema.Literal("station_trip_updates"),
  /** Optional per-stop JSON departures feed used by station proximity adapters. */
  Schema.Literal("station_departures"),
  /** Generic NextBus/UmoIQ endpoint used as a declared realtime fallback. */
  Schema.Literal("nextbus"),
  /** Vendor-hosted Tmix AnyRide endpoint. */
  Schema.Literal("tmix_anyride"),
  Schema.Literal("zenbus"),
  Schema.Literal("tsimobile"),
  /** Encrypted network-wide train map with station-local times; see `TrainMapGtfsIndex`. */
  Schema.Literal("train_map"),
  Schema.Literal("swiftly"),
  Schema.Literal("transloc"),
  /** Downtowner rider map: one vehicle document and per-stop countdowns. */
  Schema.Literal("downtowner"),
  /** ETA SPOT rider service, for tenants that publish no GTFS-Realtime export. */
  Schema.Literal("etaspot"),
  /** ETA SPOT rider boards beside its GTFS-Realtime export, which lists only each bus's current trip. */
  Schema.Literal("etaspot_boards"),
  /** OpenTripPlanner GraphQL stop departures, for operators whose GTFS-RT omits a mode. */
  Schema.Literal("opentripplanner"),
  Schema.Literal("samsara_boards"),
  Schema.Literal("cityway"),
  /** BusWhere rider JSON, one document a route. */
  Schema.Literal("buswhere"),
  /** Peak Transit rider JSON, for an operator that publishes no GTFS-Realtime export. */
  Schema.Literal("peak_transit"),
  /** Cadavl SWIV rider JSON: one vehicle document and per-stop boards. */
  Schema.Literal("cadavl_swiv"),
  Schema.Literal("passio"),
  /** Passio per-stop departure boards, declared beside GTFS-RT vehicle positions. */
  Schema.Literal("passio_boards"),
  Schema.Literal("hubup"),
  Schema.Literal("bustime"),
  /** Connexionz per-stop estimates and route positions, joined to published schedules. */
  Schema.Literal("connexionz"),
  Schema.Literal("connexionz_boards"),
  Schema.Literal("tripspark"),
  /** Per-stop boards of a TripSpark (Trapeze) InfoWeb trip planner, joined to published schedules. */
  Schema.Literal("infoweb"),
  /** Per-stop boards of a CoachTracker rider site, joined to published schedules. */
  Schema.Literal("coachtracker_boards"),
  /** One HTML arrivals page per stop, joined to published schedules. */
  Schema.Literal("arrival_pages"),
  /** Live countdowns asked for one route at one stop, joined to published schedules. */
  Schema.Literal("route_stop_etas"),
  /** RTPredictions JSON: one board per stop naming static trips, and a fleet document. */
  Schema.Literal("rt_predictions"),
  Schema.Literal("webwatch"),
  Schema.Literal("fleet_integrations"),
  /** Per-terminal ferry sailing boards keyed by operator terminal codes. */
  Schema.Literal("ferry_sailing_boards"),
  /** A ferry timetable, its cancellations and the live fleet, joined by terminal and time. */
  Schema.Literal("ferry_vessel_sailings"),
]);
export type RealtimeFeedKind = Schema.Schema.Type<typeof RealtimeFeedKindSchema>;

/** GTFS-RT vehicle fields an upstream feed declares unreliable. */
export const RealtimeVehicleFieldSchema = Schema.Union([
  Schema.Literal("speed"),
  Schema.Literal("occupancy_status"),
  /** For a feed that doesn't count from the first stop of the vehicle's own route. */
  Schema.Literal("current_stop_sequence"),
]);
export type RealtimeVehicleField = Schema.Schema.Type<typeof RealtimeVehicleFieldSchema>;

/**
 * How a feed's duplicate vehicle fixes are reduced. `collapse-by-trip` keeps one fix per trip.
 * `current-leg` drops a through vehicle's listing on a line it is not running now.
 */
export const DuplicateVehicleFixesSchema = Schema.Literals(["collapse-by-trip", "current-leg"]);
export type DuplicateVehicleFixes = Schema.Schema.Type<typeof DuplicateVehicleFixesSchema>;

/**
 * How an AnyRide feed's duplicate vehicle fixes are reduced to one. AnyRide
 * locates a bus through the call that names it, so the same physical bus is
 * also reachable through its next trip's call and reports an identical fix.
 */
export const TmixDuplicateVehicleFixesSchema = Schema.Literal("collapse-by-fix");
export type TmixDuplicateVehicleFixes = Schema.Schema.Type<typeof TmixDuplicateVehicleFixesSchema>;

const AnyRideProfileValueSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    /^[A-Za-z0-9_.-]+$/.test(value)
      ? undefined
      : "must be a header-safe token of letters, digits, '_', '.' or '-'",
  ),
);

/**
 * AnyRide data and display profiles. The tenant's web app copies both from
 * `GetConfigOptions` into request headers, and the data profile changes which
 * departures a stop returns, so a declared profile is part of the wire contract.
 */
export const AnyRideProfileSchema = Schema.Struct({
  /** Sent as the `anyride-profile-data` request header. */
  data: AnyRideProfileValueSchema,
  /** Sent as the `anyride-profile-display` request header. */
  display: Schema.optional(AnyRideProfileValueSchema),
});
export type AnyRideProfile = Schema.Schema.Type<typeof AnyRideProfileSchema>;

export const JsonAlertParserSchema = Schema.Union([
  Schema.Literal("generic-alert-feed"),
  Schema.Literal("everbridge-messages"),
  Schema.Literal("component-service-notices"),
  Schema.Literal("cms-collapsible-notices"),
  Schema.Literal("content-fragment-notices"),
  Schema.Literal("normalized-alert-feed"),
  Schema.Literal("tripspark-advisories"),
  Schema.Literal("i3-service-status"),
  Schema.Literal("mapstrat-broadcast"),
  Schema.Literal("transloc-messages"),
  Schema.Literal("tripshot-rider-notices"),
  Schema.Literal("service-message-list"),
  Schema.Literal("bustime-service-bulletins"),
  Schema.Literal("scored-service-alerts"),
  Schema.Literal("peak-transit-notices"),
  Schema.Literal("rt-service-alerts"),
  Schema.Literal("etaspot-announcements"),
  Schema.Literal("downtowner-announcements"),
  Schema.Literal("opentripplanner-subway-alerts"),
  Schema.Literal("opentripplanner-bus-alerts"),
  Schema.Literal("hubup-service-alerts"),
  Schema.Literal("simplify-transit-alerts"),
  Schema.Literal("gtfs-alert-list"),
  Schema.Literal("flagged-service-alerts"),
  Schema.Literal("etransit-service-alerts"),
  Schema.Literal("eum-search-advisories"),
  Schema.Literal("rendered-advisory-board"),
  Schema.Literal("attribute-advisories"),
  Schema.Literal("keyed-service-notices"),
  Schema.Literal("bucketed-transit-alerts"),
  Schema.Literal("jsonapi-transit-notices"),
  Schema.Literal("infopoint-public-messages"),
  Schema.Literal("connexionz-service-alerts"),
  Schema.Literal("infoweb-notices"),
  Schema.Literal("wordpress-service-changes"),
  Schema.Literal("equipment-outages"),
]);
export type JsonAlertParser = Schema.Schema.Type<typeof JsonAlertParserSchema>;

export const WebAlertParserSchema = Schema.Union([
  Schema.Literal("ghd-news-service-advisories"),
  Schema.Literal("heading-service-notices"),
  Schema.Literal("service-announcement-board"),
  Schema.Literal("route-notice-index"),
  Schema.Literal("route-status-table"),
  Schema.Literal("bustime-text-bulletins"),
  Schema.Literal("disruption-details-table"),
  Schema.Literal("stop-closure-table"),
  Schema.Literal("route-station-advisories"),
  Schema.Literal("calendar-posting-advisories"),
  Schema.Literal("connexionz-service-calendar"),
  Schema.Literal("route-alert-cards"),
  Schema.Literal("route-footer-alert-cards"),
  Schema.Literal("news-flash-notices"),
  Schema.Literal("current-advisory-accordion"),
  Schema.Literal("route-accordion-alerts"),
  Schema.Literal("opencities-notices"),
  Schema.Literal("drupal-alert-list"),
  Schema.Literal("elementor-post-loop"),
  Schema.Literal("elementor-accordion-notices"),
  Schema.Literal("dated-alert-paragraphs"),
  Schema.Literal("rider-alert-drawer"),
  Schema.Literal("notice-blocks"),
  Schema.Literal("notice-list"),
]);
export type WebAlertParser = Schema.Schema.Type<typeof WebAlertParserSchema>;

const AlertWireFormatSchema = Schema.Union([Schema.Literal("protobuf"), Schema.Literal("json")]);

const JsonKeysSchema = Schema.Literal("pascal-case");
/** Trip and vehicle feeds also read eTransit rider JSON, which is not GTFS-RT JSON at all. */
const FeedJsonKeysSchema = Schema.Union([JsonKeysSchema, Schema.Literal("etransit")]);

/** Timestamp semantics for non-standard JSON alert feeds. */
export const JsonAlertTimestampModeSchema = Schema.Union([
  Schema.Literal("iso8601"),
  Schema.Literal("agency-local-wall-clock"),
]);
export type JsonAlertTimestampMode = Schema.Schema.Type<typeof JsonAlertTimestampModeSchema>;

const RssMaxAgeMinutesSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 525_600 }));
/** Anchored at both ends, so a pattern for `801` never takes `1801`. */
const RouteIdPatternSchema = Schema.String.check(
  Schema.makeFilter((pattern) => {
    try {
      new RegExp(pattern, "u");
    } catch {
      return "must be a valid regular expression";
    }
    return /^\^.+\$$/.test(pattern) ? undefined : "must start with ^ and end with $";
  }),
);

const IncidentIdentityPatternSchema = Schema.String.check(
  Schema.makeFilter((pattern) => {
    if (pattern.length > 256) {
      return { path: [], issue: "must be at most 256 characters" };
    }
    try {
      new RegExp(pattern);
    } catch {
      return { path: [], issue: "must be a valid regular expression" };
    }
    return countCaptureGroups(pattern) === 1
      ? undefined
      : { path: [], issue: "must contain exactly one capture group" };
  }),
);

export const AlertRuntimeTargetSchema = Schema.Union([
  Schema.Literal("cloudflare"),
  Schema.Literal("self-hosted"),
]);
export type AlertRuntimeTarget = Schema.Schema.Type<typeof AlertRuntimeTargetSchema>;

const PublicationReferenceSchema = Schema.Struct({
  /** Fixed year verified from an authoritative publication, never the poll year. */
  publicationYear: Schema.Int.check(Schema.isBetween({ minimum: 2020, maximum: 2050 })),
  validFrom: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  validThrough: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
}).check(
  Schema.makeFilter((reference) =>
    (() => {
      const validDate = (value: string) => {
        const [year, month, day] = value.split("-").map(Number);
        const parsed = new Date(Date.UTC(year!, month! - 1, day));
        return (
          parsed.getUTCFullYear() === year &&
          parsed.getUTCMonth() === month! - 1 &&
          parsed.getUTCDate() === day
        );
      };
      return validDate(reference.validFrom) &&
        validDate(reference.validThrough) &&
        reference.validFrom.startsWith(`${reference.publicationYear}-`) &&
        reference.validThrough.startsWith(`${reference.publicationYear}-`) &&
        reference.validFrom <= reference.validThrough
        ? undefined
        : { path: ["validThrough"], issue: "must be a valid date on or after validFrom" };
    })(),
  ),
);

const alertSourceCommonFields = {
  /** Minimum interval between upstream reads, shared with realtime consumers. */
  pollIntervalSeconds: Schema.optional(PositiveFiniteNumberSchema),
  /** A successful read still cannot establish agency-wide advisory completeness. */
  coverage: Schema.optional(Schema.Literal("partial")),
  /** BCP-47 language of operator-authored alert text, when the source is single-language. */
  language: Schema.optional(LocaleSchema),
  /** Groups translations of one logical source so Core can choose one variant. */
  languageGroup: Schema.optional(NonBlankStringSchema),
  devProxyPrefix: Schema.optional(NonBlankStringSchema),
  auth: Schema.optional(FeedAuthSchema),
  enabled: Schema.optional(Schema.Boolean),
  runtimes: Schema.optional(Schema.Array(AlertRuntimeTargetSchema)),
  disabledReason: Schema.optional(NonBlankStringSchema),
  baseUrlSecretName: Schema.optional(NonBlankStringSchema),
  /** An unprovisioned enabled source makes the runtime's combined snapshot incomplete. */
  requiredForCompleteness: Schema.optional(Schema.Boolean),
  /** Only RSS reads this, so elsewhere it is rejected rather than silently discarded. */
  feedCapacity: Schema.optional(Schema.Never),
};

const requestTimeoutField = {
  /** Deadline for each request to an accessible but slow publisher. */
  requestTimeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  ),
};

const gtfsRtAlertFields = {
  /** Enrich matching incidents; retain unmatched entities with effect-based fallback wording. */
  entityOnly: Schema.optional(Schema.Boolean),
  /** Explicit media type for the GTFS-RT source's Accept request header. */
  accept: Schema.optional(FeedAcceptSchema),
  /** JSON published with PascalCase keys rather than the standard mapping. */
  jsonKeys: Schema.optional(JsonKeysSchema),
};

const unsupportedAcceptField = {
  /** The field is intentionally rejected rather than silently discarded. */
  accept: Schema.optional(Schema.Never),
};

/**
 * The source relays rider advisories as prose, so published selectors and wording
 * never narrow a notice. Every notice is network-wide, is its own incident, and
 * carries `sourceFields.advisoryBoard` for a manifest rule to classify. Opt-in.
 */
const advisoryBoardField = { advisoryBoard: Schema.optional(Schema.Literal(true)) };

/**
 * This source only adds to the others, so its failure leaves the read partial
 * rather than failed and their current notices still push. Opt-in.
 */
const partialOnFailureField = { partialOnFailure: Schema.optional(Schema.Literal(true)) };
const partialOnFailureIssue = (source: {
  readonly partialOnFailure?: true;
  readonly coverage?: string;
}) =>
  source.partialOnFailure && source.coverage !== "partial"
    ? { path: ["partialOnFailure"], issue: "requires partial coverage" }
    : undefined;

/**
 * A fail-closed source that lists every current rider notice. An empty
 * standing-alert feed beside it is expected rather than a gap, once the source
 * reads cleanly. A partial source is no authority. Opt-in.
 */
const authoritativeField = { authoritative: Schema.optional(Schema.Literal(true)) };
const authoritativeIssue = (source: {
  readonly authoritative?: true;
  readonly coverage?: string;
}) =>
  source.authoritative && source.coverage === "partial"
    ? { path: ["authoritative"], issue: "excludes partial coverage" }
    : undefined;

const SectionHeadingSchema = Schema.Union([
  Schema.Literals(["h1", "h2", "h3", "h4", "strong"]),
  Schema.TemplateLiteral([".", Schema.String]).check(Schema.isPattern(/^\.[\w-]+$/)),
]);
/** Where `notice-blocks` finds each notice: `.class`, `[attribute]` or `[attribute^="prefix"]`, then any number of ` > tag` steps. */
const BlockSelectorSchema = Schema.String.check(
  Schema.isPattern(/^(?:\.[\w-]+|\[[a-z-]+(?:\^="[^"\\]+")?\])(?: > [a-z][a-z0-9]*)*$/),
);
const NoticeBlocksSchema = Schema.Struct({
  block: BlockSelectorSchema,
  /** The block is one flat list: each heading starts a notice, until the heading worded `until`. */
  sections: Schema.optional(
    Schema.Struct({
      heading: Schema.Union([
        SectionHeadingSchema,
        Schema.Array(SectionHeadingSchema).check(Schema.isMinLength(1)),
      ]),
      /** A heading that is only a date says when the notices below it were posted. */
      postedDates: Schema.optional(Schema.Literal(true)),
      until: Schema.optional(NonBlankStringSchema),
    }),
  ),
  /** The line above a list of `December 25, 2026: …` lines, the only wording to read. */
  datedLines: Schema.optional(NonBlankStringSchema),
  /** The URL is an index, linking each month's page as `December 2026` and these words. */
  monthLink: Schema.optional(NonBlankStringSchema),
  /** The URL is a listing that cuts notices short, so each block's title links to the page to read. */
  detailPages: Schema.optional(Schema.Literal(true)),
  /** Also reads what stands outside the page's main content. */
  wholePage: Schema.optional(Schema.Literal(true)),
  /** Defaults to the block's first heading, then its first line. */
  title: Schema.optional(BlockSelectorSchema),
  /** The notice's wording, for a block that also repeats it as an excerpt. */
  body: Schema.optional(BlockSelectorSchema),
  /** Whole texts that say there is no notice, so they are never listed as one. */
  emptyTexts: Schema.optional(NonEmptyStringArraySchema),
  /** An element the page always has, for a site that removes the block when there is no notice. */
  pageMarker: Schema.optional(BlockSelectorSchema),
  /** Published route labels, resolved through `routeNames`. */
  routes: Schema.optional(BlockSelectorSchema),
  /** Reads `Route N` from the title of a notice without labels. */
  titleRoutes: Schema.optional(Schema.Literal(true)),
  /** Times a notice from its own `Start Date:` and `End Date:` lines, and nothing else. */
  labelledDates: Schema.optional(Schema.Literal(true)),
  /** Reads route names, resolved through `routeNames`, from the lines above `Start Date:`. */
  routeLine: Schema.optional(Schema.Literal(true)),
  /** Starts the line that lists a notice's routes, resolved through `routeNames`. */
  routeLabel: Schema.optional(NonBlankStringSchema),
  /** The response is a bare fragment, led by a `start | served | end` comment. */
  fragment: Schema.optional(Schema.Literal(true)),
  /** Moves notices published longer ago to the `notice-blocks-archive` category. */
  archiveAfterMinutes: Schema.optional(RssMaxAgeMinutesSchema),
  /** Holds the date the page's one notice was posted, which its dates without a year follow. */
  posted: Schema.optional(BlockSelectorSchema),
});

const FieldPathSchema = Schema.String.check(Schema.isPattern(/^\w+(?:\.\w+)*$/));
const HostNameSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/));
/** Where `notice-list` finds each fact in a page's JSON list. */
const NoticeListSchema = Schema.Struct({
  /** ID of the script element that holds the JSON. */
  script: Schema.optional(Schema.String.check(Schema.isPattern(/^[\w-]+$/))),
  /** The page's own WordPress request, sent with the token it issues every visitor. */
  request: Schema.optional(
    Schema.Struct({
      variable: Schema.String.check(Schema.isPattern(/^[A-Za-z_]\w*$/)),
      action: Schema.String.check(Schema.isPattern(/^\w+$/)),
    }),
  ),
  /** Absent when the response is itself the list. */
  items: Schema.optional(FieldPathSchema),
  id: FieldPathSchema,
  title: FieldPathSchema,
  description: Schema.optional(FieldPathSchema),
  /** Published route labels, resolved through `routeNames`. */
  routes: Schema.optional(
    Schema.Struct({
      items: FieldPathSchema,
      label: Schema.optional(FieldPathSchema),
      direction: Schema.optional(FieldPathSchema),
      operator: Schema.optional(
        Schema.Struct({ field: FieldPathSchema, ids: NonEmptyStringArraySchema }),
      ),
    }),
  ),
  /** Local `YYYYMMDD` or `YYYYMMDD HH:MM` stamps. */
  start: Schema.optional(FieldPathSchema),
  end: Schema.optional(FieldPathSchema),
  /** The period in words instead of `start` and `end`. */
  range: Schema.optional(FieldPathSchema),
  effect: Schema.optional(FieldPathSchema),
  defaultEffect: Schema.optional(Schema.Literal("DETOUR")),
  link: Schema.optional(FieldPathSchema),
  /** Other publishers' sites. An untagged notice linking to one is left out. */
  omitLinkHosts: Schema.optional(Schema.Array(HostNameSchema).check(Schema.isMinLength(1))),
  /** How a notice that only sends riders to this list begins. */
  omitPrefixes: Schema.optional(NonEmptyStringArraySchema),
  detailsUrl: Schema.optional(HttpUrlSchema),
});

const equipmentPlaceFields = {
  /** Our station ID for a published code, where adding `stationIdPrefix` doesn't give it. */
  stationIds: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  stationIdPrefix: Schema.optional(NonBlankStringSchema),
  /**
   * For a list several agencies share: whether this one shows the units whose station IDs start
   * with a `prefix` or all the others. A unit without a station belongs to the others.
   */
  share: Schema.optional(
    Schema.Struct({
      prefix: Schema.Union([NonBlankStringSchema, NonEmptyStringArraySchema]),
      keep: Schema.Literals(["matching", "others"]),
    }),
  ),
};

/** Where `equipment-outages` finds each fact in an operator's list of elevators and escalators. */
const EquipmentFieldsSchema = Schema.Struct({
  /** Absent when the response is itself the list. */
  items: Schema.optional(FieldPathSchema),
  id: FieldPathSchema,
  /** `ELEVATOR` or `EL`, `ESCALATOR` or `ES`. Absent when every unit is an elevator. */
  type: Schema.optional(FieldPathSchema),
  /** True on a unit out of service, for a list that also holds the working ones. */
  outWhen: Schema.optional(FieldPathSchema),
  /** True or `Y` on an outage still to come, which is left out. */
  plannedWhen: Schema.optional(FieldPathSchema),
  /** The station's code, or a list of its stop IDs. */
  station: FieldPathSchema,
  stationName: Schema.optional(FieldPathSchema),
  /** The station's lines, added as `Elm (A/B)` to a name or code that several stations share. */
  stationLines: Schema.optional(FieldPathSchema),
  /** Which unit at the station it is. */
  location: FieldPathSchema,
  /** What the outage cuts off, and any other way the operator gives. */
  details: Schema.optional(FieldPathSchema),
  reason: Schema.optional(FieldPathSchema),
  /** Local `YYYY-MM-DDTHH:MM:SS` or `MM/DD/YYYY hh:mm:ss AM` stamps. */
  since: Schema.optional(FieldPathSchema),
  returns: Schema.optional(FieldPathSchema),
  ...equipmentPlaceFields,
});
export type EquipmentFields = Schema.Schema.Type<typeof EquipmentFieldsSchema>;

/** For an operator that names every elevator out of service in one sentence. */
const EquipmentSentenceSchema = Schema.Struct({
  items: FieldPathSchema,
  /** `There are 2 elevators out of service at this time: ELM: Street; OAK: Platform`. */
  sentence: Schema.String.check(Schema.isPattern(/^[\w#-]+(?:\.[\w#-]+)*$/)),
});

/** For a response keyed by station code, each holding a list of elevators and one of escalators. */
const EquipmentByStationSchema = Schema.Struct({
  elevators: FieldPathSchema,
  escalators: FieldPathSchema,
  id: FieldPathSchema,
  location: FieldPathSchema,
  status: FieldPathSchema,
  /** The only status of a unit in service, in any case. A unit with any other is out. */
  working: NonBlankStringSchema,
  ...equipmentPlaceFields,
});
export type EquipmentByStation = Schema.Schema.Type<typeof EquipmentByStationSchema>;

const EquipmentListSchema = Schema.Union([
  EquipmentFieldsSchema,
  EquipmentSentenceSchema,
  EquipmentByStationSchema,
]);
export type EquipmentList = Schema.Schema.Type<typeof EquipmentListSchema>;

/** A provider-selected upstream alert source. Core owns every adapter. */
const FeedNamespaceSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/));
export const AlertSourceSchema = Schema.Union([
  Schema.Struct({
    ...alertSourceCommonFields,
    ...unsupportedAcceptField,
    type: Schema.Literal("zenbus-messages"),
    url: HttpUrlSchema,
    stopCodeMap: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  }),
  Schema.Struct({
    ...alertSourceCommonFields,
    ...gtfsRtAlertFields,
    type: Schema.Literal("gtfs-rt"),
    idNamespace: Schema.optional(FeedNamespaceSchema),
    ignoredStopIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    /** Every stop ID the feed publishes → the timetable's, for a feed that numbers stops its own way. */
    stopIdMap: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /** Route IDs, as published, that stand for the whole network. A notice naming one is network-wide. */
    networkRouteIds: Schema.optional(NonEmptyStringArraySchema),
    stopIdAliases: Schema.optional(Schema.Literal("static-code")),
    url: HttpUrlSchema,
    descriptionField: Schema.optional(
      Schema.Union([Schema.Literal("description_text"), Schema.Literal("tts_description_text")]),
    ),
    /** GTFS-RT's standard JSON or protobuf wire representation. */
    format: Schema.optional(AlertWireFormatSchema),
    /**
     * An operator that always publishes at least one standing alert never has a
     * truly empty board, so a feed with zero alerts is a stub or a failure. The
     * source then reports stale instead of a clean board. Opt-in.
     */
    emptyIsStale: Schema.optional(Schema.Boolean),
    /** Effect for an alert that states none GTFS-RT decoding recognises. Opt-in. */
    defaultEffect: Schema.optional(Schema.Literal("UNKNOWN_EFFECT")),
    /** Stock headers a publisher writes on every alert, read as no header at all. */
    placeholderHeaders: Schema.optional(NonEmptyStringArraySchema),
    /**
     * The publisher lists a notice again, under a new ID, for each route it covers. A header that
     * is only the route reads as no header. Opt-in.
     */
    repeatsPerRoute: Schema.optional(Schema.Literal(true)),
    /**
     * The document is a bare list of PascalCase alert entities with no feed header.
     * Each text and scope is its own incident, because such lists carry untitled notices.
     */
    entityList: Schema.optional(Schema.Literal(true)),
    /** The routes this feed selects per notice. A notice selecting any pushes, to those alone. */
    publisherRouteIds: Schema.optional(NonEmptyStringArraySchema),
    ...advisoryBoardField,
    ...authoritativeField,
  }).check(
    Schema.makeFilter((source) =>
      source.publisherRouteIds && source.coverage !== "partial"
        ? { path: ["publisherRouteIds"], issue: "requires partial coverage" }
        : source.publisherRouteIds && source.advisoryBoard
          ? { path: ["publisherRouteIds"], issue: "excludes advisoryBoard" }
          : source.entityList && (source.format !== "json" || !source.jsonKeys)
            ? { path: ["entityList"], issue: "requires json format with pascal-case keys" }
            : source.authoritative && source.emptyIsStale
              ? { path: ["authoritative"], issue: "excludes emptyIsStale" }
              : authoritativeIssue(source),
    ),
  ),
  Schema.Struct({
    ...alertSourceCommonFields,
    ...unsupportedAcceptField,
    type: Schema.Literal("json"),
    url: HttpUrlSchema,
    parser: JsonAlertParserSchema,
    ...authoritativeField,
    ...partialOnFailureField,
    equipmentList: Schema.optional(EquipmentListSchema),
    /** The publisher answers some valid requests with HTTP 400, so a refused one is asked again. */
    retriesRefusals: Schema.optional(Schema.Literal(true)),
    /**
     * For an outage list whose publisher refuses some of Cloudflare's data centres: a failed read
     * shows the last complete list any other one read, marked stale. Opt-in.
     */
    sharedLastGood: Schema.optional(Schema.Literal(true)),
    /** The Connexionz project (operator) whose notices this source reads. */
    projectTag: Schema.optional(Schema.Int),
    /**
     * The routes of the one system this board covers, in an agency made of several. A notice
     * naming no route, stop or trip reaches these instead of the whole agency.
     */
    systemRouteIds: Schema.optional(NonEmptyStringArraySchema),
    /** InfoWeb stops whose boards together list every line, for a planner with no notice list. */
    boardStopIds: Schema.optional(NonEmptyStringArraySchema),
    /** Vendor route setting id to static route id, or null for a route outside the feed. */
    routeIds: Schema.optional(
      Schema.Record(NonBlankStringSchema, Schema.NullOr(NonBlankStringSchema)),
    ),
    /** Station aliases read from notice headlines, keyed by feed stop ID. */
    stopNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema)),
    sessionTokenArgument: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
    ),
    excludedNewsIds: Schema.optional(NonEmptyStringArraySchema),
    /** This agency's route IDs in a list several agencies share. A notice only about others is left out. */
    routeIdPattern: Schema.optional(RouteIdPatternSchema),
    /** Standing location notices represented by static topology, not live disruptions. */
    excludedDescriptionPrefixes: Schema.optional(NonEmptyStringArraySchema),
    /** Drop stop-list summaries only when detailed notices cover their scope and period. */
    redundantSummaryPrefixes: Schema.optional(NonEmptyStringArraySchema),
    /**
     * Age of the document's own header timestamp after which the board reports
     * stale. A publisher that republishes less often than ten minutes needs a
     * wider window so a quiet but current board is not read as frozen.
     */
    maxHeaderAgeMinutes: Schema.optional(PositiveFiniteNumberSchema),
    timestampMode: Schema.optional(JsonAlertTimestampModeSchema),
    method: Schema.optional(Schema.Literal("POST")),
    body: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }).check(
    Schema.makeFilter((source) => {
      const authoritative = authoritativeIssue(source);
      if (authoritative) return authoritative;
      const isEquipment = source.parser === "equipment-outages";
      if ((source.equipmentList !== undefined) !== isEquipment)
        return {
          path: ["equipmentList"],
          issue: "is required by, and only for, equipment-outages",
        };
      if (source.sharedLastGood && !isEquipment)
        return { path: ["sharedLastGood"], issue: "is only for equipment-outages" };
      if ((source.partialOnFailure === true) !== isEquipment)
        return {
          path: ["partialOnFailure"],
          issue: "is required by, and only for, equipment-outages",
        };
      const partialOnFailure = partialOnFailureIssue(source);
      if (partialOnFailure) return partialOnFailure;
      if (
        (source.sessionTokenArgument !== undefined || source.excludedNewsIds !== undefined) &&
        source.parser !== "tripspark-advisories"
      )
        return { path: ["parser"], issue: "TripSpark options require tripspark-advisories" };
      if (source.routeIdPattern !== undefined && source.parser !== "gtfs-alert-list") {
        return { path: ["routeIdPattern"], issue: "requires gtfs-alert-list" };
      }
      if (
        (source.excludedDescriptionPrefixes || source.redundantSummaryPrefixes) &&
        source.parser !== "i3-service-status"
      ) {
        return { path: ["excludedDescriptionPrefixes"], issue: "requires i3-service-status" };
      }
      if ((source.projectTag !== undefined) !== (source.parser === "connexionz-service-alerts")) {
        return {
          path: ["projectTag"],
          issue: "is required by, and only valid for, connexionz-service-alerts",
        };
      }
      if (source.boardStopIds !== undefined && source.parser !== "infoweb-notices") {
        return { path: ["boardStopIds"], issue: "requires infoweb-notices" };
      }
      if (source.stopNames !== undefined && source.parser !== "cms-collapsible-notices") {
        return { path: ["stopNames"], issue: "requires cms-collapsible-notices" };
      }
      if (source.body !== undefined && source.method !== "POST") {
        return { path: ["body"], issue: "requires method POST" };
      }
      if (source.maxHeaderAgeMinutes !== undefined && source.parser !== "i3-service-status") {
        return { path: ["maxHeaderAgeMinutes"], issue: "requires i3-service-status" };
      }
      if (
        source.parser === "eum-search-advisories" &&
        (source.method !== "POST" || source.body === undefined)
      ) {
        return { path: ["parser"], issue: "eum-search-advisories requires a POST body" };
      }
      return undefined;
    }),
  ),
  Schema.Struct({
    ...alertSourceCommonFields,
    ...unsupportedAcceptField,
    type: Schema.Literal("rss"),
    ...requestTimeoutField,
    url: HttpUrlSchema,
    /** RSS has no standard alert expiry, so each source declares its policy. */
    maxAgeMinutes: Schema.optional(RssMaxAgeMinutesSchema),
    expiryPolicy: Schema.optional(
      Schema.Union([Schema.Literal("publication-age"), Schema.Literal("feed-presence")]),
    ),
    /** The most items the feed holds, so a full one may have dropped a live notice. */
    feedCapacity: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 })),
    ),
    /** Read the full body from `content:encoded` where `description` is a cut excerpt. */
    descriptionField: Schema.optional(Schema.Literal("content:encoded")),
    /** Titles a title-less item from its description, as social account feeds need. */
    titleFromDescription: Schema.optional(Schema.Boolean),
    routeCategoryPrefix: Schema.optional(NonBlankStringSchema),
    routeIdsFromTitle: Schema.optional(Schema.Boolean),
    /** One capture group extracts a locale-neutral identity from an RSS GUID or link. */
    incidentIdentityPattern: Schema.optional(IncidentIdentityPatternSchema),
    ...advisoryBoardField,
    ...partialOnFailureField,
    ...authoritativeField,
  }).check(
    Schema.makeFilter((source) => {
      const partialOnFailure = partialOnFailureIssue(source) ?? authoritativeIssue(source);
      if (partialOnFailure) return partialOnFailure;
      if (source.feedCapacity !== undefined && source.coverage === "partial") {
        return { path: ["feedCapacity"], issue: "excludes partial coverage" };
      }
      if (source.incidentIdentityPattern !== undefined && source.languageGroup === undefined) {
        return {
          path: ["incidentIdentityPattern"],
          issue: "requires languageGroup so translated variants share an identity namespace",
        };
      }
      if (source.expiryPolicy === "feed-presence") {
        return source.maxAgeMinutes === undefined
          ? undefined
          : { path: ["maxAgeMinutes"], issue: "must be omitted for feed-presence expiry" };
      }
      return source.maxAgeMinutes !== undefined
        ? undefined
        : { path: ["maxAgeMinutes"], issue: "is required for publication-age expiry" };
    }),
  ),
  Schema.Struct({
    ...alertSourceCommonFields,
    ...unsupportedAcceptField,
    type: Schema.Literal("web"),
    /** Opt-in compatibility for legacy folded HTTP response headers on self-hosted runtimes. */
    allowLegacyResponseHeaders: Schema.optional(Schema.Boolean),
    ...requestTimeoutField,
    url: HttpUrlSchema,
    parser: WebAlertParserSchema,
    /**
     * Claim no browser User-Agent, for a firewall that refuses one. `named` sends Schematic's
     * own name, for one that also refuses an empty name.
     */
    runtimeUserAgent: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("named")])),
    /**
     * Drop notices another source publishes with the same wording, period and routes. One that
     * gives no period or routes needs a copy in force now, and always stays when severe.
     */
    omitRepublishedNotices: Schema.optional(Schema.Boolean),
    /** Operator-published route names used by heading-led and service announcement boards. */
    routeNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema)),
    /** Published title aliases for heading-led notices, keyed by station name or feed stop ID. */
    stopNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema)),
    /** Fixed, externally verified year and validity window for yearless source dates. */
    publicationReference: Schema.optional(PublicationReferenceSchema),
    /**
     * Service names the page's "There are no … service changes planned at this
     * time" sentence may name to clear the board. A clear claim naming anything
     * else, such as one time window or mode, stays unconfirmed.
     */
    clearStatementNames: Schema.optional(NonEmptyStringArraySchema),
    /**
     * Heading names that open the only notices on a page of navigation and standing
     * policy. A heading matches the whole name, or the name before a dash or colon.
     */
    noticeSections: Schema.optional(
      Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1)),
    ),
    /**
     * For site builders that wrap each heading in its own element: a declared heading
     * alone in its wrapper takes its section from after that wrapper.
     */
    noticeSectionWrappers: Schema.optional(Schema.Literal(true)),
    noticeBlocks: Schema.optional(NoticeBlocksSchema),
    noticeList: Schema.optional(NoticeListSchema),
    /**
     * For `bustime-text-bulletins`: each timetable route ID and one public stop on it, whose text
     * board lists that route's bulletins.
     */
    routeStops: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /** The zone a notice parser's dates are in, when the publisher's differs from the agency's. */
    timeZone: Schema.optional(TimeZoneSchema),
    /**
     * The only routes this publisher runs. Its notices cover exactly these, whatever they
     * say, and push although no source covers the agency's other routes.
     */
    publisherRouteIds: Schema.optional(NonEmptyStringArraySchema),
    /** Bounded override for complete boards that fit the agency's Workers subrequest budget. */
    cloudflareMaxCrawlPages: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    ),
    /**
     * Caps how long a posting stays live when the page states no end date.
     * Unset means postings are never aged out.
     */
    maxAgeMinutes: Schema.optional(RssMaxAgeMinutesSchema),
    ...partialOnFailureField,
    ...authoritativeField,
    /**
     * While this source is failed, absent notices from the others still retire
     * silently, so a repeat pushes again. Opt-in.
     * Needs `partialOnFailure`, hence partial coverage: complete reads would lose all-clears.
     */
    retireWhileFailed: Schema.optional(Schema.Literal(true)),
  }).check(
    Schema.makeFilter((source) => {
      const partialOnFailure = partialOnFailureIssue(source) ?? authoritativeIssue(source);
      if (partialOnFailure) return partialOnFailure;
      if (source.retireWhileFailed && !source.partialOnFailure)
        return { path: ["retireWhileFailed"], issue: "requires partialOnFailure" };
      if (source.stopNames !== undefined && source.parser !== "heading-service-notices")
        return { path: ["stopNames"], issue: "requires heading-service-notices" };
      if (source.publicationReference !== undefined && source.parser !== "heading-service-notices")
        return { path: ["publicationReference"], issue: "requires heading-service-notices" };
      if (source.clearStatementNames !== undefined && source.parser !== "heading-service-notices")
        return { path: ["clearStatementNames"], issue: "requires heading-service-notices" };
      if (source.noticeSections !== undefined && source.parser !== "heading-service-notices")
        return { path: ["noticeSections"], issue: "requires heading-service-notices" };
      if (source.noticeSectionWrappers && !source.noticeSections)
        return { path: ["noticeSectionWrappers"], issue: "requires noticeSections" };
      if (source.publisherRouteIds !== undefined && source.coverage !== "partial")
        return { path: ["publisherRouteIds"], issue: "requires partial coverage" };
      if ((source.noticeBlocks !== undefined) !== (source.parser === "notice-blocks"))
        return { path: ["noticeBlocks"], issue: "is required by, and only for, notice-blocks" };
      if ((source.noticeList !== undefined) !== (source.parser === "notice-list"))
        return { path: ["noticeList"], issue: "is required by, and only for, notice-list" };
      const isDeclared = source.parser === "notice-blocks" || source.parser === "notice-list";
      if (source.timeZone !== undefined && !isDeclared)
        return { path: ["timeZone"], issue: "is only valid for notice-blocks and notice-list" };
      if (isDeclared && source.coverage !== "partial")
        return { path: ["coverage"], issue: `must be partial for ${source.parser}` };
      // The shared copy of a page is kept without the token this request needs.
      if (source.noticeList?.request && source.pollIntervalSeconds !== undefined)
        return { path: ["noticeList", "request"], issue: "can't use pollIntervalSeconds" };
      if (source.noticeList?.routes !== undefined && source.routeNames === undefined)
        return { path: ["noticeList", "routes"], issue: "requires routeNames" };
      if (source.noticeBlocks?.routes !== undefined && source.routeNames === undefined)
        return { path: ["noticeBlocks", "routes"], issue: "requires routeNames" };
      if (source.noticeBlocks?.titleRoutes && source.routeNames === undefined)
        return { path: ["noticeBlocks", "titleRoutes"], issue: "requires routeNames" };
      if (source.noticeBlocks?.routeLabel) {
        const { routes, titleRoutes, routeLine } = source.noticeBlocks;
        if (source.routeNames === undefined || routes || titleRoutes || routeLine)
          return {
            path: ["noticeBlocks", "routeLabel"],
            issue: "requires routeNames, without routes, titleRoutes or routeLine",
          };
      }
      if (source.noticeBlocks?.routeLine) {
        const { labelledDates, routes, titleRoutes } = source.noticeBlocks;
        if (source.routeNames === undefined || !labelledDates || routes || titleRoutes)
          return {
            path: ["noticeBlocks", "routeLine"],
            issue: "requires routeNames and labelledDates, without routes or titleRoutes",
          };
      }
      if (
        source.routeNames !== undefined &&
        ![
          "heading-service-notices",
          "service-announcement-board",
          "route-notice-index",
          "route-status-table",
          "disruption-details-table",
          "stop-closure-table",
          "route-station-advisories",
          "calendar-posting-advisories",
          "connexionz-service-calendar",
          "route-alert-cards",
          "route-footer-alert-cards",
          "dated-alert-paragraphs",
          "rider-alert-drawer",
          "notice-blocks",
          "notice-list",
        ].includes(source.parser)
      ) {
        return {
          path: ["routeNames"],
          issue:
            "is only valid for heading-service-notices, service-announcement-board, route-notice-index, route-status-table, disruption-details-table, stop-closure-table, route-station-advisories, calendar-posting-advisories, connexionz-service-calendar, route-alert-cards, route-footer-alert-cards, dated-alert-paragraphs, rider-alert-drawer, notice-blocks, and notice-list",
        };
      }
      return undefined;
    }),
  ),
  Schema.Struct({
    ...alertSourceCommonFields,
    ...unsupportedAcceptField,
    type: Schema.Literal("anyride-messages"),
    /**
     * The AnyRide API base URL, or with `relay` the alert-feed daemon document
     * that already holds the polled messages.
     */
    url: HttpUrlSchema,
    /** Scopes the calls whose lines attribute a message, as for realtime feeds. */
    operatorPrefix: Schema.optional(NonBlankStringSchema),
    profile: Schema.optional(AnyRideProfileSchema),
    /**
     * Representative GTFS stops to poll, each with the routes it serves. AnyRide
     * has no messages endpoint: a message is only visible at the stops polled.
     */
    stops: Schema.optional(
      Schema.Array(
        Schema.Struct({
          stopId: NonBlankStringSchema,
          routeIds: Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1)),
        }),
      ).check(Schema.isMinLength(1)),
    ),
    /** `url` serves the daemon's normalized message document instead of AnyRide. */
    relay: Schema.optional(Schema.Literal("daemon-document")),
  }).check(
    Schema.makeFilter((source) => {
      if (source.relay !== undefined) return undefined;
      if (source.operatorPrefix === undefined) {
        return { path: ["operatorPrefix"], issue: "is required unless relay is declared" };
      }
      return source.stops === undefined
        ? { path: ["stops"], issue: "is required unless relay is declared" }
        : undefined;
    }),
  ),
]);
export type AlertSource = Schema.Schema.Type<typeof AlertSourceSchema>;

const realtimeFeedCommonFields = {
  url: HttpUrlSchema,
  format: Schema.Union([Schema.Literal("protobuf"), Schema.Literal("json")]),
  auth: Schema.optional(FeedAuthSchema),
  pollIntervalSeconds: Schema.optional(PositiveFiniteNumberSchema),
  /** Optional station-line scope for per-stop departures feeds. */
  lineIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  unreliableVehicleFields: Schema.optional(Schema.Array(RealtimeVehicleFieldSchema)),
  /** Optional local-dev proxy prefix for runtimes unable to reach an upstream directly. */
  devProxyPrefix: Schema.optional(NonBlankStringSchema),
};

/** For feeds that answer one stop at a time and are matched to the published timetable. */
const stopBoardFields = {
  ...requestTimeoutField,
  /**
   * While a stop's live read fails, its board lists the timetable's calls, never as live, beside
   * live times up to three minutes old.
   */
  timetableDuringOutage: Schema.optional(Schema.Literal(true)),
};

/** For boards that name no timetable trip, whose live rows are matched to it by route, stop and time. */
const boardTimetableFields = {
  timetableDuringOutage: stopBoardFields.timetableDuringOutage,
  /**
   * Station boards also list the timetable's calls that no live row stands for, marked as timetable
   * times. Opt-in; reseed after declaring it.
   */
  untrackedTrips: Schema.optional(Schema.Literal("timetable")),
  /** The only routes whose timetable calls are listed, where others run on some days alone. */
  untrackedTripRouteIds: Schema.optional(NonEmptyStringArraySchema),
};

const IdSuffixPatternSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) => {
    try {
      return value.endsWith("$") && !new RegExp(value, "u").test("")
        ? undefined
        : "must match a nonempty trailing suffix";
    } catch {
      return "must be a valid regular expression ending in $";
    }
  }),
);

const IdPrefixPatternSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) => {
    try {
      const pattern = new RegExp(value, "u");
      return value.startsWith("^") && !pattern.test("")
        ? undefined
        : "must match a nonempty leading prefix";
    } catch {
      return "must be a valid anchored regular expression";
    }
  }),
);

export const TripDirectionExtensionSchema = Schema.Struct({
  fieldNumber: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1000),
    Schema.isLessThanOrEqualTo(536870911),
  ),
  directionFieldNumber: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(536870911),
  ),
  values: Schema.Record(NonBlankStringSchema, Schema.Union([Schema.Literal(0), Schema.Literal(1)])),
});
export type TripDirectionExtension = Schema.Schema.Type<typeof TripDirectionExtensionSchema>;

const DirectionIdsSchema = Schema.Record(NonBlankStringSchema, Schema.Literals([0, 1]));

/** What a vendor's own `direction_id` numbers mean, for trips the timetable lacks. */
export const TripDirectionCodesSchema = Schema.Struct({
  values: DirectionIdsSchema,
  /** Route ID → last stop ID → direction, for a route whose codes don't follow `values`. */
  byLastStop: Schema.optional(Schema.Record(NonBlankStringSchema, DirectionIdsSchema)),
});
export type TripDirectionCodes = Schema.Schema.Type<typeof TripDirectionCodesSchema>;

const tripDirectionCodesCheck = Schema.makeFilter(
  (feed: {
    readonly tripDirectionCodes?: TripDirectionCodes;
    readonly tripDirectionSource?: "static";
  }) =>
    feed.tripDirectionCodes && !feed.tripDirectionSource
      ? { path: ["tripDirectionCodes"], issue: 'requires tripDirectionSource "static"' }
      : undefined,
);

/** Each override names a static stop, never another override, so a lookup is one step. */
const StopIdOverridesSchema = Schema.Record(NonBlankStringSchema, NonBlankStringSchema).check(
  Schema.makeFilter((overrides) => {
    const published = new Set(Object.keys(overrides));
    const chained = Object.values(overrides).find((target) => published.has(target));
    return chained === undefined ? undefined : `"${chained}" is also an overridden stop ID`;
  }),
);

/** A publisher that pushes GTFS-RT frames over a WebSocket instead of serving a file. */
export const SocketFeedSchema = Schema.Struct({
  /** Sent as JSON once the socket opens. */
  subscribe: Schema.Record(
    NonBlankStringSchema,
    Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)]),
  ),
  /** Ends the vehicle ID of each entry that only copies the timetable. Those are left out. */
  timetableCopySuffix: Schema.optional(NonBlankStringSchema),
});
export type SocketFeed = Schema.Schema.Type<typeof SocketFeedSchema>;

const socketFeedField = {
  /** Read `url` as a WebSocket. Every feed on that URL shares one connection. */
  socket: Schema.optional(SocketFeedSchema),
};

const gtfsRtFeedFields = {
  /** JSON published with PascalCase keys or as eTransit rider documents; declare with `format: "json"`. */
  jsonKeys: Schema.optional(FeedJsonKeysSchema),
  completeTripUpdates: Schema.optional(Schema.Literal(true)),
  /** A published `stop_sequence` of 0 is the trip's first call, not a missing value. */
  stopSequenceZero: Schema.optional(Schema.Literal("published")),
  vehicleTripSource: Schema.optional(Schema.Literal("entity-trip-update")),
  tripDirectionExtension: Schema.optional(TripDirectionExtensionSchema),
  /**
   * A feed that lists no trip at all is a failed read. `momentary` is for a publisher whose file is
   * empty for a second or two at a time: station boards then use a complete read under 45 seconds
   * old, or without one ask once more, before they are marked stale.
   */
  emptyTripUpdates: Schema.optional(Schema.Literals(["error", "momentary"])),
  /**
   * Another agency's route IDs, whose buses this operator runs and lists in its own feed though its
   * timetable lacks them. They don't count as routes the operator renumbered.
   */
  partnerRouteIds: Schema.optional(Schema.NonEmptyArray(NonBlankStringSchema)),
  predictionTimeSource: Schema.optional(Schema.Literal("static-with-delay")),
  /**
   * The feed reports delays for trips its own calendar removed that day. A delayed trip with no
   * running calendar then takes its weekly pattern.
   */
  ignoreCalendarRemovals: Schema.optional(Schema.Literal(true)),
  stopIdAliases: Schema.optional(Schema.Literal("static-code")),
  /** Published stop ID → static stop ID, for a stop the feed publishes that the static feed omits. */
  stopIdOverrides: Schema.optional(StopIdOverridesSchema),
  /** This feed numbers stops its own way, so an overridden ID may also be an unrelated static stop. */
  ownStopNumbering: Schema.optional(Schema.Literal(true)),
  idNamespace: Schema.optional(FeedNamespaceSchema),
  /** Explicit media type for a GTFS-RT feed's Accept request header. */
  accept: Schema.optional(FeedAcceptSchema),
  /**
   * Resolve every trip's direction from the timetable, reading D1 for trips the bundled index
   * lacks. Vehicles take a known trip's direction without it.
   */
  tripDirectionSource: Schema.optional(Schema.Literal("static")),
  /**
   * For a feed that numbers directions its own way. Read only for a trip the timetable lacks,
   * which station boards then name by its last listed call. Opt-in.
   */
  tripDirectionCodes: Schema.optional(TripDirectionCodesSchema),
  /** Take each route from the static trip, for a feed whose `route_id` comes from another export. */
  routeIdSource: Schema.optional(Schema.Literal("trip")),
  /**
   * For a feed that lists an extra run, or its cancellation, under the scheduled trip's ID and
   * gives its own ID, the same one plus this suffix, only in `trip_properties`. Core lists each
   * run under its own ID and finds its static facts without the suffix. Opt-in, declared on
   * both feeds.
   */
  duplicateTripIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
  /** Reduce one vehicle's duplicate fixes. Opt-in. */
  duplicateVehicleFixes: Schema.optional(DuplicateVehicleFixesSchema),
  /**
   * GTFS-RT alerts feed whose active `NO_SERVICE` alerts name cancelled trips in
   * `informed_entity.trip`. Predictions for those trips are dropped, because the
   * operator's trip feed may keep predicting a trip its alerts have cancelled.
   * Opt-in, and read with this feed's auth and Accept override.
   */
  cancelledTripsFrom: Schema.optional(HttpUrlSchema),
};

/** Generated from official stops.txt and trips.txt by the manual seeder. */
export const TsimobileGtfsIndexSchema = Schema.Struct({
  stops: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
  trains: Schema.Record(
    NonBlankStringSchema,
    Schema.Struct({
      routeId: NonBlankStringSchema,
      directionId: Schema.Union([Schema.Literal(0), Schema.Literal(1)]),
      headsign: NonBlankStringSchema,
    }),
  ),
});
export type TsimobileGtfsIndex = Schema.Schema.Type<typeof TsimobileGtfsIndexSchema>;

/** Hub boards whose rides list every call, so a few hubs reveal every stop they serve. */
export const StationTimetablesSourceSchema = Schema.Struct({
  /** Hub stations the seed reads; their rides reveal every other stop they serve. */
  stations: NonEmptyStringArraySchema,
  /** Region codes ending each stop's city name (`Toronto, ON`) that this agency owns. */
  cityRegions: NonEmptyStringArraySchema,
});
export type StationTimetablesSource = Schema.Schema.Type<typeof StationTimetablesSourceSchema>;

/** Seeder-generated; station times are offset-free, so each code carries its GTFS zone. */
export const TrainMapGtfsIndexSchema = Schema.Struct({
  stops: Schema.Record(
    NonBlankStringSchema,
    Schema.Struct({
      stopId: NonBlankStringSchema,
      name: NonBlankStringSchema,
      /** The published `trip_headsign` of trains terminating here, when they agree on one. */
      headsign: Schema.optional(NonBlankStringSchema),
      timeZone: TimeZoneSchema,
    }),
  ),
  /** Numbers the static feed lists only under other operators; the map never shows them. */
  outOfScopeTrains: Schema.optional(Schema.Array(NonBlankStringSchema)),
  trains: Schema.Record(
    NonBlankStringSchema,
    Schema.Struct({
      routeId: NonBlankStringSchema,
      directionId: Schema.Union([Schema.Literal(0), Schema.Literal(1)]),
    }),
  ),
});
export type TrainMapGtfsIndex = Schema.Schema.Type<typeof TrainMapGtfsIndexSchema>;

const HexSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) =>
    /^(?:[0-9a-f]{2})+$/.test(value) ? undefined : "must be lowercase hexadecimal bytes",
  ),
);

/** Public key material from the operator's own web client; a rotation is a manifest change. */
export const TrainMapDecryptionSchema = Schema.Struct({
  publicKey: NonBlankStringSchema,
  salt: HexSchema,
  iv: HexSchema,
  iterations: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
  /** Base64 characters at the end of the body that carry the per-request password. */
  passwordLength: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_096 })),
});
export type TrainMapDecryption = Schema.Schema.Type<typeof TrainMapDecryptionSchema>;

const TerminalCodeSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    /^[A-Z]{3}$/.test(value) ? undefined : "must be a three-letter uppercase terminal code",
  ),
);

/** Generated from official trips.txt by the manual seeder; keyed `DEPT>DEST`. */
export const FerrySailingLegIndexSchema = Schema.Record(
  NonBlankStringSchema,
  Schema.Struct({
    routeId: NonBlankStringSchema,
    directionId: Schema.Union([Schema.Literal(0), Schema.Literal(1)]),
    headsign: NonBlankStringSchema,
  }),
);
export type FerrySailingLegIndex = Schema.Schema.Type<typeof FerrySailingLegIndexSchema>;

const ferrySailingBoardsFeedSchema = Schema.Struct({
  ...realtimeFeedCommonFields,
  ...unsupportedAcceptField,
  kind: Schema.Literal("ferry_sailing_boards"),
  format: Schema.Literal("json"),
  /** Wall-clock zone of the board's offset-free timestamps. */
  timeZone: TimeZoneSchema,
  /** Curated operator terminal code → GTFS parent station ID. */
  terminals: Schema.Record(TerminalCodeSchema, NonBlankStringSchema),
  /** Curated board identities and their GTFS routes; the API has no listing endpoint. */
  boards: Schema.Array(
    Schema.Struct({
      terminal: TerminalCodeSchema,
      board: NonBlankStringSchema,
      routeId: NonBlankStringSchema,
    }),
  ).check(Schema.isMinLength(1)),
  /** Seed-generated direction and headsign per terminal pair. */
  legs: FerrySailingLegIndexSchema,
  /** Seed-generated rider-facing terminal names for pairs absent from the static feed. */
  terminalNames: Schema.Record(TerminalCodeSchema, NonBlankStringSchema),
}).check(
  Schema.makeFilter((feed) => {
    if (!feed.url.includes("{terminal}") || !feed.url.includes("{board}")) {
      return { path: ["url"], issue: "must include the {terminal} and {board} placeholders" };
    }
    const unknown = feed.boards.find((board) => feed.terminals[board.terminal] === undefined);
    if (unknown) {
      return { path: ["boards"], issue: `terminal ${unknown.terminal} is not declared` };
    }
    return undefined;
  }),
);

const ferryVesselSailingsFeedSchema = Schema.Struct({
  ...realtimeFeedCommonFields,
  ...unsupportedAcceptField,
  kind: Schema.Literal("ferry_vessel_sailings"),
  format: Schema.Literal("json"),
  timeZone: TimeZoneSchema,
  /** Curated operator terminal ID → GTFS stop ID. */
  terminals: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
  /** Curated operator routes, the terminals each serves, and what its boats call it. */
  routes: Schema.Array(
    Schema.Struct({
      id: NonBlankStringSchema,
      name: NonBlankStringSchema,
      terminals: Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(2)),
      vesselRoutes: Schema.Array(NonBlankStringSchema),
    }),
  ).check(Schema.isMinLength(1)),
  /** Seed-generated route, direction and headsign per terminal pair. */
  legs: FerrySailingLegIndexSchema,
  /** Seed-generated rider-facing terminal names. */
  terminalNames: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
}).check(
  Schema.makeFilter((feed) => {
    if (!feed.url.includes("{document}"))
      return { path: ["url"], issue: "must include the {document} placeholder" };
    const unknown = feed.routes
      .flatMap((route) => route.terminals)
      .find((terminal) => feed.terminals[terminal] === undefined);
    return unknown ? { path: ["routes"], issue: `terminal ${unknown} is not declared` } : undefined;
  }),
);

/** Field paths are dot-separated object keys; arrays are selected explicitly. */
export const StationDeparturesResponseMappingSchema = Schema.Struct({
  networkStations: Schema.optional(
    Schema.Struct({
      path: NonBlankStringSchema,
      idField: NonBlankStringSchema,
      groupsField: NonBlankStringSchema,
      stopCodes: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    }),
  ),
  routeAliases: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  directionAliases: Schema.optional(Schema.Record(NonBlankStringSchema, Schema.Literals([0, 1]))),
  timeFormat: Schema.optional(
    Schema.Literals([
      "countdown-seconds",
      "local-time",
      "clock-12h",
      "epoch-seconds",
      "epoch-milliseconds",
    ]),
  ),
  /**
   * The calendar day of a `clock-12h` time, as `yyyy-MM-dd` with or without a midnight clock.
   * Without it the clock is placed near the time of the read, like `local-time`.
   */
  dateField: Schema.optional(NonBlankStringSchema),
  updatedAtField: Schema.optional(NonBlankStringSchema),
  maxAgeSeconds: Schema.optional(PositiveFiniteNumberSchema),
  realtimeOnly: Schema.optional(Schema.Boolean),
  delaySecondsField: Schema.optional(NonBlankStringSchema),
  stopSequenceField: Schema.optional(NonBlankStringSchema),
  timeZone: Schema.optional(TimeZoneSchema),
  scheduledTimeField: Schema.optional(NonBlankStringSchema),
  realtimePresenceField: Schema.optional(NonBlankStringSchema),
  /** A call is live only when this field holds something; the others stay as timetable calls. */
  realtimeMarkerField: Schema.optional(NonBlankStringSchema),
  /**
   * A delay in words, for a board whose `timeField` leaves the delay out: "On Time" or "5 min".
   * A call at `cancelledMinutes` is cancelled.
   */
  delayStatus: Schema.optional(
    Schema.Struct({
      field: NonBlankStringSchema,
      cancelledMinutes: Schema.optional(PositiveFiniteNumberSchema),
    }),
  ),
  /**
   * Fields read after `routeIdField`, in order, when its route doesn't serve the stop. For a board
   * that names a through train by the line it came from. Requires `routeAliases`.
   */
  routeFallbackFields: Schema.optional(NonEmptyStringArraySchema),
  /**
   * The answer is one object with a single, changing key that holds a list of groups, each an
   * object of departure lists. Every departure is read as one flat list.
   */
  keyedGroups: Schema.optional(Schema.Literal(true)),
  /** Marker values that name no tracked vehicle; a call holding one is a timetable call too. */
  untrackedPattern: Schema.optional(IncidentIdentityPatternSchema),
  /** A call without the marker is one the board states as scheduled, so it is dashed too. */
  unmarkedIsScheduled: Schema.optional(Schema.Literal(true)),
  routesPath: NonBlankStringSchema,
  routeIdField: NonBlankStringSchema,
  departuresField: NonBlankStringSchema,
  timeField: NonBlankStringSchema,
  directionField: Schema.optional(NonBlankStringSchema),
  directionPattern: Schema.optional(IncidentIdentityPatternSchema),
  headsignField: Schema.optional(NonBlankStringSchema),
  /** Its capture group is the destination, where a sign also carries the line. */
  headsignPattern: Schema.optional(IncidentIdentityPatternSchema),
  tripIdField: Schema.optional(NonBlankStringSchema),
  realtimeField: Schema.optional(NonBlankStringSchema),
  cancelledField: Schema.optional(NonBlankStringSchema),
  offRouteField: Schema.optional(NonBlankStringSchema),
  stopClosedField: Schema.optional(NonBlankStringSchema),
  terminalField: Schema.optional(NonBlankStringSchema),
  /** `terminalField` words that say the trip ends here, for a publisher with no flag. */
  terminalPattern: Schema.optional(IncidentIdentityPatternSchema),
  /** The row's own station name: a trip signed for it ends here. */
  terminalStationField: Schema.optional(NonBlankStringSchema),
  /** The field and value of an answer that says nothing leaves soon and so has no `routesPath`. */
  emptyAnswer: Schema.optional(
    Schema.Struct({ field: NonBlankStringSchema, value: NonBlankStringSchema }),
  ),
});
export type StationDeparturesResponseMapping = Schema.Schema.Type<
  typeof StationDeparturesResponseMappingSchema
>;

const stationDeparturesFeedSchema = Schema.Struct({
  ...realtimeFeedCommonFields,
  ...unsupportedAcceptField,
  kind: Schema.Literal("station_departures"),
  /**
   * Past this, a row is dashed, at its own scheduled time where the board states one: for a board
   * that lists tomorrow's departures beside today's.
   */
  liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  headers: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /**
   * The short-lived token that the operator's public page gives every anonymous visitor: a JSON
   * document on the feed's own origin, the field that holds it and the header that carries it.
   */
  pageToken: Schema.optional(
    Schema.Struct({
      url: HttpUrlSchema,
      field: NonBlankStringSchema,
      headerName: NonBlankStringSchema,
    }),
  ),
  method: Schema.optional(Schema.Union([Schema.Literal("GET"), Schema.Literal("POST")])),
  bodyTemplate: Schema.optional(Schema.Record(NonBlankStringSchema, Schema.String)),
  dateTimezone: Schema.optional(TimeZoneSchema),
  requestStopIdPattern: Schema.optional(IncidentIdentityPatternSchema),
  /** Static stop ID to the station name the publisher asks for, in place of the ID in `{stopId}`. */
  requestStopNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /**
   * Terminal platforms that a line's trips leave from, the only ones this feed asks about. While
   * one lists trips, the bulk feed's calls for that line at the station stay off the card. The end
   * of one of the feed's lines asks about every stop when none of its platforms is listed here.
   */
  departurePlatformIds: Schema.optional(
    Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1)),
  ),
  /**
   * Stops this feed never lists, such as the bus bays at a train station, so Core doesn't ask about
   * them. A renumbered platform isn't here and is still asked about.
   */
  skippedStopIds: Schema.optional(Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1))),
  emptyBoardIsError: Schema.optional(Schema.Boolean),
  /**
   * For a trip feed that names a trip only shortly before it starts: the board adds the trips the
   * feed doesn't name, and the feed's own calls all stay.
   */
  addsToTripFeed: Schema.optional(
    Schema.Struct({
      /** The trip feed's ID for a row, from its `{date}` (service day), `{routeId}` and `{tripId}`. */
      tripId: NonBlankStringSchema,
      /** Local hour that starts the service day; an earlier trip belongs to the day before. */
      serviceDayStartHour: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
      /**
       * The operator's list of cancelled trips, by the row's own trip ID, read with the feed's
       * credential. If it can't be read the rows stay, and the station is marked partial.
       */
      cancellations: Schema.optional(
        Schema.Struct({
          url: HttpUrlSchema,
          tripsPath: NonBlankStringSchema,
          tripIdField: NonBlankStringSchema,
          cancelledField: NonBlankStringSchema,
          /** Stops the trip no longer serves, though the rest of it runs. */
          stops: Schema.optional(
            Schema.Struct({
              path: NonBlankStringSchema,
              stopIdField: NonBlankStringSchema,
              cancelledField: NonBlankStringSchema,
              servedField: NonBlankStringSchema,
            }),
          ),
        }),
      ),
    }),
  ),
  /**
   * One request asks for several stops, comma-separated in `{stopId}`, and one flat list answers.
   * A stop the answer doesn't name was not read, so its last board stays up as stale. A publisher
   * that lists no stops states instead, in `completeWhen`, that it answered for every stop.
   */
  stopBatch: Schema.optional(
    Schema.Struct({
      maxStops: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 200 })),
      /** The field of each departure that names its stop. */
      stopField: NonBlankStringSchema,
      /** The list of stops the publisher answered for, and the field that names each. */
      answeredPath: Schema.optional(NonBlankStringSchema),
      answeredField: Schema.optional(NonBlankStringSchema),
      /** The value that a complete answer holds, such as an error code of "0". */
      completeWhen: Schema.optional(
        Schema.Struct({ path: NonBlankStringSchema, value: NonBlankStringSchema }),
      ),
    }).check(
      Schema.makeFilter((batch) =>
        batch.completeWhen
          ? batch.answeredPath || batch.answeredField
            ? { path: ["completeWhen"], issue: "replaces answeredPath and answeredField" }
            : undefined
          : batch.answeredPath && batch.answeredField
            ? undefined
            : { path: ["answeredPath"], issue: "needs answeredField, or completeWhen instead" },
      ),
    ),
  ),
  responseMapping: Schema.optional(StationDeparturesResponseMappingSchema),
  requestsPerMinute: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000 })),
  ),
}).check(
  Schema.makeFilter((feed) => {
    if (feed.format !== "json") {
      return { path: ["format"], issue: "must be json for station_departures feeds" };
    }
    if (feed.requestsPerMinute && !feed.pollIntervalSeconds)
      return { path: ["requestsPerMinute"], issue: "requires pollIntervalSeconds" };
    if (
      feed.stopBatch &&
      (feed.method === "POST" ||
        feed.responseMapping?.departuresField !== "$" ||
        feed.responseMapping.networkStations)
    )
      return { path: ["stopBatch"], issue: "requires GET and a flat responseMapping" };
    if (feed.pageToken && new URL(feed.pageToken.url).origin !== new URL(feed.url).origin)
      return { path: ["pageToken", "url"], issue: "must share the feed's origin" };
    if (feed.pageToken && !feed.responseMapping)
      return { path: ["pageToken"], issue: "requires responseMapping" };
    if (feed.requestStopNames && (feed.requestStopIdPattern || !feed.responseMapping))
      return {
        path: ["requestStopNames"],
        issue: "requires responseMapping, without requestStopIdPattern",
      };
    if (feed.responseMapping?.routeFallbackFields && !feed.responseMapping.routeAliases)
      return {
        path: ["responseMapping", "routeFallbackFields"],
        issue: "requires routeAliases",
      };
    if (
      feed.responseMapping?.keyedGroups &&
      (feed.responseMapping.routesPath !== "$" || feed.responseMapping.departuresField !== "$")
    )
      return {
        path: ["responseMapping", "keyedGroups"],
        issue: "requires routesPath and departuresField to be $",
      };
    const { timeFormat, timeZone, dateField } = feed.responseMapping ?? {};
    if (
      feed.addsToTripFeed &&
      (feed.method === "POST" || !timeZone || !feed.responseMapping?.tripIdField)
    )
      return {
        path: ["addsToTripFeed"],
        issue: "requires GET and a responseMapping with timeZone and tripIdField",
      };
    const { cancellations } = feed.addsToTripFeed ?? {};
    if (cancellations && new URL(cancellations.url).origin !== new URL(feed.url).origin)
      return {
        path: ["addsToTripFeed", "cancellations", "url"],
        issue: "must share the feed's origin",
      };
    if (feed.responseMapping?.untrackedPattern && !feed.responseMapping.realtimeMarkerField)
      return {
        path: ["responseMapping", "untrackedPattern"],
        issue: "requires realtimeMarkerField",
      };
    if (feed.responseMapping?.unmarkedIsScheduled && !feed.responseMapping.realtimeMarkerField)
      return {
        path: ["responseMapping", "unmarkedIsScheduled"],
        issue: "requires realtimeMarkerField",
      };
    if (feed.responseMapping?.terminalPattern && !feed.responseMapping.terminalField)
      return { path: ["responseMapping", "terminalPattern"], issue: "requires terminalField" };
    if (feed.responseMapping?.terminalStationField && !feed.responseMapping.headsignField)
      return { path: ["responseMapping", "terminalStationField"], issue: "requires headsignField" };
    if (dateField !== undefined && timeFormat !== "clock-12h")
      return { path: ["responseMapping", "dateField"], issue: "is for clock-12h times only" };
    if (timeFormat === "clock-12h" && !timeZone)
      return { path: ["responseMapping", "timeZone"], issue: "is required by clock-12h times" };
    if (feed.bodyTemplate && feed.method !== "POST") {
      return { path: ["bodyTemplate"], issue: "requires POST" };
    }
    if (
      !feed.responseMapping?.networkStations &&
      !feed.url.includes("{stopId}") &&
      !Object.values(feed.bodyTemplate ?? {}).some((value) => value.includes("{stopId}"))
    ) {
      return { path: ["url"], issue: "must include the {stopId} placeholder" };
    }
    return undefined;
  }),
);

const etaspotFields = {
  /** Joins rows to trips the feed's own calendar removed that day, when no running trip fits. */
  ignoreCalendarRemovals: Schema.optional(Schema.Literal(true)),
  /** Zone of the date-free clock on each row. */
  timeZone: TimeZoneSchema,
  /** ETA SPOT route number to static route_id. */
  routeMap: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
  /** `get_routes` abbreviation to static route_id, for running routes `routeMap` doesn't number. */
  routeAbbreviations: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /** What the vendor's `extID` holds: the static stop code or stop_id. Otherwise numbers are stop_ids. */
  stopIdAliases: Schema.optional(Schema.Literals(["static-code", "static-id"])),
  /** ETA SPOT stop number to static stop_id, where the declared join misses or is wrong. */
  stopIdOverrides: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /**
   * Drops estimates further than this from their row's timetable time, early or late. For a tenant
   * whose parked buses stay logged on and read as minutes away from a trip hours off.
   */
  maxScheduleOffsetMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
};

export const RealtimeFeedConfigSchema = Schema.Union([
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("samsara_boards"),
    format: Schema.Literal("json"),
    trackerOrigin: HttpUrlSchema,
    orgId: NonBlankStringSchema,
    requestsPerMinute: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    stations: Schema.Record(
      NonBlankStringSchema,
      Schema.Struct({
        name: NonBlankStringSchema,
        lat: Schema.Number,
        lon: Schema.Number,
        routeIds: Schema.Array(NonBlankStringSchema),
      }),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("cityway"),
    format: Schema.Literal("json"),
    riderPageUrl: HttpUrlSchema,
    networkId: NonBlankStringSchema,
    timeZone: TimeZoneSchema,
    stopMap: Schema.Record(
      NonBlankStringSchema,
      Schema.Array(
        Schema.Struct({
          logicalStopId: NonBlankStringSchema,
          physicalStopId: NonBlankStringSchema,
          lineId: NonBlankStringSchema,
          routeId: NonBlankStringSchema,
          direction: Schema.Literals([1, 2]),
        }),
      ),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("peak_transit"),
    format: Schema.Literal("json"),
    /** Peak's number for the operator. */
    operatorId: Schema.Int,
    /** Peak route ID to static route ID. */
    routes: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** Peak stop ID to static stop ID. */
    stops: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /**
     * For a route that runs two ways: Peak route ID to the direction at each Peak stop the
     * timetable serves one way only. The route's other stops get no direction.
     */
    stopDirections: Schema.optional(
      Schema.Record(
        NonBlankStringSchema,
        Schema.Record(NonBlankStringSchema, Schema.Literals([0, 1])),
      ),
    ),
    /** Past this, the timetable's times are listed: for a site whose far estimates restate it. */
    liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...boardTimetableFields,
    kind: Schema.Literal("buswhere"),
    format: Schema.Literal("json"),
    /** One entry a BusWhere route page; variants of a static route repeat its ID. */
    routes: Schema.Array(
      Schema.Struct({
        routeId: NonBlankStringSchema,
        slug: NonBlankStringSchema,
        /** BusWhere stop ID to its static stop and where BusWhere places it. */
        stops: Schema.Record(
          NonBlankStringSchema,
          Schema.Struct({ stopId: NonBlankStringSchema, lat: Schema.Finite, lon: Schema.Finite }),
        ),
      }),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...boardTimetableFields,
    kind: Schema.Literal("cadavl_swiv"),
    format: Schema.Literal("json"),
    timeZone: TimeZoneSchema,
    /** Seed-generated: static stop_id to SWIV `idPointArret`, or to each of them. */
    stopMap: Schema.Record(
      NonBlankStringSchema,
      Schema.Union([NonBlankStringSchema, Schema.NonEmptyArray(NonBlankStringSchema)]),
    ),
    /** Seed-generated: SWIV `idLigne` to static route_id. */
    lineMap: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** SWIV `mnemo` to static route_id, for a line that neither id nor short name joins. */
    lineAliases: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /** SWIV `mnemo`s the timetable does not publish; the seed leaves them unmapped. */
    unmappedLines: Schema.optional(Schema.Array(NonBlankStringSchema)),
    /** Past this, a row's own timetable time is listed: SWIV calls tomorrow's buses estimates. */
    liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("passio"),
    format: Schema.Literal("json"),
    userId: NonBlankStringSchema,
    timeZone: TimeZoneSchema,
    routeMap: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    stopRoutes: Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...boardTimetableFields,
    kind: Schema.Literal("passio_boards"),
    format: Schema.Literal("json"),
    userId: NonBlankStringSchema,
    timeZone: TimeZoneSchema,
    /** Also reads each pattern's first call, which a capped loop-hub board can omit. */
    readFirstCalls: Schema.optional(Schema.Boolean),
    /** Hides a call whose bus has the same time one stop earlier on its pattern. */
    collapseStackedCalls: Schema.optional(Schema.Boolean),
    /** Reads each stop one route at a time, for a tenant whose plain board omits departures. */
    readPatternBoards: Schema.optional(Schema.Boolean),
    /**
     * Lists a bus expected more than this many minutes before the trip it names at that trip's
     * timetable time: the bus is usually still finishing an earlier trip.
     */
    maxEarlyMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    /** Splits the board into small parallel requests, for a tenant whose boards answer slowly. */
    stopsPerRequest: Schema.optional(
      Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200)),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("hubup"),
    format: Schema.Literal("json"),
    companyTag: NonBlankStringSchema,
    tailsUrl: HttpUrlSchema,
    timeZone: TimeZoneSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("zenbus"),
    format: Schema.Literal("protobuf"),
    gtfsIndex: Schema.Record(
      NonBlankStringSchema,
      Schema.Struct({
        routeId: NonBlankStringSchema,
        stopIds: NonEmptyStringArraySchema,
        directionId: Schema.Literals([0, 1]),
        headsign: Schema.String,
      }),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("tripspark"),
    format: Schema.Literal("json"),
    dateTimezone: TimeZoneSchema,
    vehicleTimeZone: TimeZoneSchema,
    sessionTokenArgument: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("infoweb"),
    format: Schema.Literal("json"),
    /** Zone of the planner's times, which are seconds of the local day. */
    timeZone: TimeZoneSchema,
    /**
     * Static stop id to planner stop id, for a planner that numbers its stops another way. Only
     * listed stops have a board.
     */
    stopIds: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("coachtracker_boards"),
    format: Schema.Literal("json"),
    /** Tracker route ID to static route ID. Other routes on a board are left out. */
    routeMap: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** Static stop ID to tracker stop. Only listed stops have a board. */
    stops: Schema.Record(
      NonBlankStringSchema,
      Schema.Struct({
        id: NonBlankStringSchema,
        /** Tracker routes that use this stop, where one tracker stop covers both directions. */
        routes: Schema.optional(Schema.Array(NonBlankStringSchema)),
      }),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("arrival_pages"),
    format: Schema.Literal("html"),
    /** Zone of the page's times. */
    timeZone: TimeZoneSchema,
    /** `bus-listing` for pages that list tracked buses without naming their trips. */
    layout: Schema.optional(Schema.Literal("bus-listing")),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("route_stop_etas"),
    format: Schema.Literal("json"),
    /** Zone of the service's clock times. */
    timeZone: TimeZoneSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("webwatch"),
    /** The tracker's number for each static stop ID, where those numbers aren't the stop codes. */
    stopIds: Schema.optional(Schema.Record(NonBlankStringSchema, Schema.Int)),
    format: Schema.Literal("json"),
    /** Zone of the tracker's clock times. */
    timeZone: TimeZoneSchema,
    /** Each direction the tracker numbers, with the static `direction_id` it is. */
    directionIds: Schema.Record(NonBlankStringSchema, Schema.Literals([0, 1])),
    /**
     * Station boards also list the timetable's calls the tracker says nothing of, such as those at
     * a route's first stop, marked as timetable times. A trip it calls canceled gets none.
     */
    untrackedTrips: Schema.optional(Schema.Literal("timetable")),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("rt_predictions"),
    format: Schema.Literal("json"),
    /** The key travels in the address, so the address must be encrypted. */
    url: Schema.String.check(Schema.isPattern(/^https:\/\//)),
    /** Zone of the API's offset-free times. */
    timeZone: TimeZoneSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("bustime"),
    format: Schema.Literal("xml"),
    /** `compact` where the tracker codes route `Sy 54` as `SY54`: capitals, no spaces. */
    routeCodes: Schema.optional(Schema.Literal("compact")),
  }),
  /** The text pages at `/bustime/wireless/html`, for a tenant that serves riders neither feed. */
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("bustime"),
    format: Schema.Literal("html"),
    /** Zone of the page's own clock, which shows that its countdowns are current. */
    timeZone: TimeZoneSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("bustime"),
    format: Schema.Literal("json"),
    /** Zone of the offset-free `tmstmp` and `prdtm` stamps. */
    timeZone: TimeZoneSchema,
    /** Query parameter naming the API method, for proxies that expose a single URL. */
    methodParameter: Schema.optional(NonBlankStringSchema),
    /** The method a rider proxy names its predictions, where it isn't `getpredictions`. */
    predictionsMethod: Schema.optional(Schema.Literal("predictionsforstop")),
    /** Set false where the proxy serves no `getvehicles`: no positions are read. */
    vehiclePositions: Schema.optional(Schema.Literal(false)),
    /** Stop codes sent in one prediction request; the API accepts at most ten. */
    stopsPerRequest: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    ),
    /** Routes sent in one vehicle request; the API accepts at most ten. */
    routesPerRequest: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    ),
    /** Joins `tablockid` and `stst` to the static block and first departure when `tatripid` differs. */
    tripJoin: Schema.optional(Schema.Literal("block-start")),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...stopBoardFields,
    kind: Schema.Literal("connexionz"),
    format: Schema.Literal("json"),
    /** One Connexionz host can serve several operators; only this project's buses count. */
    projectTag: Schema.Int,
    /** Zone of the minute-only `Created` clock on each document. */
    timeZone: TimeZoneSchema,
    /** The host's route `No` to the published name that the position endpoint is queried by. */
    routeNames: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** `No` to static route id where they differ. Several numbers may share one static route. */
    routeIds: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /**
     * Static stop id to platform tag, for a host whose tags are not the static stop ids. Only
     * listed stops have a board, and the host's trip tags then name no static trip.
     */
    stopTags: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /**
     * Lists only estimates a published trip explains. For a host that goes on estimating for buses
     * that aren't coming.
     */
    dropUnmatched: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("connexionz_boards"),
    format: Schema.Literal("json"),
    /** One Connexionz host can serve several operators; only this project's buses count. */
    projectTag: Schema.Int,
    /** Zone of the minute-only `Created` clock on each document. */
    timeZone: TimeZoneSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...boardTimetableFields,
    kind: Schema.Literal("transloc"),
    emptyArrivals: Schema.optional(Schema.Literal("error")),
    stopIdField: Schema.optional(Schema.Literals(["StopId", "RouteStopId"])),
    format: Schema.Literal("json"),
    idPrefix: Schema.optional(Schema.String),
    routeIds: NonEmptyStringArraySchema,
    /** Past this, the timetable's times are listed: for a site whose far estimates run early. */
    liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("downtowner"),
    format: Schema.Literal("json"),
    /** Rider stop number to static stop_id. */
    stopIds: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** Rider route number to static route_id. */
    routeIds: Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
    /** Past this, the timetable's times are listed: for a site whose far estimates run early. */
    liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    /** Where a rider route that isn't a circuit always ends, for a sign at its other stops. */
    destinations: Schema.optional(
      Schema.Record(
        NonBlankStringSchema,
        Schema.Struct({ stopId: NonBlankStringSchema, name: NonBlankStringSchema }),
      ),
    ),
    /** Rider routes whose buses run several static routes one after another. */
    sharedLoop: Schema.optional(
      Schema.Struct({
        routeIds: NonEmptyStringArraySchema,
        /**
         * Rider stop number to the static route_id a bus runs there. Where routes share a stop, it
         * maps each rider stop that can follow to the route a bus going there is running.
         */
        stopRoutes: Schema.Record(
          NonBlankStringSchema,
          Schema.Union([
            NonBlankStringSchema,
            Schema.Record(NonBlankStringSchema, NonBlankStringSchema),
          ]),
        ),
      }),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...etaspotFields,
    ...boardTimetableFields,
    kind: Schema.Literal("etaspot"),
    format: Schema.Literal("json"),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    ...etaspotFields,
    kind: Schema.Literal("etaspot_boards"),
    format: Schema.Literal("json"),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("opentripplanner"),
    format: Schema.Literal("json"),
    /** Prefix the planner puts before every static id, as in `FEED:123`. */
    feedId: NonBlankStringSchema,
    /** Matches `routeIds` to the route's short name, for a feed that renumbers its ids. */
    routeIdField: Schema.optional(Schema.Literal("short_name")),
    routeIds: NonEmptyStringArraySchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("fleet_integrations"),
    format: Schema.Literal("json"),
    routeIds: NonEmptyStringArraySchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("swiftly"),
    format: Schema.Literal("json"),
    /**
     * The vendor repeats the timetable as its estimate wherever a trip waits to depart, so those
     * calls are marked as timetable times. `timetable-trip` also marks the trip's later stops, for
     * a feed that keeps projecting them from the timetable until it sees the vehicle leave.
     */
    originEstimates: Schema.optional(Schema.Literals(["timetable", "timetable-trip"])),
    /**
     * Keeps the calls of trips no vehicle is tracked on, marked as timetable times.
     * `timetable-unnamed` also lists the timetable's calls of trips the vendor names nowhere, for a
     * vendor that at times sends no untracked trips. Needs the timetable's trip IDs. Reseed after
     * declaring it.
     */
    untrackedTrips: Schema.optional(Schema.Literals(["timetable", "timetable-unnamed"])),
    /** Limits `untrackedTrips` to these routes, where the others run to a headway. */
    untrackedTripRouteIds: Schema.optional(NonEmptyStringArraySchema),
    /** Past this, a trip's own timetable time is listed: for a feed whose far estimates run early. */
    liveWithinMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    /** The static feed's pattern of the same name, for live route ids that carry the version too. */
    stripRouteIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
    /** The schedule's stop ids are the vendor's stop codes, not its stop ids. */
    stopIdSource: Schema.optional(Schema.Literal("code")),
    /** Vendor stop id → the schedule's stop id, for a stop whose code differs between the two. */
    stopIdOverrides: Schema.optional(StopIdOverridesSchema),
    /** The feed numbers every route's directions the opposite way to the schedule. */
    directionsReversed: Schema.optional(Schema.Literal(true)),
  }).check(
    Schema.makeFilter((feed) =>
      feed.untrackedTripRouteIds && !feed.untrackedTrips
        ? { path: ["untrackedTripRouteIds"], issue: "requires untrackedTrips" }
        : undefined,
    ),
  ),
  ferrySailingBoardsFeedSchema,
  ferryVesselSailingsFeedSchema,
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("tsimobile"),
    format: Schema.Literal("json"),
    gtfsIndex: TsimobileGtfsIndexSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("train_map"),
    /** The decrypted document; the wire body is an encrypted text envelope. */
    format: Schema.Literal("json"),
    decryption: TrainMapDecryptionSchema,
    /** Zone of each train's offset-free `updated_at` record time. */
    recordTimeZone: TimeZoneSchema,
    gtfsIndex: TrainMapGtfsIndexSchema,
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    cityRegions: StationTimetablesSourceSchema.fields.cityRegions,
    kind: Schema.Literal("station_timetables"),
    format: Schema.Literal("json"),
    /** Board history kept so a ride already past its polled station still carries its later calls. */
    lookbackHours: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
    lookaheadHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
    /** Seed-generated stations that every ride of a route calls at within the board window. */
    routeStations: Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema),
    /** Seed-generated direction of each line's published direction label. */
    directions: Schema.Record(
      NonBlankStringSchema,
      Schema.Record(NonBlankStringSchema, Schema.Union([Schema.Literal(0), Schema.Literal(1)])),
    ),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...gtfsRtFeedFields,
    ...socketFeedField,
    kind: Schema.Literal("vehicle_positions"),
    /**
     * The trip feed's `stripTripIdSuffixPattern`, so vehicles find their timetable direction.
     * Opt-in.
     */
    stripTripIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
    /**
     * TripShot's `/v1/p/liveStatus`, for a tenant whose GTFS-RT puts parked coaches on rides
     * still to run, their old positions stamped now. Only a coach on a ride listed as `Active`
     * vouches for a trip. The map also keeps one the list last heard from in five minutes, or
     * gives no time for. An unreadable list fails the vehicle read. Opt-in.
     */
    activeRidesFrom: Schema.optional(HttpUrlSchema),
  }).check(
    tripDirectionCodesCheck,
    Schema.makeFilter((feed) =>
      feed.stripTripIdSuffixPattern &&
      (feed.tripDirectionSource ||
        feed.routeIdSource ||
        feed.duplicateTripIdSuffixPattern ||
        feed.tripDirectionExtension ||
        feed.vehicleTripSource)
        ? {
            path: ["stripTripIdSuffixPattern"],
            issue: "can't be combined with another source of a vehicle's trip or direction",
          }
        : undefined,
    ),
  ),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...gtfsRtFeedFields,
    ...socketFeedField,
    kind: Schema.Literal("trip_updates"),
    /**
     * For a host that answers each feed once every few seconds, whoever asks: Worker instances share
     * one copy of the document through D1 for `pollIntervalSeconds`. Opt-in.
     */
    sharedCopies: Schema.optional(Schema.Literal(true)),
    /** For a feed too large to arrive within the default 2 seconds. Riders wait this long. Opt-in. */
    ...requestTimeoutField,
    /**
     * For an operator that refuses some of Cloudflare's data centres: a refused board lists
     * the last complete read any other one made, marked stale. Opt-in.
     */
    sharedLastGood: Schema.optional(Schema.Literal(true)),
    /**
     * `drop` takes trips that only repeat the timetable and that no vehicle tracks out of the live
     * departures; station boards list them as timetable times.
     * `drop-undelayed-trips` removes every trip stating no nonzero delay on any
     * call, for a feed with no positions or comparable timetable. `drop-untracked`
     * removes untracked trips that show no delay on any call, reading no
     * timetable. Opt-in.
     */
    scheduleOnlyPredictions: Schema.optional(
      Schema.Literals(["drop", "drop-untracked", "drop-undelayed-trips"]),
    ),
    /**
     * With `drop` or `drop-untracked`, keeps a trip still at its first stop and
     * leaving within 30 minutes though no current position tracks it:
     * `named-vehicle` when its update names a vehicle, `all` whether or not it does.
     */
    unstartedTrips: Schema.optional(Schema.Literals(["named-vehicle", "all"])),
    /**
     * Platforms where trips start and wait with no delay to state, so
     * `drop-undelayed-trips` would empty the terminal. A trip whose first listed
     * call is at one of them within `withinMinutes` stays.
     */
    undelayedOrigins: Schema.optional(
      Schema.Struct({
        stopIds: Schema.NonEmptyArray(Schema.String),
        withinMinutes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
      }),
    ),
    /**
     * Trips the feed lists with no route under IDs the timetable lacks, told by where they
     * call. A trip whose listed calls are exactly a pattern's last ones, the next within
     * `withinMinutes`, runs on that route to `endStopId`. Read by station boards only.
     */
    unlistedTripPatterns: Schema.optional(
      Schema.NonEmptyArray(
        Schema.Struct({
          stopIds: Schema.NonEmptyArray(Schema.String),
          routeId: Schema.String,
          directionId: Schema.Literals([0, 1]),
          endStopId: Schema.String,
          withinMinutes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
        }),
      ),
    ),
    /**
     * For a feed that under-reports small delays: a call past its predicted time stays listed
     * until a vehicle position clears the stop, or this long without one. Opt-in.
     */
    departureGraceSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 600 })),
    ),
    /**
     * A trip not yet started lists its first call SKIPPED without times and the next call timed.
     * That call is kept, at its timetable time plus the next call's delay, unless a vehicle on
     * the trip is past it. Calls already passed on an underway trip stay hidden. Opt-in.
     */
    skippedOriginIsPlaceholder: Schema.optional(Schema.Literal(true)),
    /**
     * For a feed whose NO_DATA calls are those the operator's own tracker calls delayed: a trip
     * that names its vehicle lists them as "Delayed", without a time. Opt-in, since elsewhere
     * NO_DATA marks a stop already passed, a cancelled trip or a bus nobody tracks.
     */
    noDataIsDelayed: Schema.optional(Schema.Literal(true)),
    /**
     * For a feed that lists calls this many minutes or more ahead at their timetable time: marks
     * them as timetable times, so cards draw them dashed. Counted from the feed's own timestamp.
     * Nothing is dropped. Opt-in.
     */
    timetableBeyondMinutes: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
    ),
    /**
     * For a feed whose NO_DATA calls are a named vehicle waiting to start its trip: takes each
     * one's time from the operator's NextBus prediction for that vehicle. Without one the call
     * stays hidden. Read by route cards only. Opt-in.
     */
    noDataTimes: Schema.optional(Schema.Literal("nextbus")),
    /**
     * For a feed whose trip IDs come from another export than the static feed: names each
     * trip's static counterpart by route, stop order and time, and ignores ID matches. Opt-in.
     */
    tripJoin: Schema.optional(Schema.Literal("stops-and-time")),
    /**
     * For a feed whose trip IDs are the static ones apart from a suffix that changes with the
     * calendar: finds each trip's static facts without it. Opt-in, declared on both feeds.
     */
    stripTripIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
    /**
     * For a feed whose trip IDs and stop sequences are the static ones but whose stop IDs come
     * from another export: places a call by its trip's published stop at that sequence. A call
     * it can't place is left out and marks the boards it may belong to partial. Opt-in.
     */
    stopJoin: Schema.optional(Schema.Literal("trip-sequence")),
    /**
     * For a feed that lists each trip to its end, but reports a vehicle between trips as one
     * lone call under the trip it finished: names that call by the trip its block starts there.
     * Opt-in; reseed after declaring it.
     */
    loneCallJoin: Schema.optional(
      Schema.Struct({
        by: Schema.Literal("block"),
        timeZone: TimeZoneSchema,
        /**
         * Station boards also list the block's next departures while the vehicle is still on an
         * earlier trip, marked as timetable times. Needs a `vehicle_positions` feed.
         */
        listsNextDepartures: Schema.optional(Schema.Literal(true)),
      }),
    ),
    /**
     * Station boards list a block's next departures as `loneCallJoin.listsNextDepartures` does, for
     * a feed that keeps each call under its own trip, so none is renamed. The seed files the blocks
     * of these routes alone. Opt-in; reseed after declaring it.
     */
    nextBlockDepartures: Schema.optional(
      Schema.Struct({
        timeZone: TimeZoneSchema,
        routeIds: Schema.Array(NonBlankStringSchema).check(Schema.isMinLength(1)),
      }),
    ),
    /**
     * For a feed that lists a trip only once it is about to run, where no update means on schedule:
     * station boards also list the timetabled calls of trips the feed doesn't name, marked as
     * timetable times. Needs the timetable's trip IDs. Opt-in; reseed after declaring it.
     *
     * `hide` goes with `scheduleOnlyPredictions: "drop"`, whose untracked trips station boards
     * otherwise list as timetable times, for a feed whose untracked trips mostly never run.
     */
    untrackedTrips: Schema.optional(Schema.Literals(["timetable", "hide"])),
    /**
     * With `untrackedTrips: "timetable"`, station boards also list a named trip's calls past the
     * last one its update lists: for a feed that predicts only as far as a horizon.
     */
    untrackedCallsAfterLast: Schema.optional(Schema.Literal(true)),
    /**
     * With `untrackedTrips: "timetable"`, the only routes whose unnamed trips are listed, for a
     * timetable that also runs school-only routes on days without school.
     */
    untrackedTripRouteIds: Schema.optional(NonEmptyStringArraySchema),
    /**
     * While the feed can't be read, station boards list the timetable's calls, never as live, beside
     * live times up to three minutes old. Opt-in; reseed after declaring it.
     */
    timetableDuringOutage: Schema.optional(Schema.Literal(true)),
    /**
     * Station boards read this feed and the host's vehicle positions one after the other, for a host
     * that refuses requests sent together.
     */
    readsInTurn: Schema.optional(Schema.Literal(true)),
    /**
     * The operator cancels trips only in its alerts' wording, never in this feed, so the timetable
     * never stands in for a board that couldn't be read. A cancelled trip would show as scheduled.
     */
    cancelsOnlyInAlerts: Schema.optional(Schema.Literal(true)),
    /**
     * Routes whose estimates are too far off to call live. Their updates are not read: station
     * boards list their timetabled calls instead, marked as timetable times. Needs the
     * timetable's trip IDs. Opt-in; reseed after declaring it.
     */
    timetableRouteIds: Schema.optional(NonEmptyStringArraySchema),
    /**
     * With `untrackedTrips`, for an operator that cancels trains only in an alert's wording: a
     * train a current alert plainly says will not run gets no timetable row. `url` is the GTFS-RT
     * alerts feed, read with this feed's auth. `tripNumberPattern` captures the train's number in
     * a trip ID.
     */
    cancelledTrainNotices: Schema.optional(
      Schema.Struct({ url: HttpUrlSchema, tripNumberPattern: IncidentIdentityPatternSchema }),
    ),
    /**
     * With `drop`, a trip outside the published schedule dates needs a tracked vehicle, a
     * stated delay or a feed-published offset. It hides unproven live trips too. Opt-in.
     */
    dropOutsideScheduleDates: Schema.optional(Schema.Literal(true)),
    /**
     * With `drop`, a time up to this many seconds after the timetable still repeats it, for
     * a publisher that pads some departures without observing a vehicle. Opt-in.
     */
    scheduleEchoLateSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 31, maximum: 120 })),
    ),
  }).check(
    tripDirectionCodesCheck,
    Schema.makeFilter((feed) => {
      if (feed.stopJoin && (feed.tripJoin || feed.stopIdAliases))
        return { path: ["stopJoin"], issue: "can't be combined with tripJoin or stopIdAliases" };
      if (
        feed.loneCallJoin &&
        (feed.tripJoin ||
          feed.stopJoin ||
          feed.stripTripIdSuffixPattern ||
          feed.completeTripUpdates ||
          feed.idNamespace)
      )
        return {
          path: ["loneCallJoin"],
          issue: "can't be combined with another join, completeTripUpdates or idNamespace",
        };
      if (
        feed.nextBlockDepartures &&
        (feed.loneCallJoin ||
          feed.tripJoin ||
          feed.stripTripIdSuffixPattern ||
          feed.duplicateTripIdSuffixPattern ||
          feed.idNamespace)
      )
        return {
          path: ["nextBlockDepartures"],
          issue: "requires the feed's trip IDs to be the timetable's, without loneCallJoin",
        };
      if (
        (feed.untrackedTrips === "timetable" || feed.timetableRouteIds) &&
        (feed.nextBlockDepartures ||
          ((feed.loneCallJoin || feed.tripJoin) && feed.timetableRouteIds) ||
          feed.stripTripIdSuffixPattern ||
          (feed.duplicateTripIdSuffixPattern && feed.timetableRouteIds) ||
          feed.idNamespace)
      )
        return {
          path: [feed.untrackedTrips === "timetable" ? "untrackedTrips" : "timetableRouteIds"],
          issue: "requires the feed's trip IDs to be the timetable's, without block departures",
        };
      if (feed.cancelledTrainNotices && feed.untrackedTrips !== "timetable")
        return { path: ["cancelledTrainNotices"], issue: 'requires untrackedTrips "timetable"' };
      if (
        feed.cancelsOnlyInAlerts &&
        (feed.timetableDuringOutage ||
          feed.timetableRouteIds ||
          (feed.untrackedTrips === "timetable" && !feed.cancelledTrainNotices))
      )
        return {
          path: ["cancelsOnlyInAlerts"],
          issue: "can't be combined with a timetable that would list its cancelled trips",
        };
      if (feed.untrackedCallsAfterLast && feed.untrackedTrips !== "timetable")
        return {
          path: ["untrackedCallsAfterLast"],
          issue: 'requires untrackedTrips "timetable"',
        };
      if (feed.untrackedTripRouteIds && feed.untrackedTrips !== "timetable")
        return { path: ["untrackedTripRouteIds"], issue: 'requires untrackedTrips "timetable"' };
      if (feed.untrackedTrips === "hide" && feed.scheduleOnlyPredictions !== "drop")
        return { path: ["untrackedTrips"], issue: 'requires scheduleOnlyPredictions "drop"' };
      if (
        feed.stripTripIdSuffixPattern &&
        (feed.tripJoin || feed.stopJoin || feed.tripDirectionSource || feed.routeIdSource)
      )
        return {
          path: ["stripTripIdSuffixPattern"],
          issue: "can't be combined with tripJoin, stopJoin, tripDirectionSource or routeIdSource",
        };
      if (feed.duplicateTripIdSuffixPattern && (feed.tripJoin || feed.stripTripIdSuffixPattern))
        return {
          path: ["duplicateTripIdSuffixPattern"],
          issue: "can't be combined with tripJoin or stripTripIdSuffixPattern",
        };
      if (
        feed.unstartedTrips &&
        feed.scheduleOnlyPredictions !== "drop" &&
        feed.scheduleOnlyPredictions !== "drop-untracked"
      )
        return {
          path: ["unstartedTrips"],
          issue: 'requires scheduleOnlyPredictions "drop" or "drop-untracked"',
        };
      if (feed.undelayedOrigins && feed.scheduleOnlyPredictions !== "drop-undelayed-trips")
        return {
          path: ["undelayedOrigins"],
          issue: 'requires scheduleOnlyPredictions "drop-undelayed-trips"',
        };
      if (feed.scheduleOnlyPredictions === "drop") return undefined;
      const field = (["dropOutsideScheduleDates", "scheduleEchoLateSeconds"] as const).find(
        (name) => feed[name] !== undefined,
      );
      return field && { path: [field], issue: 'requires scheduleOnlyPredictions "drop"' };
    }),
  ),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...gtfsRtFeedFields,
    kind: Schema.Literal("station_trip_updates"),
    /**
     * For an operator that refuses some of Cloudflare's data centres: a refused board lists
     * the last complete read any other one made, marked stale. Opt-in.
     */
    sharedLastGood: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("nextbus"),
    /** NextBus route tag to static route ID. Only listed routes are read. */
    routeMap: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
    /**
     * NextBus stop tag to static stop ID, for a static feed with its own stop IDs.
     * Only listed stops are read, by tag.
     */
    stopMap: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  }),
  stationDeparturesFeedSchema,
  Schema.Struct({
    ...realtimeFeedCommonFields,
    ...unsupportedAcceptField,
    kind: Schema.Literal("tmix_anyride"),
    /**
     * Required: AnyRide is multi-tenant, so an operator prefix is the only
     * thing keeping other municipalities' vehicles off this agency's map.
     */
    operatorPrefix: NonBlankStringSchema,
    /** Request headers the tenant's own web app sends; absent sends none. */
    profile: Schema.optional(AnyRideProfileSchema),
    /** Seed-generated GTFS stop ID → AnyRide external stop-area query. Presence opts into generation. */
    stopAreaMap: Schema.optional(Schema.Record(Schema.String, NonBlankStringSchema)),
    /** GTFS stop ID → AnyRide external stop-area ID, for the few stops whose IDs differ. */
    stopAreaOverrides: Schema.optional(Schema.Record(Schema.String, NonBlankStringSchema)),
    /** Collapse one physical bus reported through several calls. Opt-in. */
    duplicateVehicleFixes: Schema.optional(TmixDuplicateVehicleFixesSchema),
  }).check(
    Schema.makeFilter((feed) => {
      if (feed.format !== "json") {
        return { path: ["format"], issue: "must be json for tmix_anyride feeds" };
      }
      return undefined;
    }),
  ),
]);
export type RealtimeFeedConfig = Schema.Schema.Type<typeof RealtimeFeedConfigSchema>;

export const StaticGtfsFeedSchema = Schema.Struct({
  idNamespace: Schema.optional(FeedNamespaceSchema),
  stripIdPrefixPattern: Schema.optional(IdPrefixPatternSchema),
  /** Rewrites this feed's stop ids and parent stations at ingest, so an operator renumbering keeps stored ids. */
  stopIdRewrite: Schema.optional(
    Schema.Struct({ pattern: IdPrefixPatternSchema, replacement: NonBlankStringSchema }),
  ),
  /** Stores each stop under its public `stop_code`, for a live source that names stops by it. */
  stopIdField: Schema.optional(Schema.Literal("stop_code")),
  /** Files direction, final stop and headsign without this suffix. Declare it on the trip feed too. */
  stripTripIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
  /**
   * Drops the version a publisher adds to every route id at each service change, so stored, saved
   * and alert route ids stay the same. Declare it on the Swiftly feed too.
   */
  stripRouteIdSuffixPattern: Schema.optional(IdSuffixPatternSchema),
  name: Schema.optional(NonBlankStringSchema),
  url: HttpUrlSchema,
  cacheFileName: Schema.optional(NonBlankStringSchema),
  /** Download as a browser page load, for an official archive behind bot detection. */
  requestProfile: Schema.optional(Schema.Literal("browser-navigation")),
  /**
   * How the archive's address ends, for an operator that moves it with each upload. `url` is then
   * the page that links it.
   */
  archiveLink: Schema.optional(NonBlankStringSchema),
  /** Builds the archive from station boards instead of downloading a published GTFS. */
  zenbus: Schema.optional(Schema.Struct({ timeZone: TimeZoneSchema })),
  samsaraStations: Schema.optional(
    Schema.Struct({
      timeZone: TimeZoneSchema,
      routeAliases: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
      coordinateOverrides: Schema.optional(
        Schema.Record(
          NonBlankStringSchema,
          Schema.Struct({ lat: Schema.Number, lon: Schema.Number }),
        ),
      ),
    }),
  ),
  passio: Schema.optional(
    Schema.Struct({ userId: NonBlankStringSchema, timeZone: TimeZoneSchema }),
  ),
  /** Builds the archive from a MyRide rider site's route map, for an operator with no GTFS. */
  tripspark: Schema.optional(
    Schema.Struct({
      timeZone: TimeZoneSchema,
      /** As on the site's `tripspark` realtime feed. */
      sessionTokenArgument: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
    }),
  ),
  stationTimetables: Schema.optional(
    Schema.Struct({
      ...StationTimetablesSourceSchema.fields,
      /** Zone the archive's scheduled times of day are written in. */
      timeZone: TimeZoneSchema,
    }),
  ),
  /** Credentials for the station board requests, or a key for a published archive. */
  auth: Schema.optional(FeedAuthSchema),
}).check(
  Schema.makeFilter((feed) =>
    feed.auth &&
    !feed.stationTimetables &&
    // The key is added as the request is sent. In the declared URL or curl's arguments it
    // could reach a log or process list.
    ((feed.auth.type !== "header" &&
      feed.auth.type !== "query_param" &&
      feed.auth.type !== "token_login") ||
      !feed.auth.secretName ||
      (feed.auth.type === "query_param" &&
        new URL(feed.url).searchParams.has(feed.auth.parameterName)) ||
      feed.requestProfile ||
      feed.zenbus ||
      feed.passio ||
      feed.tripspark ||
      feed.samsaraStations)
      ? {
          path: ["auth"],
          issue:
            "requires stationTimetables, or a header, query_param or token_login secret on a plain archive download",
        }
      : feed.archiveLink &&
          (feed.auth ||
            feed.requestProfile ||
            feed.stationTimetables ||
            feed.zenbus ||
            feed.passio ||
            feed.tripspark ||
            feed.samsaraStations)
        ? { path: ["archiveLink"], issue: "requires a plain archive download" }
        : undefined,
  ),
);
export type StaticGtfsFeed = Schema.Schema.Type<typeof StaticGtfsFeedSchema>;

export const StaticTopologySourceSchema = Schema.Struct({
  /** Published fleet services with live positions but no stop or shape feed. */
  vehicleOnlyRoutes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: NonBlankStringSchema,
        shortName: NonBlankStringSchema,
        longName: NonBlankStringSchema,
        /** Timetable stops the service calls at, so boards there keep its departures. */
        stopIds: Schema.optional(NonEmptyStringArraySchema),
      }),
    ),
  ),
  routeDirectionIds: Schema.optional(Schema.Record(NonBlankStringSchema, Schema.Literals([0, 1]))),
  additionalRouteTypes: Schema.optional(
    Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  /** Source operators selected from a shared GTFS archive. Realtime is restricted to seeded trips. */
  sourceAgencyIds: Schema.optional(NonEmptyStringArraySchema),
  /**
   * The only raw GTFS route IDs taken from a shared static and GTFS-RT feed, so routes the
   * publisher adds later stay out. Realtime is restricted to seeded trips.
   */
  includedRouteIds: Schema.optional(NonEmptyStringArraySchema),
  /** Raw GTFS route IDs omitted from rider-facing topology, before ID folding. */
  excludedRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  feeds: Schema.optional(Schema.Array(StaticGtfsFeedSchema)),
  defaultColor: Schema.optional(NonBlankStringSchema),
  defaultTextColor: Schema.optional(NonBlankStringSchema),
  /**
   * Seed every route with `defaultColor` and `defaultTextColor` instead of the
   * feed's `route_color` and `route_text_color`. For feeds that publish one
   * placeholder colour on every route.
   */
  ignoreFeedRouteColors: Schema.optional(Schema.Boolean),
  /**
   * Name each platform stop after its parent station. For feeds whose platform
   * `stop_name` is only a track or bay label.
   */
  useParentStationNames: Schema.optional(Schema.Boolean),
  source: Schema.optional(Schema.Union([Schema.Literal("nextbus"), Schema.Literal("seed")])),
  agencySlug: Schema.optional(NonBlankStringSchema),
  /** Field used as the stable route ID across static and realtime feeds. */
  routeIdField: Schema.optional(Schema.Union([Schema.Literal("id"), Schema.Literal("short_name")])),
}).check(
  Schema.makeFilter((topology) => {
    const issues: Schema.FilterIssue[] = [];
    const feeds = topology.feeds ?? [];
    const vehicleRouteIds = (topology.vehicleOnlyRoutes ?? []).map((route) => route.id);
    if (duplicateValues(vehicleRouteIds).length > 0)
      issues.push(...duplicateIssue(["vehicleOnlyRoutes"], vehicleRouteIds));
    const feedUrls = feeds.map((feed) => feed.url);
    if (duplicateValues(feedUrls).length > 0) {
      issues.push(...duplicateIssue(["feeds"], feedUrls));
    }
    if (
      feeds.length > 0 &&
      (topology.source ?? "nextbus") === "nextbus" &&
      topology.agencySlug === undefined
    ) {
      issues.push({
        path: ["agencySlug"],
        issue: "is required when staticTopology.source is nextbus",
      });
    }
    return issues;
  }),
);
export type StaticTopologySource = Schema.Schema.Type<typeof StaticTopologySourceSchema>;

export const CityPresetSchema = Schema.Struct({
  name: NonBlankStringSchema,
  lat: LatitudeSchema,
  lon: LongitudeSchema,
});
export type CityPreset = Schema.Schema.Type<typeof CityPresetSchema>;

/** Declarative per-agency route id normalization applied by Core interpretation. */
export const RouteIdNormalizationSchema = Schema.Struct({
  /** Versioned feed route IDs mapped to stable public route IDs. */
  aliases: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /** Case-insensitive prefix stripped unless the next character is a letter. */
  stripPrefix: Schema.optional(NonBlankStringSchema),
  /** Regex source with exactly one capture group; the group is the normalized id. */
  extractPattern: Schema.optional(NonBlankStringSchema),
  /** For single-word ids that are ordinary words: only a whole word in alert text names one. */
  wholeWordRouteIds: Schema.optional(Schema.Boolean),
  /** Public route IDs that name a route in alert text only as a whole word in their own case. */
  caseSensitiveRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
}).check(
  Schema.makeFilter((config) => {
    if (config.extractPattern === undefined) return undefined;
    try {
      new RegExp(config.extractPattern);
    } catch {
      return {
        path: ["extractPattern"],
        issue: "must be a valid regular expression",
      };
    }
    return countCaptureGroups(config.extractPattern) === 1
      ? undefined
      : {
          path: ["extractPattern"],
          issue: "must contain exactly one capture group",
        };
  }),
);
export type RouteIdNormalization = Schema.Schema.Type<typeof RouteIdNormalizationSchema>;

/** Counts regex capture groups, ignoring escaped parens and character classes. */
function countCaptureGroups(source: string): number {
  let count = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "]") {
      inClass = false;
      continue;
    }
    if (!inClass && char === "(" && source[i + 1] !== "?") count += 1;
  }
  return count;
}

/** Alert categories shared by every agency-facing snapshot. */
export const AlertKindSchema = Schema.Union([
  Schema.Literal("delay"),
  Schema.Literal("slow-service"),
  Schema.Literal("suspension"),
  Schema.Literal("accessibility"),
  Schema.Literal("upcoming"),
  Schema.Literal("information"),
]);
export type AlertKind = Schema.Schema.Type<typeof AlertKindSchema>;

/** Source-independent service-change detail used by surface presentation. */
export const AlertServiceChangeSchema = Schema.Literal("detour");
export type AlertServiceChange = Schema.Schema.Type<typeof AlertServiceChangeSchema>;

/** Scope of the operational impact, distinct from its severity. */
export const AlertScopeSchema = Schema.Union([
  Schema.Literal("network"),
  Schema.Literal("line"),
  Schema.Literal("segment"),
  Schema.Literal("station"),
  Schema.Literal("route"),
  /** Named trips only, such as a cancelled departure. */
  Schema.Literal("trip"),
]);
export type AlertScope = Schema.Schema.Type<typeof AlertScopeSchema>;

const AlertEffectValueSchema = Schema.Union([NonBlankStringSchema, FiniteNumberSchema]);
export const AlertSourceValueSchema = Schema.Union([
  NonBlankStringSchema,
  FiniteNumberSchema,
  Schema.Boolean,
]);
export type AlertSourceValue = Schema.Schema.Type<typeof AlertSourceValueSchema>;

/** A generic predicate evaluated against protocol fields and optional text. */
export const AlertInterpretationRuleSchema = Schema.Struct({
  priority: Schema.optional(Schema.Int),
  /**
   * Applies only to a notice the other rules rate below severe. What it raises to severe is
   * deduplicated by description too, and its pushes give way to every other push.
   */
  raisesOnly: Schema.optional(Schema.Literal(true)),
  /** Rates what it matches as it says, even below the agency's `minimumSeverity`. */
  belowMinimum: Schema.optional(Schema.Literal(true)),
  match: Schema.Struct({
    effects: Schema.optional(Schema.Array(AlertEffectValueSchema)),
    /** Never matches an alert with one of these effects; not a predicate on its own. */
    excludeEffects: Schema.optional(Schema.Array(AlertEffectValueSchema)),
    sourceField: Schema.optional(NonBlankStringSchema),
    sourceValue: Schema.optional(AlertSourceValueSchema),
    textIncludes: Schema.optional(NonEmptyStringArraySchema),
    titleIncludes: Schema.optional(NonEmptyStringArraySchema),
    /**
     * Regex sources read against the same lowercased text as `textIncludes`, for wording
     * defined by its structure (any tense or contraction) rather than listed phrases.
     */
    textPatterns: Schema.optional(
      Schema.Array(
        NonBlankStringSchema.check(
          Schema.makeFilter((pattern) => {
            try {
              new RegExp(pattern, "u");
              return undefined;
            } catch {
              return "must be a valid regular expression";
            }
          }),
        ),
      ).check(Schema.isMinLength(1)),
    ),
    /**
     * Matches wording that plainly stops the whole service today, in this zone. For a page
     * reader's notices, whose update time is the time of the read.
     */
    wholeServiceStopTimezone: Schema.optional(TimeZoneSchema),
    /**
     * Matches a notice whose posting date and every named day are long past in this zone. For a
     * page reader's notices, whose update time is the time of the read.
     */
    outdatedTimezone: Schema.optional(TimeZoneSchema),
    /**
     * Matches a notice whose every sentence is plainly this and nothing that may be lost service.
     * For agencies whose other notices all rate severe. `partial` is wider: every sentence is
     * recognised and each loss is limited to named places or hours.
     */
    plainImpact: Schema.optional(Schema.Literals(["harmless", "delay", "detour", "partial"])),
  }),
  result: Schema.Struct({
    kind: AlertKindSchema,
    severity: SeveritySchema,
    serviceChange: Schema.optional(AlertServiceChangeSchema),
    /**
     * The only routes this wording is about. Used when the notice selects no route, trip or stop
     * and nothing it says reaches the whole network.
     */
    routeIds: Schema.optional(NonEmptyStringArraySchema),
  }),
}).check(
  Schema.makeFilter((rule) => {
    const { effects, sourceField, sourceValue, textIncludes, titleIncludes, textPatterns } =
      rule.match;
    const hasPredicate =
      (effects?.length ?? 0) > 0 ||
      sourceField !== undefined ||
      rule.match.wholeServiceStopTimezone !== undefined ||
      rule.match.outdatedTimezone !== undefined ||
      rule.match.plainImpact !== undefined ||
      (textIncludes?.length ?? 0) > 0 ||
      (titleIncludes?.length ?? 0) > 0 ||
      (textPatterns?.length ?? 0) > 0;
    if (sourceValue !== undefined && sourceField === undefined) {
      return { path: ["match", "sourceValue"], issue: "requires sourceField" };
    }
    return hasPredicate ? undefined : { path: ["match"], issue: "must declare a predicate" };
  }),
);
export type AlertInterpretationRule = Schema.Schema.Type<typeof AlertInterpretationRuleSchema>;

/** A day the operator's own page says the agency, or some of its routes, has no service. */
const StatedClosureSchema = Schema.Struct({
  /** Local calendar day, `YYYY-MM-DD`. */
  date: Schema.String.check(
    Schema.makeFilter((date) => {
      const day = /^\d{4}-\d{2}-\d{2}$/u.test(date) ? new Date(`${date}T00:00:00Z`) : undefined;
      return day && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date)
        ? undefined
        : `"${date}" is not a calendar date written YYYY-MM-DD`;
    }),
  ),
  /** The operator's wording, copied exactly. */
  text: NonBlankStringSchema,
  /** The page that says so. */
  url: HttpUrlSchema,
  /** The static route ids that don't run, when the rest of the agency does. */
  routeIds: Schema.optional(NonEmptyStringArraySchema),
});

/** Declarative Core alert interpretation and attribution policy for a manifest. */
export const AlertInterpretationConfigSchema = Schema.Struct({
  /** Treat explicit title dates and holiday occurrence clauses as impact windows. */
  titleDateTimezone: Schema.optional(TimeZoneSchema),
  /** A notice stating one numeric month/day/year without service applies on that day alone. */
  noServiceDateTimezone: Schema.optional(TimeZoneSchema),
  /**
   * Each day a notice names applies on its own, when every sentence reads plainly. Otherwise a
   * plainly stated full closure is added beside the unchanged notice on its day.
   */
  datedSentencesTimezone: Schema.optional(TimeZoneSchema),
  /**
   * Full-day closures of the whole agency, or of named routes, that the operator states on a page
   * production can't read, or in definite wording the reader can't parse. They only add to the alerts: an
   * unread page still counts as unread.
   */
  statedClosures: Schema.optional(
    Schema.Array(StatedClosureSchema).check(
      Schema.isMinLength(1),
      Schema.makeFilter((closures) =>
        duplicateIssue(
          [],
          closures.map(({ date, routeIds }) => [date, ...(routeIds ?? [])].join(" ")),
        ),
      ),
    ),
  ),
  /** Other names the operator's own notices give the whole service, for reading its closures. */
  closureNames: Schema.optional(NonEmptyStringArraySchema),
  /** Services the operator runs beside this network, whose own sentences never doubt a closure. */
  separateServices: Schema.optional(NonEmptyStringArraySchema),
  /**
   * What heads the operator's list of holidays without service when the list doesn't say so itself,
   * such as "Holidays" or "Holiday Closures". Declare it only when the operator says elsewhere
   * that nothing runs.
   */
  closedHolidaysLabel: Schema.optional(NonBlankStringSchema),
  /** The lines in each area that the operator's notices name, such as "Hill Service: No Service". */
  serviceAreas: Schema.optional(Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema)),
  /** Preserve verified machine service windows when title dates are publication captions. */
  preserveFeedPeriods: Schema.optional(Schema.Boolean),
  /** Exact publisher timestamp used to mean an unknown retirement. */
  openEndedEndTimestamp: Schema.optional(FiniteNumberSchema),
  /** A GTFS-RT period ending at local midnight names its last day, so it lasts through it. */
  inclusiveEndDates: Schema.optional(Schema.Boolean),
  /** Reconcile untimed web copies only against a unique matching timed incident. */
  reconcileUntimedNotices: Schema.optional(Schema.Boolean),
  /** One capture containing a feed stop ID in an explicitly published stop-scoped notice. */
  stopIdPattern: Schema.optional(IncidentIdentityPatternSchema),
  /** Retire paired publication-dated cancellations only after an explicit later restoration. */
  reconcilePublishedRestorations: Schema.optional(Schema.Boolean),
  lineIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  routeLineMap: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /** Published route names used only when an alert carries no explicit route scope, on any transport. */
  routeNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonEmptyStringArraySchema)),
  /**
   * A notice that opens with one of `routeNames` is about the routes it names, for a feed that
   * files it under another route or under every stop of the line. With "only", names count nowhere
   * else, so a notice without routes stays as wide as published.
   */
  openingRouteNames: Schema.optional(Schema.Union([Schema.Literal(true), Schema.Literal("only")])),
  rules: Schema.optional(Schema.Array(AlertInterpretationRuleSchema)),
  /** Only a `plainImpact` or `belowMinimum` rule rates this agency's notices lower. */
  minimumSeverity: Schema.optional(Schema.Literal("severe")),
  /**
   * Exact texts of permanent rider reminders. A notice saying only one of them, with no
   * stated effect, is degraded and no longer holds back all-clears.
   */
  standingNotices: Schema.optional(NonEmptyStringArraySchema),
  routeIdNormalization: Schema.optional(RouteIdNormalizationSchema),
  /** Notices naming several stretches in prose keep every route they select. Opt-in. */
  inferSpans: Schema.optional(Schema.Literal(false)),
  /** Ignore a leading `Line N:` segment when comparing duplicate alert titles. */
  stripLinePrefixFromTitle: Schema.optional(Schema.Boolean),
  equipmentKeywords: Schema.optional(
    Schema.Record(NonBlankStringSchema, Schema.Array(NonBlankStringSchema)),
  ),
});
export type AlertInterpretationConfig = Schema.Schema.Type<typeof AlertInterpretationConfigSchema>;

const NonEmptyBoundsSchema = Schema.Array(BoundingBoxSchema).check(Schema.isMinLength(1));
const NonEmptyTransitModesSchema = Schema.Array(TransitModeSchema).check(Schema.isMinLength(1));

/** A source's required acknowledgement, linked beside its live times. */
export const LiveCreditSchema = Schema.Struct({
  text: NonBlankStringSchema,
  url: HttpUrlSchema,
});

export const AttributionTranslationSchema = Schema.Struct({
  name: Schema.optional(NonBlankStringSchema),
  url: Schema.optional(HttpUrlSchema),
  license: Schema.optional(NonBlankStringSchema),
  licenseIsStatement: Schema.optional(Schema.Boolean),
  liveCredit: Schema.optional(LiveCreditSchema),
});
export type AttributionTranslation = Schema.Schema.Type<typeof AttributionTranslationSchema>;

/** Defaults apply; a locale entry overrides only the fields it sets. */
export const AttributionSchema = Schema.Struct({
  name: NonBlankStringSchema,
  url: HttpUrlSchema,
  license: NonBlankStringSchema,
  /** Render a required acknowledgement verbatim instead of adding a licence prefix. */
  licenseIsStatement: Schema.optional(Schema.Boolean),
  /** Shown on station cards, Nearby and the route map, where the source requires it. */
  liveCredit: Schema.optional(LiveCreditSchema),
  /** Show the date and time of the source's last update, where its terms ask for both. */
  showsUpdateTime: Schema.optional(Schema.Literal(true)),
  translations: Schema.optional(Schema.Record(LocaleSchema, AttributionTranslationSchema)),
});
export type Attribution = Schema.Schema.Type<typeof AttributionSchema>;

/** Look up the locale tag then its base language; fall back to defaults. */
export function resolveLocalizedAttribution(
  attribution: Attribution,
  locale: string,
): {
  readonly name: string;
  readonly url: string;
  readonly license: string;
  readonly licenseIsStatement?: boolean;
  readonly liveCredit?: Attribution["liveCredit"];
} {
  const translations = attribution.translations ?? {};
  const key = lookupLocaleTag(locale, Object.keys(translations));
  const variant = key === undefined ? undefined : translations[key];
  const licenseIsStatement = variant?.licenseIsStatement ?? attribution.licenseIsStatement;
  const liveCredit = variant?.liveCredit ?? attribution.liveCredit;
  return {
    name: variant?.name ?? attribution.name,
    url: variant?.url ?? attribution.url,
    license: variant?.license ?? attribution.license,
    ...(licenseIsStatement === undefined ? {} : { licenseIsStatement }),
    ...(liveCredit === undefined ? {} : { liveCredit }),
  };
}

const agencyManifestFields = {
  id: NonBlankStringSchema,
  name: NonBlankStringSchema,
  shortName: Schema.optional(NonBlankStringSchema),
  /** Rider-facing city or region served, independent of the operator name. */
  serviceArea: Schema.optional(NonBlankStringSchema),
  serviceAreaTranslations: Schema.optional(Schema.Record(LocaleSchema, NonBlankStringSchema)),
  brandColor: Schema.optional(NonBlankStringSchema),
  locale: LocaleSchema,
  timezone: TimeZoneSchema,
  bounds: NonEmptyBoundsSchema,
  focus: Schema.optional(Schema.Struct({ lat: LatitudeSchema, lon: LongitudeSchema })),
  modes: NonEmptyTransitModesSchema,
  proximity: Schema.optional(ProximityConfigSchema),
  stationService: StationServiceSchema,
  attribution: AttributionSchema,
  status: Schema.Union([Schema.Literal("active"), Schema.Literal("experimental")]),
  scope: Schema.optional(AgencyScopeSchema),
  jurisdiction: Schema.optional(AgencyJurisdictionSchema),
  cityPresets: Schema.optional(Schema.Array(CityPresetSchema)),
  /**
   * Onboarding route ids for the Favourites tab's Popular Routes section.
   * Provider-owned data. No component may hardcode one agency's network
   *. Omit it when the agency has no suggestions. The section
   * hides then.
   */
  popularSurfaceRoutes: Schema.optional(
    NonEmptyStringArraySchema.check(
      Schema.makeFilter((ids) =>
        duplicateValues(ids).length > 0 ? duplicateIssue([], ids) : undefined,
      ),
    ),
  ),
  directionLiterals: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /** Public route designators for chips whose canonical feed IDs differ from their short names. */
  routeShortNames: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
  /** The feed's short names are its own route IDs, so screens name routes by long name. Display only. */
  internalRouteNumbers: Schema.optional(Schema.Boolean),
  routeInterpretation: Schema.optional(RouteInterpretationConfigSchema),
  alertInterpretation: Schema.optional(AlertInterpretationConfigSchema),
} as const;

interface ManifestValidationShape {
  readonly bounds: readonly BoundingBox[];
  readonly modes: readonly TransitMode[];
  readonly stationService: StationServiceConfig | readonly StationServiceConfig[];
  readonly cityPresets?: readonly CityPreset[];
}

const agencyManifestSemanticCheck = Schema.makeFilter<ManifestValidationShape>((manifest) => {
  const issues: Schema.FilterIssue[] = [];
  if (duplicateValues(manifest.modes).length > 0) {
    issues.push(...duplicateIssue(["modes"], manifest.modes));
  }
  for (const service of normalizeStationServices(manifest.stationService)) {
    if (!manifest.modes.includes(service.routeType)) {
      issues.push({
        path: ["stationService", "routeType"],
        issue: `requires the ${service.routeType} mode to be declared`,
      });
    }
  }
  for (const preset of manifest.cityPresets ?? []) {
    if (
      !manifest.bounds.some(
        (bounds) =>
          preset.lat >= bounds.minLat &&
          preset.lat <= bounds.maxLat &&
          preset.lon >= bounds.minLon &&
          preset.lon <= bounds.maxLon,
      )
    ) {
      issues.push({
        path: ["cityPresets"],
        issue: `preset "${preset.name}" must fall inside a declared bounds entry`,
      });
    }
  }
  return issues;
});

export const AgencyManifestSchema = Schema.Struct(agencyManifestFields).check(
  agencyManifestSemanticCheck,
);
export type AgencyManifest = Schema.Schema.Type<typeof AgencyManifestSchema>;

export const AgencyManifestConfigSchema = Schema.Struct({
  ...agencyManifestFields,
  alerts: Schema.optional(Schema.Array(AlertSourceSchema)),
  staticTopology: StaticTopologySourceSchema,
  realtime: Schema.Struct({
    feeds: Schema.Array(RealtimeFeedConfigSchema).check(Schema.isMinLength(1)),
  }),
}).check(agencyManifestSemanticCheck);
export type AgencyManifestConfig = Schema.Schema.Type<typeof AgencyManifestConfigSchema>;

export function parseAgencyManifestConfig(raw: unknown): {
  readonly manifest: AgencyManifest;
  readonly staticTopology: StaticTopologySource;
  readonly realtime: { readonly feeds: readonly RealtimeFeedConfig[] };
  readonly alerts?: readonly AlertSource[];
} {
  const decoded = Schema.decodeUnknownSync(AgencyManifestConfigSchema)(raw);
  const { staticTopology, realtime, alerts, ...manifest } = decoded;
  return {
    manifest,
    staticTopology,
    realtime,
    alerts,
  };
}

const SchematicPointSchema = Schema.Struct({
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
});

/** Stable, agency-scoped identity for a station drawn on a schematic. */
export const SchematicStationIdSchema = NonBlankStringSchema.check(
  Schema.makeFilter((value) =>
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
      ? undefined
      : "must be a lowercase kebab-case schematic station id",
  ),
);
export type SchematicStationId = Schema.Schema.Type<typeof SchematicStationIdSchema>;

export const SchematicLineSchema = Schema.Struct({
  id: NonBlankStringSchema,
  name: NonBlankStringSchema,
  color: NonBlankStringSchema,
  /** Ordered polyline of schematic-space points tracing the full line path. */
  points: Schema.Array(SchematicPointSchema).check(Schema.isMinLength(1)),
});
export type SchematicLine = Schema.Schema.Type<typeof SchematicLineSchema>;

/** Hand-tuned text-label placement for a station on the schematic canvas. */
export const SchematicLabelSchema = Schema.Struct({
  leader: Schema.optional(Schema.Boolean),
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
  rot: Schema.optional(FiniteNumberSchema),
  anchor: Schema.optional(
    Schema.Union([
      Schema.Literal("start"),
      Schema.Literal("middle"),
      Schema.Literal("end"),
      Schema.Literal("inherit"),
    ]),
  ),
});
export type SchematicLabel = Schema.Schema.Type<typeof SchematicLabelSchema>;

export const SchematicStationSchema = Schema.Struct({
  id: SchematicStationIdSchema,
  name: NonBlankStringSchema,
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
  /** Ids (SchematicLine.id) of every line serving this station. */
  lines: NonEmptyStringArraySchema,
  accessible: Schema.optional(Schema.Boolean),
  /** End-of-line station; renderers may emphasize it like an interchange. */
  terminal: Schema.optional(Schema.Boolean),
  label: Schema.optional(SchematicLabelSchema),
});
export type SchematicStation = Schema.Schema.Type<typeof SchematicStationSchema>;

/** Round line-bullet rendered directly onto the schematic canvas. */
export const SchematicBadgeSchema = Schema.Struct({
  line: NonBlankStringSchema,
  /** Some agencies use a badge color without a numeric label. */
  num: Schema.String,
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
  color: NonBlankStringSchema,
  textColor: NonBlankStringSchema,
});
export type SchematicBadge = Schema.Schema.Type<typeof SchematicBadgeSchema>;

/**
 * Default camera framing for the schematic: the region operators see on
 * open plus the zoom range they may reach.
 */
const SchematicBoundsSchema = Schema.Struct({
  minX: FiniteNumberSchema,
  maxX: FiniteNumberSchema,
  minY: FiniteNumberSchema,
  maxY: FiniteNumberSchema,
}).check(
  Schema.makeFilter((bounds) => {
    const issues: Schema.FilterIssue[] = [];
    if (bounds.minX > bounds.maxX) {
      issues.push({ path: ["minX"], issue: "must be less than or equal to maxX" });
    }
    if (bounds.minY > bounds.maxY) {
      issues.push({ path: ["minY"], issue: "must be less than or equal to maxY" });
    }
    return issues;
  }),
);

export const SchematicViewportConfigSchema = Schema.Struct({
  bounds: SchematicBoundsSchema,
  minZoom: PositiveFiniteNumberSchema,
  maxZoom: PositiveFiniteNumberSchema,
}).check(
  Schema.makeFilter((viewport) =>
    viewport.minZoom <= viewport.maxZoom
      ? undefined
      : { path: ["minZoom"], issue: "must be less than or equal to maxZoom" },
  ),
);
export type SchematicViewportConfig = Schema.Schema.Type<typeof SchematicViewportConfigSchema>;

/**
 * Geographic reference anchors binding WGS84 coordinates to schematic
 * space (two west/east lon→x pairs, two north/south lat→y pairs).
 */
export const SchematicGeoProjectionSchema = Schema.Struct({
  refLonWest: LongitudeSchema,
  refLonEast: LongitudeSchema,
  refXWest: FiniteNumberSchema,
  refXEast: FiniteNumberSchema,
  refLatNorth: LatitudeSchema,
  refLatSouth: LatitudeSchema,
  refYNorth: FiniteNumberSchema,
  refYSouth: FiniteNumberSchema,
}).check(
  Schema.makeFilter((projection) => {
    const issues: Schema.FilterIssue[] = [];
    if (projection.refLonWest >= projection.refLonEast) {
      issues.push({
        path: ["refLonWest"],
        issue: "must be less than refLonEast",
      });
    }
    if (projection.refLatSouth >= projection.refLatNorth) {
      issues.push({
        path: ["refLatSouth"],
        issue: "must be less than refLatNorth",
      });
    }
    if (projection.refXWest === projection.refXEast) {
      issues.push({ path: ["refXWest"], issue: "must differ from refXEast" });
    }
    if (projection.refYNorth === projection.refYSouth) {
      issues.push({ path: ["refYNorth"], issue: "must differ from refYSouth" });
    }
    return issues;
  }),
);
export type SchematicGeoProjection = Schema.Schema.Type<typeof SchematicGeoProjectionSchema>;

/**
 * Declarative corner geometry: when a span traverses `stationId` on `lineId`,
 * renderers splice in the U-turn legs `before`/`after` the station anchor,
 * oriented by approach direction.
 */
export const SchematicCornerInsertionSchema = Schema.Struct({
  lineId: NonBlankStringSchema,
  stationId: SchematicStationIdSchema,
  before: SchematicPointSchema,
  after: SchematicPointSchema,
});
export type SchematicCornerInsertion = Schema.Schema.Type<typeof SchematicCornerInsertionSchema>;

/** Optional geographic station index used by Core's automatic stations port. */
export const SchematicStationIndexEntrySchema = Schema.Struct({
  id: NonBlankStringSchema,
  schematicId: Schema.optional(SchematicStationIdSchema),
  name: NonBlankStringSchema,
  lat: LatitudeSchema,
  lon: LongitudeSchema,
  lines: Schema.Array(NonBlankStringSchema),
  platformIds: Schema.Array(NonBlankStringSchema),
  /** Feed-owned boarding routes, independent of the simplified drawing. */
  departureRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /**
   * Nearby feed stops whose departures the station's card also lists. They are not
   * platforms, so an alert naming one keeps its own scope and never resolves to
   * the station. Seed-generated from `departureStopAliases`.
   */
  departureStopIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /**
   * Destination terminal per lowercase direction word, declared on stations
   * where the feed's direction vocabulary misleads on its own. Station cards
   * show the terminal instead of the direction word, and only there: every
   * other station renders plain labels. Any agency declares the same field
   * on its own entries, and reseeds preserve it with the other curated
   * fields. No consumer branches on agency or station identity.
   */
  directionTermini: Schema.optional(Schema.Record(NonBlankStringSchema, NonBlankStringSchema)),
});
export type SchematicStationIndexEntry = Schema.Schema.Type<
  typeof SchematicStationIndexEntrySchema
>;

/**
 * A station reference in an interpreted AgencyAlert. The schematic ID is
 * repository-owned identity; the name is presentation text retained for
 * mapless and feed-only references.
 */
export const AgencyStationReferenceSchema = Schema.Struct({
  stationId: Schema.optional(SchematicStationIdSchema),
  stationName: NonBlankStringSchema,
  /** The name is a feed stop ID that matched no station: identity, never display text. */
  unresolvedStopId: Schema.optional(Schema.Literal(true)),
});
export type AgencyStationReference = Schema.Schema.Type<typeof AgencyStationReferenceSchema>;

interface SchematicValidationShape {
  readonly viewBoxWidth: number;
  readonly viewBoxHeight: number;
  readonly lines: readonly { readonly id: string }[];
  readonly stations: readonly {
    readonly id: SchematicStationId;
    readonly name: string;
    readonly lines: readonly string[];
  }[];
  readonly badges?: readonly { readonly line: string }[];
  readonly viewport: SchematicViewportConfig;
  readonly sequences?: Readonly<Record<string, readonly string[]>>;
  readonly branchSequences?: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly cornerInsertions?: readonly {
    readonly lineId: string;
    readonly stationId: SchematicStationId;
  }[];
  readonly stationAliases?: Readonly<Record<string, SchematicStationId>>;
  readonly departureStopAliases?: Readonly<Record<string, SchematicStationId>>;
  readonly stationIndex?: readonly {
    readonly id: string;
    readonly schematicId?: SchematicStationId;
    readonly lines: readonly string[];
  }[];
}

function schematicAliasKey(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const schematicSemanticCheck = Schema.makeFilter<SchematicValidationShape>((schematic) => {
  const issues: Schema.FilterIssue[] = [];
  const lineIds = schematic.lines.map((line) => line.id);
  const stationIds = schematic.stations.map((station) => station.id);
  const declaredLineIds = new Set(lineIds);
  const declaredStationIds = new Set(stationIds);

  if (schematic.viewBoxWidth <= 0) {
    issues.push({ path: ["viewBoxWidth"], issue: "must be greater than zero" });
  }
  if (schematic.viewBoxHeight <= 0) {
    issues.push({ path: ["viewBoxHeight"], issue: "must be greater than zero" });
  }
  issues.push(...duplicateIssue(["lines"], lineIds));
  issues.push(...duplicateIssue(["stations"], stationIds));

  if (
    schematic.viewport.bounds.minX < 0 ||
    schematic.viewport.bounds.maxX > schematic.viewBoxWidth ||
    schematic.viewport.bounds.minY < 0 ||
    schematic.viewport.bounds.maxY > schematic.viewBoxHeight
  ) {
    issues.push({
      path: ["viewport", "bounds"],
      issue: "must be contained within the schematic viewBox",
    });
  }

  for (const station of schematic.stations) {
    for (const lineId of station.lines) {
      if (!declaredLineIds.has(lineId)) {
        issues.push({
          path: ["stations", station.name, "lines"],
          issue: `references undeclared line "${lineId}"`,
        });
      }
    }
  }

  for (const badge of schematic.badges ?? []) {
    if (!declaredLineIds.has(badge.line)) {
      issues.push({
        path: ["badges", badge.line],
        issue: `references undeclared line "${badge.line}"`,
      });
    }
  }

  const traversals = [
    ...Object.entries(schematic.sequences ?? {}),
    ...Object.entries(schematic.branchSequences ?? {}).flatMap(([lineId, branches]) =>
      branches.map((branch) => [lineId, branch] as const),
    ),
  ];
  for (const [lineId, sequence] of traversals) {
    if (!declaredLineIds.has(lineId)) {
      issues.push({
        path: ["sequences", lineId],
        issue: `references undeclared line "${lineId}"`,
      });
    }
    issues.push(...duplicateIssue(["sequences", lineId], sequence));
    for (const stationId of sequence) {
      if (!declaredStationIds.has(stationId)) {
        issues.push({
          path: ["sequences", lineId],
          issue: `references undeclared station "${stationId}"`,
        });
        continue;
      }
      const station = schematic.stations.find((candidate) => candidate.id === stationId);
      if (station && !station.lines.includes(lineId)) {
        issues.push({
          path: ["sequences", lineId],
          issue: `station "${stationId}" does not list line "${lineId}"`,
        });
      }
    }
  }

  for (const insertion of schematic.cornerInsertions ?? []) {
    if (!declaredLineIds.has(insertion.lineId)) {
      issues.push({
        path: ["cornerInsertions", insertion.lineId],
        issue: `references undeclared line "${insertion.lineId}"`,
      });
    }
    if (!declaredStationIds.has(insertion.stationId)) {
      issues.push({
        path: ["cornerInsertions", insertion.stationId],
        issue: `references undeclared station "${insertion.stationId}"`,
      });
      continue;
    }
    const station = schematic.stations.find((candidate) => candidate.id === insertion.stationId);
    if (station && !station.lines.includes(insertion.lineId)) {
      issues.push({
        path: ["cornerInsertions", insertion.stationId],
        issue: `station "${insertion.stationId}" does not list line "${insertion.lineId}"`,
      });
    }
  }

  const stationIndexIds = (schematic.stationIndex ?? []).map((station) => station.id);
  issues.push(...duplicateIssue(["stationIndex"], stationIndexIds));
  for (const station of schematic.stationIndex ?? []) {
    for (const lineId of station.lines) {
      if (!declaredLineIds.has(lineId)) {
        issues.push({
          path: ["stationIndex", station.id, "lines"],
          issue: `references undeclared line "${lineId}"`,
        });
      }
    }
    if (station.schematicId && !declaredStationIds.has(station.schematicId)) {
      issues.push({
        path: ["stationIndex", station.id, "schematicId"],
        issue: `references undeclared station "${station.schematicId}"`,
      });
    }
  }

  const aliases = schematic.stationAliases ?? {};
  // A renamed stop's alias holds its exact ID, and IDs can differ by punctuation alone.
  const aliasKeys = Object.keys(aliases)
    .filter((alias) => !alias.startsWith("stop:"))
    .map(schematicAliasKey);
  issues.push(...duplicateIssue(["stationAliases"], aliasKeys));
  for (const [alias, stationId] of Object.entries(aliases)) {
    if (!declaredStationIds.has(stationId)) {
      issues.push({
        path: ["stationAliases", alias],
        issue: `references undeclared station "${stationId}"`,
      });
    }
  }

  for (const [alias, stationId] of Object.entries(schematic.departureStopAliases ?? {})) {
    if (!/^(?:code|id):\S/.test(alias)) {
      issues.push({
        path: ["departureStopAliases", alias],
        issue: 'must be "code:<stop_code>" or "id:<stop_id>"',
      });
    }
    if (!declaredStationIds.has(stationId)) {
      issues.push({
        path: ["departureStopAliases", alias],
        issue: `references undeclared station "${stationId}"`,
      });
    }
  }

  const namesByKey = new Map<string, SchematicStationId[]>();
  for (const station of schematic.stations) {
    const key = schematicAliasKey(station.name);
    namesByKey.set(key, [...(namesByKey.get(key) ?? []), station.id]);
  }
  for (const [alias, stationId] of Object.entries(aliases)) {
    const matchingStationIds = namesByKey.get(schematicAliasKey(alias)) ?? [];
    if (matchingStationIds.length > 1) {
      issues.push({
        path: ["stationAliases", alias],
        issue: `is ambiguous across stations ${matchingStationIds.join(", ")}`,
      });
    }
    if (matchingStationIds.length === 1 && matchingStationIds[0] !== stationId) {
      issues.push({
        path: ["stationAliases", alias],
        issue: `conflicts with canonical station "${matchingStationIds[0]}"`,
      });
    }
  }

  return issues;
});

/**
 * A complete drawable agency schematic. Everything the
 * renderer needs (geometry, framing, labels, badges) travels here so
 * no component hardcodes one agency's network.
 */
export const SchematicSchema = Schema.Struct({
  viewBoxWidth: PositiveFiniteNumberSchema,
  viewBoxHeight: PositiveFiniteNumberSchema,
  lines: Schema.Array(SchematicLineSchema),
  stations: Schema.Array(SchematicStationSchema),
  badges: Schema.optional(Schema.Array(SchematicBadgeSchema)),
  viewport: SchematicViewportConfigSchema,
  geoProjection: SchematicGeoProjectionSchema,
  /** Ordered schematic station ids per line id, the topology's traversal order. */
  sequences: Schema.optional(Schema.Record(Schema.String, Schema.Array(SchematicStationIdSchema))),
  branchSequences: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Array(Schema.Array(SchematicStationIdSchema).check(Schema.isMinLength(2))),
    ),
  ),
  /** Provider-owned normalized aliases for feed station names used during seed normalization. */
  stationAliases: Schema.optional(Schema.Record(NonBlankStringSchema, SchematicStationIdSchema)),
  /**
   * Feed stops (`code:<stop_code>` or `id:<stop_id>`) whose departures a station's card
   * also lists, without making them platforms of that station for alerts.
   */
  departureStopAliases: Schema.optional(
    Schema.Record(NonBlankStringSchema, SchematicStationIdSchema),
  ),
  cornerInsertions: Schema.optional(Schema.Array(SchematicCornerInsertionSchema)),
  stationIndex: Schema.optional(Schema.Array(SchematicStationIndexEntrySchema)),
}).check(schematicSemanticCheck);
export type Schematic = Schema.Schema.Type<typeof SchematicSchema>;

/** Normalized realtime arrival produced by Core's feed adapters. */
export const GenericArrivalPredictionSchema = Schema.Struct({
  isTerminalCall: Schema.optional(Schema.Boolean),
  isLastListedCall: Schema.optional(Schema.Literal(true)),
  tripId: NonBlankStringSchema,
  staticTripId: Schema.optional(Schema.NullOr(NonBlankStringSchema)),
  routeId: NonBlankStringSchema,
  directionId: FiniteNumberSchema,
  vehicleId: Schema.optional(NonBlankStringSchema),
  stopSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  statedZeroSequence: Schema.optional(Schema.Boolean),
  stopId: Schema.optional(NonBlankStringSchema),
  predictedTime: NonNegativeFiniteNumberSchema,
  delaySeconds: FiniteNumberSchema,
  scheduleRelationship: Schema.Union([
    Schema.Literal("SCHEDULED"),
    Schema.Literal("ADDED"),
    Schema.Literal("SKIPPED"),
    Schema.Literal("NO_DATA"),
  ]),
  isRealtime: Schema.Boolean,
  isTimetabled: Schema.optional(Schema.Boolean),
  isDelayed: Schema.optional(Schema.Boolean),
  /**
   * Destination display from the stop update (`stop_headsign`): the terminal
   * the trip is travelling to. Absent when the feed omits it. Optional and
   * additive so feeds without headsigns validate exactly as before.
   */
  headsign: Schema.optional(NonBlankStringSchema),
  /**
   * True when the feed published no direction and the adapter inferred
   * `directionId` from other evidence rather than reading it from the
   * operator. Optional and additive; absent means a real direction id.
   */
  directionInferred: Schema.optional(Schema.Boolean),
  directionAuthoritative: Schema.optional(Schema.Boolean),
  freshness: Schema.optional(
    Schema.Union([Schema.Literal("live"), Schema.Literal("recent"), Schema.Literal("stale")]),
  ),
  rawEntityId: Schema.optional(NonBlankStringSchema),
});
export type GenericArrivalPrediction = Schema.Schema.Type<typeof GenericArrivalPredictionSchema>;

export const GenericTripUpdateSchema = Schema.Struct({
  tripId: NonBlankStringSchema,
  routeId: NonBlankStringSchema,
  directionId: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  vehicleId: Schema.optional(NonBlankStringSchema),
  stopUpdates: Schema.Array(
    Schema.Struct({
      stopSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      stopId: Schema.optional(NonBlankStringSchema),
      predictedTime: Schema.optional(NonNegativeFiniteNumberSchema),
      delaySeconds: Schema.optional(FiniteNumberSchema),
      relationship: Schema.optional(
        Schema.Union([
          Schema.Literal("SCHEDULED"),
          Schema.Literal("ADDED"),
          Schema.Literal("SKIPPED"),
          Schema.Literal("NO_DATA"),
        ]),
      ),
    }),
  ),
});
export type GenericTripUpdate = Schema.Schema.Type<typeof GenericTripUpdateSchema>;

export const GenericVehiclePositionSchema = Schema.Struct({
  vehicleId: NonBlankStringSchema,
  tripId: Schema.optional(NonBlankStringSchema),
  // Empty for a vehicle with no route, which must still reach the map.
  routeId: Schema.String,
  directionId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  latitude: LatitudeSchema,
  longitude: LongitudeSchema,
  bearing: Schema.optional(
    FiniteNumberSchema.check(Schema.isBetween({ minimum: 0, maximum: 360 })),
  ),
  speed: Schema.optional(NonNegativeFiniteNumberSchema),
  currentStopSequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  stopId: Schema.optional(NonBlankStringSchema),
  currentStatus: Schema.optional(
    Schema.Union([
      Schema.Literal("INCOMING_AT"),
      Schema.Literal("STOPPED_AT"),
      Schema.Literal("IN_TRANSIT_TO"),
    ]),
  ),
  occupancyStatus: Schema.optional(
    Schema.Union([
      Schema.Literal("EMPTY"),
      Schema.Literal("MANY_SEATS_AVAILABLE"),
      Schema.Literal("FEW_SEATS_AVAILABLE"),
      Schema.Literal("STANDING_ROOM_ONLY"),
      Schema.Literal("CRUSHED_STANDING_ROOM_ONLY"),
      Schema.Literal("FULL"),
      Schema.Literal("NOT_ACCEPTING_PASSENGERS"),
    ]),
  ),
  timestamp: NonNegativeFiniteNumberSchema,
  freshness: Schema.optional(
    Schema.Union([Schema.Literal("live"), Schema.Literal("recent"), Schema.Literal("stale")]),
  ),
});
export type GenericVehiclePosition = Schema.Schema.Type<typeof GenericVehiclePositionSchema>;

export const EquipmentOutageSchema = Schema.Struct({
  id: NonBlankStringSchema,
  type: Schema.Union([
    Schema.Literal("elevator"),
    Schema.Literal("escalator"),
    Schema.Literal("other"),
  ]),
  equipment: NonBlankStringSchema,
  location: Schema.String,
  rawText: NonBlankStringSchema,
});
export type EquipmentOutage = Schema.Schema.Type<typeof EquipmentOutageSchema>;

export const GenericAlertTargetSchema = Schema.Struct({
  /** Published stop code, distinct from a canonical platform ID. */
  stopCode: Schema.optional(NonBlankStringSchema),
  directionText: Schema.optional(NonBlankStringSchema),
  directionId: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  routeId: Schema.optional(NonBlankStringSchema),
  stopId: Schema.optional(NonBlankStringSchema),
  /** The stop ID slot holds an authored stop label, which is safe to display. */
  publishedStopLabel: Schema.optional(Schema.Literal(true)),
  /** The route came from the selector's trip, so it never narrows a station to that route. */
  routeFromTrip: Schema.optional(Schema.Literal(true)),
}).check(
  Schema.makeFilter((target) =>
    target.routeId !== undefined || target.stopId !== undefined
      ? undefined
      : { path: [], issue: "must declare routeId or stopId" },
  ),
);
export type GenericAlertTarget = Schema.Schema.Type<typeof GenericAlertTargetSchema>;

export const GenericAlertTranslationEvidenceSchema = Schema.Struct({
  field: Schema.Union([Schema.Literal("title"), Schema.Literal("description")]),
  text: NonBlankStringSchema,
  language: Schema.optional(Schema.String),
});
export type GenericAlertTranslationEvidence = Schema.Schema.Type<
  typeof GenericAlertTranslationEvidenceSchema
>;

export const AlertPeriodSchema = Schema.Struct({
  /** Missing start means the period has no lower bound. */
  startsAt: Schema.optional(NonNegativeFiniteNumberSchema),
  /** Missing end means the period has no upper bound. */
  endsAt: Schema.optional(NonNegativeFiniteNumberSchema),
}).check(
  Schema.makeFilter((period) =>
    period.startsAt === undefined || period.endsAt === undefined || period.endsAt > period.startsAt
      ? undefined
      : {
          path: ["endsAt"],
          issue: "must be greater than startsAt for a non-empty half-open period",
        },
  ),
);
export type AlertPeriodValue = Schema.Schema.Type<typeof AlertPeriodSchema>;

export const GenericAlertSchema = Schema.Struct({
  id: NonBlankStringSchema,
  /** Rated as published: listed platforms don't make it a partial-platform impact. */
  statedImpact: Schema.optional(Schema.Literal(true)),
  /** Optional canonical source identity shared by explicitly grouped language variants. */
  incidentIdentity: Schema.optional(
    Schema.Struct({
      namespace: NonBlankStringSchema,
      value: NonBlankStringSchema,
    }),
  ),
  title: NonBlankStringSchema,
  description: Schema.optional(NonBlankStringSchema),
  /** What the rider is shown, when the title and description hold another language to be read. */
  riderWording: Schema.optional(
    Schema.Struct({
      title: NonBlankStringSchema,
      description: Schema.optional(NonBlankStringSchema),
    }),
  ),
  /** The operator's Spanish, from a source that repeats a notice in it; shown but never read. */
  spanishCopy: Schema.optional(
    Schema.Struct({
      title: NonBlankStringSchema,
      description: Schema.optional(NonBlankStringSchema),
    }),
  ),
  startsAt: NonNegativeFiniteNumberSchema,
  endsAt: Schema.optional(NonNegativeFiniteNumberSchema),
  /** Exact non-contiguous windows for alerts that recur across separate periods. */
  activePeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  /** GTFS-RT windows when affected service is disrupted, separate from communication time. */
  impactPeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  routeIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** Preserves the route/stop relationship from GTFS informed_entity. */
  targets: Schema.optional(Schema.Array(GenericAlertTargetSchema)),
  /** Trips named by GTFS informed_entity.trip, which scope the alert to those trips. */
  tripIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** True when every informed_entity selector is trip-level, so the alert reaches those trips only. */
  tripScoped: Schema.optional(Schema.Literal(true)),
  /** Set when some named trip has no known route, so the routes listed may not be all. */
  unresolvedTrips: Schema.optional(Schema.Literal(true)),
  /** True when a selector naming no route, trip or stop sits beside a trip: the whole agency. */
  agencyWide: Schema.optional(Schema.Literal(true)),
  /** True for a published stop restriction, even without a stop identity; false forbids stop scope. */
  stopScoped: Schema.optional(Schema.Boolean),
  lineId: Schema.optional(NonBlankStringSchema),
  fromStationId: Schema.optional(NonBlankStringSchema),
  toStationId: Schema.optional(NonBlankStringSchema),
  affectedStations: Schema.optional(Schema.Array(NonBlankStringSchema)),
  equipmentOutages: Schema.optional(Schema.Array(EquipmentOutageSchema)),
  category: Schema.optional(NonBlankStringSchema),
  /** Format-adapter fields retained for declarative source rules. */
  sourceFields: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, FiniteNumberSchema, Schema.Boolean])),
  ),
  /** Unselected source translations retained only while classifying evidence. */
  sourceTranslations: Schema.optional(Schema.Array(GenericAlertTranslationEvidenceSchema)),
  /** GTFS-RT Alert.effect, retained as a protocol value for Core interpretation. */
  effect: Schema.optional(Schema.Union([NonBlankStringSchema, FiniteNumberSchema])),
  /** Further effect names to rate the alert under; they can only worsen its rating. */
  raisingEffects: Schema.optional(Schema.Array(NonBlankStringSchema)),
  cause: Schema.optional(Schema.Union([NonBlankStringSchema, FiniteNumberSchema])),
  updatedAt: NonNegativeFiniteNumberSchema,
  /** Set while every copy comes from a source declaring partial coverage; Core owns it. */
  partialSourceOnly: Schema.optional(Schema.Literal(true)),
  /** The publisher runs only `routeIds`, so wording never adds a route; Core owns it. */
  routesFixed: Schema.optional(Schema.Literal(true)),
  /** Its start is when it was posted, though it equals the last change; Core owns it. */
  startStated: Schema.optional(Schema.Literal(true)),
  /** IDs of the notices merged into this one, which are therefore still published; Core owns it. */
  mergedAlertIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** Published IDs of the per-stop copies this notice's own stable ID stands for; Core owns it. */
  copyIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** Its publisher repeats it per route with no title of its own; Core owns it. */
  repeatsPerRoute: Schema.optional(Schema.Literal(true)),
}).check(
  Schema.makeFilter((alert) =>
    alert.endsAt === undefined || alert.endsAt >= alert.startsAt
      ? undefined
      : { path: ["endsAt"], issue: "must be greater than or equal to startsAt" },
  ),
);
export type GenericAlert = Schema.Schema.Type<typeof GenericAlertSchema>;

// Protocol-level, agency-agnostic decoded feed.
export const GenericDecodedFeedSchema = Schema.Struct({
  header: Schema.Struct({
    version: NonBlankStringSchema,
    timestamp: NonNegativeFiniteNumberSchema,
  }),
  tripUpdates: Schema.Array(GenericArrivalPredictionSchema),
  vehiclePositions: Schema.Array(GenericVehiclePositionSchema),
  alerts: Schema.Array(GenericAlertSchema),
  /**
   * Set when a source was read incompletely — a paginated crawl lost a page — so
   * the alerts below are everything that survived, not everything published.
   * Carried on the feed rather than raised as a failure, because what was read
   * still shows and pushes; `fetchAgencyAlerts` reads it stale with no
   * all-clear, so a half-read board never presents itself as complete.
   */
  partial: Schema.optional(Schema.Boolean),
  /**
   * The source gave no current answer: a failed page, an old board or a relayed
   * last good copy. Such a read is never merely partial.
   */
  stale: Schema.optional(Schema.Boolean),
  /** Nothing here loaded: every page is its last good read. */
  keptOnly: Schema.optional(Schema.Boolean),
  /** A board that is never empty read empty and was not otherwise partial or stale. Set per response. */
  emptyOnly: Schema.optional(Schema.Boolean),
  /**
   * A shared-feed trip-only selector was dropped because the trip lookup failed,
   * so it may have been this agency's. Kept on the feed so 304 revalidation
   * stays stale until a read decodes with a working lookup.
   */
  sourceScopeIncomplete: Schema.optional(Schema.Boolean),
  /**
   * Count of malformed protobuf entities the decoder skipped, or nonzero when an
   * advisory page held content that could not be read whole. Absent when none.
   * The rest is still usable, but an alert read with any of these is partial.
   */
  droppedEntities: Schema.optional(NonNegativeFiniteNumberSchema),
  /** The feed held as many items as it can, so a live notice may have fallen off it. */
  atCapacity: Schema.optional(Schema.Boolean),
});
export type GenericDecodedFeed = Schema.Schema.Type<typeof GenericDecodedFeedSchema>;

// ---------------------------------------------------------------------------
// Alert-centric snapshot contract. Core interprets decoded
// feeds into these shapes; surfaces read line attribution from affectedLineIds.
// ---------------------------------------------------------------------------

export const AlertLifecycleSchema = Schema.Union([
  Schema.Literal("upcoming"),
  Schema.Literal("active"),
  Schema.Literal("expired"),
]);
export type AlertLifecycle = Schema.Schema.Type<typeof AlertLifecycleSchema>;

export const FreshnessStateSchema = Schema.Union([
  Schema.Literal("live"),
  Schema.Literal("recent"),
  Schema.Literal("stale"),
  Schema.Literal("unavailable"),
]);
export type FreshnessState = Schema.Schema.Type<typeof FreshnessStateSchema>;

export const AgencyAlertTargetSchema = Schema.Struct({
  directionText: Schema.optional(NonBlankStringSchema),
  directionId: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  routeId: Schema.optional(NonBlankStringSchema),
  station: Schema.optional(AgencyStationReferenceSchema),
  routeFromTrip: Schema.optional(Schema.Literal(true)),
}).check(
  Schema.makeFilter((target) =>
    target.routeId !== undefined || target.station !== undefined
      ? undefined
      : { path: [], issue: "must declare routeId or station" },
  ),
);
export type AgencyAlertTarget = Schema.Schema.Type<typeof AgencyAlertTargetSchema>;

/** Station scope read beyond the combined targets; no routes means all of the station. */
export const CopyStationScopesSchema = Schema.Array(
  Schema.Struct({
    station: AgencyStationReferenceSchema,
    routeIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    /** Read from an equipment title, so its station pushes only while its card reads No Service. */
    equipmentTitle: Schema.optional(Schema.Literal(true)),
    /** Inside a segment the notice states by its ends, so pushes read it as named. */
    span: Schema.optional(Schema.Literal(true)),
  }),
);

const AgencyAlertFieldsSchema = Schema.Struct({
  id: NonBlankStringSchema,
  /** Set on a declared standing reminder, which is not evidence of a current disruption. */
  standing: Schema.optional(Schema.Literal(true)),
  /** Optional canonical source identity shared by explicitly grouped language variants. */
  incidentIdentity: Schema.optional(
    Schema.Struct({
      namespace: NonBlankStringSchema,
      value: NonBlankStringSchema,
    }),
  ),
  kind: AlertKindSchema,
  severity: SeveritySchema,
  lifecycle: AlertLifecycleSchema,
  affectedLineIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  affectedRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  targets: Schema.optional(Schema.Array(AgencyAlertTargetSchema)),
  /** The snapshot wire carries this beside the alerts, never inside one. */
  copyStationScopes: Schema.optional(CopyStationScopesSchema),
  /** Routes the notice reaches whole although stops bound it; wired like copy scopes. */
  wholeRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** Set when one closed or moved stop is all it states, so its routes still run; wired likewise. */
  onlyClosesStop: Schema.optional(Schema.Literal(true)),
  affectedStations: Schema.optional(Schema.Array(AgencyStationReferenceSchema)),
  fromStation: Schema.optional(AgencyStationReferenceSchema),
  toStation: Schema.optional(AgencyStationReferenceSchema),
  scope: AlertScopeSchema,
  serviceChange: Schema.optional(AlertServiceChangeSchema),
  /**
   * Set when only a `raisesOnly` rule rates this severe: the severity the other rules
   * read. Only push delivery uses it.
   */
  raisedFrom: Schema.optional(SeveritySchema),
  equipmentOutages: Schema.optional(Schema.Array(EquipmentOutageSchema)),
  title: NonBlankStringSchema,
  description: Schema.optional(NonBlankStringSchema),
  startsAt: NonNegativeFiniteNumberSchema,
  endsAt: Schema.optional(NonNegativeFiniteNumberSchema),
  activePeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  impactPeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  updatedAt: NonNegativeFiniteNumberSchema,
  /** Every copy comes from a partial-coverage source, so a partial read only displays it. */
  partialSourceOnly: Schema.optional(Schema.Literal(true)),
  /** The publisher runs only the listed routes, so a number in the text names no other. */
  routesFixed: Schema.optional(Schema.Literal(true)),
  /** Source IDs merged into this alert; surfaces drop them. */
  mergedAlertIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  /** A trips-only alert with a trip on no known route; the snapshot wire drops it. */
  unresolvedTrips: Schema.optional(Schema.Literal(true)),
  /** Some lines it says lose service match none the agency has; the snapshot wire drops it. */
  hasUnknownLines: Schema.optional(Schema.Literal(true)),
});

/** AgencyAlert is a closed contract: removed station fields must fail, not strip. */
export function closedAlertSchema(serverFields: Schema.Struct.Fields = {}) {
  const fields = Schema.Struct({ ...AgencyAlertFieldsSchema.fields, ...serverFields }).check(
    Schema.makeFilter((alert) => {
      const { startsAt, endsAt } = alert as { readonly startsAt: number; readonly endsAt?: number };
      return endsAt === undefined || endsAt >= startsAt
        ? undefined
        : { path: ["endsAt"], issue: "must be greater than or equal to startsAt" };
    }),
  );
  const knownKeys = new Set([
    ...Object.keys(AgencyAlertFieldsSchema.fields),
    ...Object.keys(serverFields),
  ]);
  const strict = Schema.StructWithRest(fields, [
    Schema.Record(Schema.String, Schema.Unknown),
  ]).check(
    Schema.makeFilter((alert) => {
      const unexpectedKeys = Object.keys(alert).filter((key) => !knownKeys.has(key));
      return unexpectedKeys.length === 0
        ? undefined
        : unexpectedKeys.map((key) => ({ path: [key], issue: "unexpected AgencyAlert field" }));
    }),
  );
  // StructWithRest lets the closed-contract check observe excess input keys;
  // valid output has no excess keys, so expose the field schema's exact type.
  return strict as unknown as typeof AgencyAlertFieldsSchema;
}

export const AgencyAlertSchema = closedAlertSchema();

/** What a merged copy that is severe on its own says it reaches. */
export type SevereAlertCopy = Pick<
  Schema.Schema.Type<typeof AgencyAlertSchema>,
  | "kind"
  | "scope"
  | "title"
  | "description"
  | "affectedLineIds"
  | "affectedRouteIds"
  | "targets"
  | "affectedStations"
  | "fromStation"
  | "toStation"
  | "copyStationScopes"
  | "wholeRouteIds"
  | "unresolvedTrips"
  | "hasUnknownLines"
  | "raisedFrom"
> & { readonly leavesRoutesRunning?: true };
export type AgencyAlert = Schema.Schema.Type<typeof AgencyAlertSchema> & {
  /** Current severe copies as each reads alone, which hold all-clears; surfaces drop them. */
  readonly severeCopies?: readonly SevereAlertCopy[];
  /** Published IDs of the per-stop copies this alert's own stable ID stands for; surfaces drop them. */
  readonly copyIds?: readonly string[];
  /** Set when it stops whole modes, so it reaches routes the map folds into a listed line; surfaces drop it. */
  readonly wholeModes?: true;
  /** Set when it only closes stops, so it never holds an all-clear for riders elsewhere; surfaces drop it. */
  readonly leavesRoutesRunning?: true;
  /** The last day its notice covers, when it says that day has no service; surfaces drop it. */
  readonly closedDay?: string;
  /**
   * Set when its notice has a Spanish copy: the wording an English rider sees, which every
   * language's copy is known and matched by; surfaces drop it.
   */
  readonly sharedText?: { readonly title: string; readonly description?: string };
  /**
   * Set when its notice is translated without a Spanish copy: what it says to riders of its
   * other languages, so a push sent in one is known in the next; surfaces drop it.
   */
  readonly otherWordings?: readonly { readonly title: string; readonly description?: string }[];
};

/**
 * The alert-centric snapshot a provider ports to Core: point-in-time
 * service state as data. Line-level status is never stored here; the map,
 * station cards and notifications read alert attribution directly.
 */
export function snapshotSchema(alert: typeof AgencyAlertSchema) {
  return Schema.Struct({
    agencyId: NonBlankStringSchema,
    /** Epoch milliseconds reported by the upstream feed header. It never sets freshness. */
    sourceUpdatedAt: Schema.optional(NonNegativeFiniteNumberSchema),
    generatedAt: NonNegativeFiniteNumberSchema,
    freshness: FreshnessStateSchema,
    /**
     * Set on a stale snapshot whose sources all answered but cover only part of the
     * agency. Its alerts are current, but a missing one proves nothing.
     */
    partialRead: Schema.optional(Schema.Boolean),
    /**
     * Set on a partial read whose only gap is a source declaring partial coverage,
     * so a long absence may retire a delivery.
     */
    partialCoverage: Schema.optional(Schema.Boolean),
    /**
     * Set on a stale snapshot with an empty board from a source that declares empty
     * as stale: on a partial read when an `emptyIsStale` feed is empty beside a source
     * that can push, otherwise only when nothing else is wrong or published. Nothing
     * recovers or retires on that board's silence, and a returning notice is new.
     */
    emptyBoard: Schema.optional(Schema.Boolean),
    /** Set when no source loaded, so only pages kept from an earlier read answered. */
    keptOnly: Schema.optional(Schema.Boolean),
    alerts: Schema.Array(alert),
    /** Wire form of each alert's copy scopes, in a key that older pages ignore. */
    copyStationScopes: Schema.optional(
      Schema.Array(
        Schema.Struct({ alertId: NonBlankStringSchema, scopes: CopyStationScopesSchema }),
      ),
    ),
    /** Wire form of each alert's whole routes, in a key that older pages ignore. */
    wholeRouteIds: Schema.optional(
      Schema.Array(
        Schema.Struct({
          alertId: NonBlankStringSchema,
          routeIds: Schema.Array(NonBlankStringSchema),
        }),
      ),
    ),
    /** Wire form of the alerts that only close a stop, in a key that older pages ignore. */
    stopClosureAlertIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
  }).check(
    Schema.makeFilter((snapshot) =>
      duplicateIssue(
        ["alerts"],
        snapshot.alerts.map((alert) => alert.id),
      ),
    ),
  );
}

export const AgencySnapshotSchema = snapshotSchema(AgencyAlertSchema);
export type AgencySnapshot = Omit<Schema.Schema.Type<typeof AgencySnapshotSchema>, "alerts"> & {
  readonly alerts: readonly AgencyAlert[];
};

// D1 core seams, re-exported for agency authors (Q2/Q17).
export type {
  TopologySource,
  StaticSnapshot,
  RouteTopology,
  StopTopology,
  TopologyError,
} from "~/domain/surface/topologySource";
export type {
  RealtimeSource,
  RealtimeSnapshot,
  RealtimeError,
} from "~/domain/surface/realtimeSource";
export type {
  StationsSource,
  StationsError,
  NearbyStationsQuery,
  SavedStationsQuery,
} from "~/domain/surface/stationsSource";
export type { DecodedFeed, DecodeError } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

export interface TopologySourceContext {
  readonly d1: unknown;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}

export interface RealtimeSourceContext {
  readonly getNetworkStopIds?: import("~/domain/surface/boarding").NetworkStopLookup;
  readonly getTripsByBlockStart?: import("~/domain/surface/boarding").BlockTripLookup;
  readonly getBlockRuns?: import("~/domain/surface/boarding").BlockRunLookup;
  readonly getScheduledStopTimes?: import("~/domain/surface/scheduledStopTimes").ScheduledStopLookup;
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly getTripTerminals?: TripTerminalLookup;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}

/**
 * Station feed transport and the static trip-terminal lookup are injected
 * independently so station and nearby boards share the same boarding facts.
 */
export interface StationsSourceContext {
  readonly sharedStationReads?: import("~/domain/surface/sharedStationReads").SharedStationReads;
  readonly getNetworkStopIds?: import("~/domain/surface/boarding").NetworkStopLookup;
  readonly getStopNames?: import("~/domain/surface/boarding").StopNameLookup;
  readonly getRouteNames?: import("~/domain/surface/boarding").RouteNameLookup;
  readonly getTripsByBlockStart?: import("~/domain/surface/boarding").BlockTripLookup;
  readonly getBlockRuns?: import("~/domain/surface/boarding").BlockRunLookup;
  readonly getScheduledStopTimes?: import("~/domain/surface/scheduledStopTimes").ScheduledStopLookup;
  /** Whether the stored timetable is over, so a board its live source leaves empty is unknown. */
  readonly timetableHasEnded?: () => boolean;
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly getTripTerminals?: TripTerminalLookup;
  readonly getRouteTerminals?: import("~/domain/surface/boarding").RouteTerminalLookup;
  readonly getDirectionsForTrips?: TripDirectionLookup;
  readonly warmTripFacts?: import("~/domain/surface/boarding").TripFactsWarmer;
  readonly locale?: UiLocale;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}

export interface ProviderRuntimeContext {
  /** Resolves a trip an alert names to its route, when the deployment has seeded trips. */
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly getRouteNames?: import("~/domain/surface/boarding").RouteNameLookup;
  readonly identityGeneration?: string;
  readonly alertConditionalCache?: Cache;
  /** Shares per-host alert request slots with other agencies polled in the same cycle. */
  readonly alertHostLimiter?: HostConcurrencyLimiter;
  readonly requestCache?: RequestScopedEffectCache;
  readonly alertSourceTypes?: readonly AlertSource["type"][];
  readonly keepFailedAlertPages?: boolean;
  readonly sharedStationReads?: import("~/domain/surface/sharedStationReads").SharedStationReads;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly locale?: UiLocale;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
}

export interface AgencyProvider {
  readonly manifest: AgencyManifest;
  readonly staticTopology: StaticTopologySource;
  readonly realtime?: {
    readonly feeds: readonly RealtimeFeedConfig[];
  };
  /** Reads `realtime.feeds` that a plain GET can't, such as sockets. Undefined = a GET will do. */
  readonly feedFetch?: (
    fetch: typeof globalThis.fetch,
    ctx: { readonly now?: () => number; readonly devProxyOrigin?: string },
  ) => typeof globalThis.fetch;
  readonly alerts?: readonly AlertSource[];
  /**
   * Alert-centric snapshot port: Core fetches and interprets
   * the provider's declared alert sources into authoritative AgencySnapshot
   * data.
   */
  readonly snapshot?: {
    readonly get: (ctx: ProviderRuntimeContext) => Promise<AgencySnapshot>;
  };
  /**
   * Optional network map: mapless agencies can omit the schematic and the
   * shell renders their status panels without a map.
   */
  readonly schematic?: Schematic;
  // D1 surface seams. Registry stays env-free; composition root
  // calls these factories with the agency's D1 + fetch when it needs a
  // TopologySource/RealtimeSource. Undefined = agency has no surface layer.
  readonly createTopologySource?: (
    ctx: TopologySourceContext,
  ) => import("~/domain/surface/topologySource").TopologySource;
  readonly createRealtimeSource?: (
    ctx: RealtimeSourceContext,
  ) => import("~/domain/surface/realtimeSource").RealtimeSource;
  /**
   * Subway stations panel port: Core owns the nearby/saved stations
   * panel; each subway-mode agency supplies the one adapter (conformance
   * flags subway-mode providers without one). Undefined = agency has no
   * station-proximity answers.
   */
  readonly createStationsSource?: (
    ctx: StationsSourceContext,
  ) => import("~/domain/surface/stationsSource").StationsSource;
}

/**
 * Browser-safe projection of an agency catalog entry. This is intentionally
 * not an AgencyProvider: the browser has no server runtime ports to call.
 */
export interface BrowserAgency {
  readonly manifest: AgencyManifest;
  /**
   * Light schematic facts readable for any agency without loading geometry.
   * Absent for mapless agencies; the full `Schematic` loads via `loadSchematic`.
   */
  readonly light?: import("./lightIndex").AgencyLightIndex;
  /** Browser-safe display branding projected from the catalog entry. */
  readonly brandColor?: string;
  readonly brandTextColor?: string;
  /** Display capability only; feed declarations remain server-side. */
  readonly hasLiveAlerts?: boolean;
}
