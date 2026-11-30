import * as Schema from "effect/Schema";
import {
  AgencyAlertTargetSchema,
  AgencyStationReferenceSchema,
  AlertKindSchema,
  AlertLifecycleSchema,
  AlertPeriodSchema,
  AlertScopeSchema,
  AlertServiceChangeSchema,
  EquipmentOutageSchema,
  FreshnessStateSchema,
} from "~/agencies/types";
import { SeveritySchema } from "~/domain/severitySchema";

/**
 * The closed snapshot contract that already-open pages decode with. It is frozen
 * on purpose: a new alert key must reach them by another route, not be added here.
 */
const alertFields = Schema.Struct({
  id: Schema.String,
  incidentIdentity: Schema.optional(
    Schema.Struct({ namespace: Schema.String, value: Schema.String }),
  ),
  kind: AlertKindSchema,
  severity: SeveritySchema,
  lifecycle: AlertLifecycleSchema,
  affectedLineIds: Schema.optional(Schema.Array(Schema.String)),
  affectedRouteIds: Schema.optional(Schema.Array(Schema.String)),
  targets: Schema.optional(Schema.Array(AgencyAlertTargetSchema)),
  affectedStations: Schema.optional(Schema.Array(AgencyStationReferenceSchema)),
  fromStation: Schema.optional(AgencyStationReferenceSchema),
  toStation: Schema.optional(AgencyStationReferenceSchema),
  scope: AlertScopeSchema,
  serviceChange: Schema.optional(AlertServiceChangeSchema),
  equipmentOutages: Schema.optional(Schema.Array(EquipmentOutageSchema)),
  title: Schema.String,
  description: Schema.optional(Schema.String),
  startsAt: Schema.Number,
  endsAt: Schema.optional(Schema.Number),
  activePeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  impactPeriods: Schema.optional(Schema.Array(AlertPeriodSchema)),
  updatedAt: Schema.Number,
  partialSourceOnly: Schema.optional(Schema.Literal(true)),
});

const knownAlertKeys = new Set(Object.keys(alertFields.fields));

const closedAlert = Schema.StructWithRest(alertFields, [
  Schema.Record(Schema.String, Schema.Unknown),
]).check(
  Schema.makeFilter((alert: Readonly<Record<string, unknown>>) =>
    Object.keys(alert).every((key) => knownAlertKeys.has(key))
      ? undefined
      : "unexpected AgencyAlert field",
  ),
);

export const PreviousSnapshotSchema = Schema.Struct({
  agencyId: Schema.String,
  sourceUpdatedAt: Schema.optional(Schema.Number),
  generatedAt: Schema.Number,
  freshness: FreshnessStateSchema,
  partialRead: Schema.optional(Schema.Boolean),
  partialCoverage: Schema.optional(Schema.Boolean),
  alerts: Schema.Array(closedAlert),
});
