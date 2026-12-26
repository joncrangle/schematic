import type { GenericAlert } from "~/agencies/types";
import { namespaceFeedId } from "../gtfs/feedIdentity";

/**
 * Moves a notice from the feed's own stop numbers to the timetable's. An unlisted stop widens the
 * notice to its route, or to every rider, marked `unlistedStop`, when it has none.
 */
function withMappedStops(alert: GenericAlert, map: Readonly<Record<string, string>>): GenericAlert {
  const stop = (value: string) => (Object.hasOwn(map, value) ? [map[value]!] : []);
  if (alert.targets?.some(({ routeId, stopId }) => !routeId && stopId && !stop(stopId).length))
    return {
      ...alert,
      routeIds: [],
      targets: [],
      affectedStations: [],
      sourceFields: { ...alert.sourceFields, unlistedStop: true },
    };
  return {
    ...alert,
    affectedStations: alert.affectedStations?.flatMap(stop),
    targets: alert.targets?.map((target) => ({
      ...target,
      stopId: target.stopId && stop(target.stopId)[0],
    })),
  };
}

/** Source identity policy applies equally to JSON and protobuf representations. */
export function applyAlertFeedIdentity(
  published: GenericAlert,
  options: {
    idNamespace?: string;
    stopAliases?: ReadonlyMap<string, string>;
    ignoredStopIds?: readonly string[];
    stopIdMap?: Readonly<Record<string, string>>;
    networkRouteIds?: readonly string[];
  },
): GenericAlert {
  const alert = options.stopIdMap ? withMappedStops(published, options.stopIdMap) : published;
  const id = (value: string) => namespaceFeedId(value, options.idNamespace);
  const ignored = new Set((options.ignoredStopIds ?? []).map(id));
  const stop = (value: string | undefined) =>
    value === undefined
      ? undefined
      : ignored.has(id(value))
        ? undefined
        : (options.stopAliases?.get(id(value)) ?? id(value));
  const isNetwork = (value: string | undefined) =>
    value !== undefined && options.networkRouteIds?.includes(value) === true;
  if (alert.routeIds?.some(isNetwork) || alert.targets?.some(({ routeId }) => isNetwork(routeId)))
    return { ...alert, id: id(alert.id), routeIds: [], targets: [] };
  return {
    ...alert,
    id: id(alert.id),
    ...(alert.routeIds ? { routeIds: alert.routeIds.map(id) } : {}),
    ...(alert.tripIds ? { tripIds: alert.tripIds.map(id) } : {}),
    ...(alert.affectedStations
      ? {
          affectedStations: alert.affectedStations
            .map(stop)
            .filter((value): value is string => value !== undefined),
        }
      : {}),
    ...(alert.targets
      ? {
          targets: alert.targets.map((target) => ({
            ...target,
            ...(target.routeId ? { routeId: id(target.routeId) } : {}),
            stopId: stop(target.stopId),
          })),
        }
      : {}),
  };
}
