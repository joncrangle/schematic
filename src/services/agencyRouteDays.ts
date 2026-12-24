import "server-only";
import * as Effect from "effect/Effect";
import type { AgencyManifest } from "~/agencies/types";
import { canonicalAlertRouteId } from "~/domain/riderNames";
import type { RouteRunsOn, ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { readServiceDays } from "~/infrastructure/gtfs/serviceDays";
import type { InvocationBudget } from "~/infrastructure/http/InvocationIo";
import {
  resolveRuntimeBinding,
  StorageBindingRefusedError,
  TRANSIT_BINDING_NAME,
  type D1DatabaseBinding,
} from "~/infrastructure/storage/RuntimeBindings";
import { getScheduledStopTimes } from "./ScheduleServer";

type RouteDays = NonNullable<ScheduledStopLookup["routeDays"]>;

/** The seeded days. None are known without the database, its table or the agency's row. */
const storedRouteDays =
  (
    agencyId: string,
    budget: InvocationBudget | undefined,
    openDatabase: () => Promise<D1DatabaseBinding>,
  ): RouteDays =>
  () =>
    Effect.tryPromise({
      try: async () => {
        const db = await openDatabase().catch((error: unknown) => {
          if (error instanceof StorageBindingRefusedError) return undefined;
          throw error;
        });
        if (!db) return new Map<string, RouteRunsOn>();
        budget?.consume();
        const row = await db
          .prepare("SELECT days FROM route_service_days WHERE agency_id = ?")
          .bind(agencyId)
          .first<{ days: string }>()
          .catch((error: unknown) => {
            if (/no such table/i.test(String(error))) return null;
            throw error;
          });
        return row ? readServiceDays(row.days) : new Map<string, RouteRunsOn>();
      },
      catch: (cause) => cause,
    });

/**
 * The days each route of an agency runs, by its published timetable where it has one. A closure
 * its manifest records wins over either, as a calendar often lists a holiday as a normal day.
 */
export function agencyRouteDays(
  manifest: AgencyManifest,
  now: number,
  budget?: InvocationBudget,
  openDatabase = () => resolveRuntimeBinding(TRANSIT_BINDING_NAME),
): RouteDays {
  const read =
    getScheduledStopTimes(manifest.id, manifest.timezone ?? "UTC", () => now)?.routeDays ??
    storedRouteDays(manifest.id, budget, openDatabase);
  const closures = (manifest.alertInterpretation?.statedClosures ?? []).map(
    ({ date, routeIds }) => ({
      date,
      routes: routeIds && new Set(routeIds.map((id) => canonicalAlertRouteId(id, manifest))),
    }),
  );
  return () =>
    read().pipe(
      Effect.map(
        (days) =>
          new Map(
            [...days].map(([id, runsOn]): [string, RouteRunsOn] => {
              const routeId = canonicalAlertRouteId(id, manifest);
              const isClosed = (day: string) =>
                closures.some(
                  ({ date, routes }) => date === day && (!routes || routes.has(routeId)),
                );
              return [id, (date) => (isClosed(date) ? false : runsOn(date))];
            }),
          ),
      ),
    );
}
