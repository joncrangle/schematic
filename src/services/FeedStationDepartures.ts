import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AgencyProvider } from "~/agencies";
import { normalizeStationServices } from "~/agencies/types";
import { closedDayCallTest } from "~/domain/surface/closedDays";
import { boardLineId, namedRoutesByLine } from "~/domain/surface/routeIds";
import { StationsError } from "~/domain/surface/stationsSource";
import { createSharedStationReads } from "~/services/sharedStationReads";
import { memoizedStopNames, selectStationTripLookups } from "~/services/stationTripLookups";
import type { BoardStationArrival } from "~/domain/surface/types";
import type { AlertIdentityLookups } from "~/infrastructure/alerts/staticAlertIdentities";
import { logger } from "~/infrastructure/logging/logger";
import type { SurfaceDataStoreService } from "~/infrastructure/storage/SurfaceDataStore";

export interface FeedStationDeparturesInput {
  readonly agencyId: string;
  readonly stationId: string;
  readonly stationName: string;
  readonly stopIds: readonly string[];
}

/** Gaps this isolate has logged; boards are polled, and a gap lasts until a reseed. */
const loggedGaps = new Set<string>();

function logGap(input: FeedStationDeparturesInput, kind: "stops" | "routes", ids: string[]) {
  const key = (id: string) => `${input.agencyId}\u0000${kind}\u0000${id}`;
  if (ids.every((id) => loggedGaps.has(key(id)))) return;
  for (const id of ids) loggedGaps.add(key(id));
  logger.error(`Interchange ${kind} are missing from seeded topology`, {
    agencyId: input.agencyId,
    hub: input.stationId,
    [kind]: ids,
  });
}

/**
 * Seeded boarding stops supply departures without inventing a map station. The hub list and the
 * stops are deployed apart, so a board answers from the stops it finds and says it is incomplete.
 */
export function fetchFeedStationDepartures(
  input: FeedStationDeparturesInput,
  dependencies: {
    readonly provider: AgencyProvider;
    readonly store: SurfaceDataStoreService;
    /** Deployed trip index; trips it lacks, or all when it is absent, resolve in D1. */
    readonly identities: Pick<AlertIdentityLookups, "hasTripIdentities" | "getRoutesForTrips"> &
      Partial<Pick<AlertIdentityLookups, "getSourceAgencyScope">>;
    readonly fetch: typeof fetch;
    readonly now?: () => number;
    readonly getSecret?: (name: string) => string | undefined;
    readonly devProxyOrigin?: string;
    readonly getScheduledStopTimes?: import("~/domain/surface/scheduledStopTimes").ScheduledStopLookup;
    readonly timetableHasEnded?: () => boolean;
  },
): Effect.Effect<readonly BoardStationArrival[], StationsError> {
  const { provider, store } = dependencies;
  const tripLookups = selectStationTripLookups(
    input.agencyId,
    dependencies.identities,
    Effect.succeed(store),
  );
  return Effect.gen(function* () {
    const stops = yield* store.getStopsByIds(input.stopIds);
    const found = new Set(stops.map((stop) => stop.id));
    const missingStops = [...new Set(input.stopIds)].filter((id) => !found.has(id));
    if (missingStops.length > 0) logGap(input, "stops", missingStops);
    if (stops.length === 0) {
      return yield* Effect.fail(
        new StationsError({
          agencyId: input.agencyId,
          message: "Interchange boarding stops are missing from seeded topology",
        }),
      );
    }
    const routeIds = [...new Set(stops.flatMap((stop) => stop.routes))];
    // One read for all of them, which the board's line names share.
    const known = new Map((yield* store.getAllRoutes()).map((route) => [route.id, route]));
    const routeResults = yield* Effect.all(
      routeIds.map((id) => {
        const route = known.get(id);
        // The store may still hold the list from before a reseed added this route.
        return route ? Effect.succeed(Option.some(route)) : store.getRoute(id);
      }),
    );
    const missingRoutes = routeIds.filter((_, index) => Option.isNone(routeResults[index]!));
    if (missingRoutes.length > 0) logGap(input, "routes", missingRoutes);
    const boardIncomplete = missingStops.length > 0 || missingRoutes.length > 0;
    // Without a route there is no card to mark, and an empty answer reads as an unknown station.
    if (boardIncomplete && missingRoutes.length === routeIds.length) {
      return yield* Effect.fail(
        new StationsError({
          agencyId: input.agencyId,
          message: "Interchange routes are missing from seeded topology",
        }),
      );
    }
    const routes = routeResults.flatMap((result) => (Option.isSome(result) ? [result.value] : []));
    const { createGenericStationsSource } = yield* Effect.tryPromise(
      () => import("~/infrastructure/realtime/genericStationsSource"),
    );
    const { dropsScheduleOnlyPredictions } = yield* Effect.tryPromise(
      () => import("~/infrastructure/realtime/trackedTrips"),
    );
    const { listsTimetableCalls } = yield* Effect.tryPromise(
      () => import("~/infrastructure/gtfs/schedules/artifacts"),
    );
    const routeTypes = [...new Set(routes.map((route) => route.routeType))];
    // Read before the stop's own routes decide anything: a sibling may not call here.
    const getRouteNames = () =>
      store
        .getAllRoutes()
        .pipe(Effect.map((all) => new Map(all.map((route) => [route.id, route.shortName]))));
    const isClosedDayCall = closedDayCallTest(
      provider.manifest.alertInterpretation?.statedClosures,
      provider.manifest.timezone,
      provider.manifest.alertInterpretation?.routeLineMap,
    );
    const routeLineMap = provider.manifest.alertInterpretation?.routeLineMap;
    const drawn = new Map(provider.schematic?.lines.map((line) => [line.id, line]));
    const declaredIds = new Set([
      ...drawn.keys(),
      ...(provider.manifest.alertInterpretation?.lineIds ?? []),
      // Both the IDs named and what riders call them, as VTA's `Orange`.
      ...Object.entries(provider.manifest.routeShortNames ?? {}).flat(),
    ]);
    const cards = yield* Effect.all(
      routeTypes.map((routeType) => {
        const modeRoutes = routes.filter((route) => route.routeType === routeType);
        const filed = modeRoutes.map((route) => ({
          id: boardLineId(route, routeLineMap, declaredIds),
          name: route.longName,
          color: route.color,
        }));
        const namedRoutes = namedRoutesByLine(
          modeRoutes.map((route, index) => ({
            id: route.id,
            line: filed[index]!.id,
            name: route.longName,
          })),
        );
        // A card holding none of a shared line's named routes takes the drawn name.
        const boardLines = filed.map((line) =>
          namedRoutes.has(line.id) ? { ...line, name: drawn.get(line.id)?.name ?? line.id } : line,
        );
        const source = createGenericStationsSource({
          agencyId: input.agencyId,
          stations: [
            {
              id: input.stationId,
              name: input.stationName,
              lat: stops[0]!.lat,
              lon: stops[0]!.lon,
              lines: boardLines.map((line) => line.id),
              platformIds: stops.map((stop) => stop.id),
            },
          ],
          feeds: provider.realtime?.feeds ?? [],
          fetch: provider.feedFetch?.(dependencies.fetch, dependencies) ?? dependencies.fetch,
          now: dependencies.now,
          getSecret: dependencies.getSecret,
          devProxyOrigin: dependencies.devProxyOrigin,
          routeType,
          splitByLine: true,
          livePredictions: normalizeStationServices(provider.manifest.stationService).find(
            (service) => service.routeType === routeType,
          )?.livePredictions,
          lineMetadata: boardLines,
          namedRoutes,
          directionLiterals: provider.manifest.directionLiterals,
          routeInterpretation: provider.manifest.routeInterpretation,
          routeLineMap: provider.manifest.alertInterpretation?.routeLineMap,
          isClosedDayCall,
          timetableHasEnded: dependencies.timetableHasEnded,
          routeShortNames: provider.manifest.routeShortNames,
          getRouteNames,
          getStopNames: memoizedStopNames(input.agencyId, Effect.succeed(store)),
          sharedReads: createSharedStationReads(input.agencyId, Effect.succeed(store)),
          staticRouteIdField: provider.staticTopology.routeIdField,
          ...tripLookups,
          // Only echo filtering, vendor boards and timetable fallbacks read it; delay-only feeds are not joined.
          ...(provider.realtime?.feeds.some(
            (feed) =>
              feed.kind === "connexionz" ||
              feed.kind === "connexionz_boards" ||
              feed.kind === "etaspot" ||
              feed.kind === "etaspot_boards" ||
              feed.kind === "infoweb" ||
              feed.kind === "buswhere" ||
              ((feed.kind === "downtowner" ||
                feed.kind === "peak_transit" ||
                feed.kind === "transloc" ||
                feed.kind === "swiftly") &&
                feed.liveWithinMinutes !== undefined) ||
              (feed.kind === "passio_boards" && feed.maxEarlyMinutes !== undefined) ||
              listsTimetableCalls(feed) ||
              feed.kind === "coachtracker_boards" ||
              feed.kind === "arrival_pages" ||
              feed.kind === "route_stop_etas" ||
              feed.kind === "rt_predictions" ||
              feed.kind === "webwatch" ||
              dropsScheduleOnlyPredictions(feed) ||
              (feed.kind === "trip_updates" && feed.timetableRouteIds !== undefined),
          )
            ? { getScheduledStopTimes: dependencies.getScheduledStopTimes }
            : {}),
          // This tracker numbers stops by their static codes.
          ...(provider.realtime?.feeds.some((feed) => feed.kind === "webwatch")
            ? { getSourceAgencyScope: dependencies.identities.getSourceAgencyScope }
            : {}),
        });
        return source.fetchByIds({ stationIds: [input.stationId] });
      }),
    );
    return cards.flat().map((card) => ({
      ...card,
      boardRouteIds: routeIds,
      ...(boardIncomplete ? { boardIncomplete: true as const } : {}),
    }));
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof StationsError
        ? cause
        : new StationsError({
            agencyId: input.agencyId,
            message: "Interchange departure topology unavailable",
            cause,
          }),
    ),
  );
}
