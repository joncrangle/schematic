/**
 * The snapshot contract between Core's feed reads and its push evaluator. Kept apart
 * from `types.ts` so fields no client may receive stay out of client bundles.
 */
import * as Schema from "effect/Schema";
import { SeveritySchema } from "~/domain/severitySchema";
import {
  AgencyAlertTargetSchema,
  AgencyStationReferenceSchema,
  AlertKindSchema,
  AlertScopeSchema,
  CopyStationScopesSchema,
  NonBlankStringSchema,
  closedAlertSchema,
  snapshotSchema,
} from "~/agencies/types";

const SevereCopiesSchema = Schema.Array(
  Schema.Struct({
    kind: AlertKindSchema,
    scope: AlertScopeSchema,
    title: NonBlankStringSchema,
    description: Schema.optional(NonBlankStringSchema),
    affectedLineIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    affectedRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    targets: Schema.optional(Schema.Array(AgencyAlertTargetSchema)),
    affectedStations: Schema.optional(Schema.Array(AgencyStationReferenceSchema)),
    fromStation: Schema.optional(AgencyStationReferenceSchema),
    toStation: Schema.optional(AgencyStationReferenceSchema),
    copyStationScopes: Schema.optional(CopyStationScopesSchema),
    wholeRouteIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    /** A trip-only copy with a trip on no known route: it holds every all-clear. */
    unresolvedTrips: Schema.optional(Schema.Literal(true)),
    /** A copy about a line the agency doesn't list: it holds every all-clear too. */
    hasUnknownLines: Schema.optional(Schema.Literal(true)),
    raisedFrom: Schema.optional(SeveritySchema),
    leavesRoutesRunning: Schema.optional(Schema.Literal(true)),
  }),
);

const WordingSchema = Schema.Struct({
  title: NonBlankStringSchema,
  description: Schema.optional(NonBlankStringSchema),
});

export const ServerAgencySnapshotSchema = snapshotSchema(
  closedAlertSchema({
    severeCopies: Schema.optional(SevereCopiesSchema),
    copyIds: Schema.optional(Schema.Array(NonBlankStringSchema)),
    wholeModes: Schema.optional(Schema.Literal(true)),
    leavesRoutesRunning: Schema.optional(Schema.Literal(true)),
    closedDay: Schema.optional(NonBlankStringSchema),
    sharedText: Schema.optional(WordingSchema),
    otherWordings: Schema.optional(Schema.Array(WordingSchema)),
  }),
);
