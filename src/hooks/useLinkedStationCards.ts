import { createMemo, type Accessor } from "solid-js";
import type { AgencyAlert, Schematic } from "~/agencies/types";
import { readBoardCard, type BoardCard } from "~/domain/boardAlerts";
import type { UiLocale } from "~/domain/locale";
import type { RouteNaming } from "~/domain/riderNames";
import { getUniqueServiceAlerts } from "~/domain/stationAlerts";
import { useAgencySchematic } from "~/hooks/useAgencySchematic";
import { useAgencySnapshot } from "~/hooks/useAgencySnapshot";
import { useStationDepartures, type StationBoard } from "~/hooks/useStationDepartures";

/** A board at the selected station's interchange, of another agency or off the station. */
export interface LinkedStation extends StationBoard {
  readonly header: string;
  readonly routeNaming: RouteNaming;
  readonly hasSchematic: boolean;
  readonly hasDeparturesSource: boolean;
}

export interface LinkedStationCard {
  /** Notices no earlier board of the same agency lists. */
  readonly alerts: readonly AgencyAlert[];
  readonly status: BoardCard["status"];
  readonly evidence: "current" | "stale" | "unknown";
}

const NO_SCHEMATIC: Pick<Schematic, "stations" | "stationIndex"> = { stations: [] };

/**
 * Reads what each linked board's agency says about it. Subscriptions follow the list given
 * at setup, so a caller remounts for another station.
 */
export function useLinkedStationCards(
  stations: readonly LinkedStation[],
  locale: Accessor<UiLocale>,
): Accessor<readonly LinkedStationCard[]> {
  const agencies = new Map(
    [...new Set(stations.map((station) => station.agencyId))].map((agencyId) => [
      agencyId,
      {
        alerts: useAgencySnapshot(agencyId, 15_000, undefined, locale),
        schematic: useAgencySchematic(() => agencyId),
      },
    ]),
  );
  const boards = stations.map((station) => ({
    station,
    departures:
      station.feedStopIds.length > 0 && station.hasDeparturesSource
        ? useStationDepartures(
            () => ({ agencyId: station.agencyId, stationId: station.departureId }),
            () => true,
            locale,
          )
        : undefined,
  }));

  return createMemo(() => {
    const listed = new Set<string>();
    return boards.map(({ station, departures }): LinkedStationCard => {
      const agency = agencies.get(station.agencyId)!;
      const snapshot = agency.alerts.snapshot();
      const freshness = agency.alerts.freshness().state;
      const groups = departures?.data;
      const card = readBoardCard(station, {
        alerts: snapshot?.alerts ?? [],
        schematic: station.hasSchematic ? agency.schematic() : NO_SCHEMATIC,
        naming: station.routeNaming,
        // No group at all states no routes, so it never counts as knowing them.
        boardRouteIds:
          groups?.length && groups.every((group) => group.boardRouteIds)
            ? groups.flatMap((group) => group.boardRouteIds ?? [])
            : undefined,
        boardIncomplete: groups?.some((group) => group.boardIncomplete),
      });
      const alerts = getUniqueServiceAlerts(card.alerts).filter(
        (alert) => !listed.has(`${station.agencyId}:${alert.id}`),
      );
      for (const alert of alerts) listed.add(`${station.agencyId}:${alert.id}`);
      return {
        alerts,
        status: card.status,
        evidence:
          !snapshot || freshness === "unavailable" || !card.isComplete
            ? "unknown"
            : freshness === "stale"
              ? "stale"
              : "current",
      };
    });
  });
}
