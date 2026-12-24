import { createMemo, For, Show, untrack } from "solid-js";
import type { Accessor } from "solid-js";
import { cn } from "~/lib/utils";
import type { AgencyAlert, FreshnessState } from "~/agencies/types";
import {
  getGroupedStationOutages,
  getUniqueServiceAlerts,
  readStationCard,
  stationRoutes,
  type StationStatusDisplay,
} from "~/domain/stationAlerts";
import { worseStatus } from "~/domain/boardAlerts";
import { useLinkedStationCards, type LinkedStation } from "~/hooks/useLinkedStationCards";
import { WheelchairIcon } from "~/components/icons/WheelchairIcon";
import { AlertIcon } from "~/components/icons/AlertIcon";
import { StarIcon } from "~/components/icons/StarIcon";
import { StationServiceAlertsSummary } from "./StationServiceAlertsSummary";
import { LineBadgeCircle } from "~/components/nearby/LineBadgeCircle";
import { EquipmentOutageCard } from "./EquipmentOutageCard";
import { BaseMapPopover } from "./popovers/BaseMapPopover";
import { LiveDataCredit } from "~/components/legal/LiveDataCredit";
import { StationDeparturesSection } from "~/components/nearby/StationDeparturesSection";
import type { StationEndpoint } from "~/hooks/useStationDepartures";
import type { LineInfo, Point, StationInfo } from "~/core/map";
import { useUserPreferences } from "~/context/UserPreferencesContext";
import { isFavouriteStation } from "~/domain/preferences/UserPreferences";
import type { SchematicStationIndexEntry } from "~/agencies/types";
import type { RouteNaming } from "~/domain/riderNames";
import { useI18n } from "~/i18n/I18nContext";

export interface StationPopoverProps {
  agencyId: string;
  name?: string;
  station: StationInfo;
  /** The schematic's station index, which lists the routes boarding here, drawn or not. */
  stationIndex?: readonly SchematicStationIndexEntry[];
  routeNaming?: RouteNaming;
  coords: Point | null | undefined;
  containerSize?: { width: number; height: number };
  hoveredLineId?: Accessor<string | null>;
  onHoverLine?: (lineId: string | null) => void;
  onToggleLine?: (lineId: string) => void;
  onClose: () => void;
  setRef: (element: HTMLDivElement) => void;
  alerts?: readonly AgencyAlert[];
  /** False when live alert evidence is unavailable or the operator has no source. */
  alertsAvailable?: boolean;
  /** Freshness of the snapshot behind `alerts`. */
  alertsFreshness?: FreshnessState;
  /** The schematic's line table, for line-name/color lookups. */
  linesById: ReadonlyMap<string, LineInfo>;
  /**
   * Live departures to render above alerts: one labeled section per agency
   * serving the station (current agency first, hub siblings after). Omitted
   * when the agency has no departures source, the popover then reads exactly
   * as before.
   */
  departureSections?: readonly (StationEndpoint & { readonly header?: string })[];
  /** Boards at this interchange beyond the station itself, whose notices the card reads too. */
  linkedStations?: readonly LinkedStation[];
}

export function StationPopover(props: StationPopoverProps) {
  const userPrefs = useUserPreferences();
  const { t } = useI18n();

  const stationName = () => props.name || props.station.name;

  const isFavourited = () =>
    isFavouriteStation(userPrefs.preferences, props.agencyId, stationName());

  const card = createMemo(() =>
    readStationCard(
      props.alerts,
      props.station,
      stationName(),
      stationRoutes(props.station, props.stationIndex, props.routeNaming),
    ),
  );
  const relevantAlerts = () => card().alerts;

  const uniqueServiceAlerts = createMemo(() => getUniqueServiceAlerts(relevantAlerts()));

  const groupedAccessibilityOutages = () => getGroupedStationOutages(relevantAlerts());

  // The popover remounts per station, so its linked boards never change.
  const linkedStations = untrack(() => props.linkedStations) ?? [];
  const linkedCards = useLinkedStationCards(linkedStations, () => userPrefs.preferences.locale);

  const reportedStatus = (): StationStatusDisplay => {
    const own: StationStatusDisplay =
      props.alertsAvailable === false
        ? { text: "Normal Service", color: "text-live-400" }
        : card().status;
    // A closure at a linked board leaves this station running, so it reads at most a delay.
    const linked = linkedCards().reduce<StationStatusDisplay["text"]>(
      (worst, { status }) => worseStatus(worst, status === "No Service" ? "Service Delay" : status),
      "Normal Service",
    );
    return worseStatus(own.text, linked) === own.text
      ? own
      : { text: linked, color: "text-warning-400" };
  };

  const isStale = () =>
    (props.alertsAvailable !== false && props.alertsFreshness === "stale") ||
    linkedCards().some(({ evidence }) => evidence === "stale");

  // The station's own agency may publish one notice for both the station and a linked board.
  const linkedAlerts = (station: LinkedStation, index: number) => {
    const { alerts } = linkedCards()[index]!;
    if (station.agencyId !== props.agencyId) return alerts;
    return alerts.filter((alert) => !relevantAlerts().some((own) => own.id === alert.id));
  };

  const overallStatus = () => {
    const reported = reportedStatus();
    // Missing or stale evidence may report a disruption, never an all-clear.
    if (reported.text !== "Normal Service") return reported;
    if (props.alertsAvailable === false) {
      return { text: "Live alerts unavailable", color: "text-muted-foreground" };
    }
    if (linkedCards().some(({ evidence }) => evidence === "unknown")) {
      return { text: "Status unavailable", color: "text-muted-foreground" };
    }
    return isStale()
      ? { text: "Service alerts may be out of date", color: "text-warning-400" }
      : reported;
  };

  const overallStatusLabel = () => {
    const status = overallStatus().text;
    switch (status) {
      case "Normal Service":
        return t("Normal Service");
      case "No Service":
        return t("No Service");
      case "Service Delay":
        return t("Service Delay");
      case "Reduced Speed Zone":
        return t("Reduced Speed Zone");
      case "Live alerts unavailable":
        return t("Live alerts unavailable");
      case "Service alerts may be out of date":
        return t("Service alerts may be out of date");
      default:
        return t("Status unavailable");
    }
  };

  return (
    <BaseMapPopover
      coords={props.coords}
      containerSize={props.containerSize}
      topOffset={8}
      bottomOffset={8}
      onClose={props.onClose}
      setRef={props.setRef}
      ariaLabel={t("{{name}} station details", { name: stationName() })}
      class="w-72 max-h-105"
      header={
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-col items-start gap-1 min-w-0">
              <h3 class="max-w-full text-sm font-bold text-white truncate">{stationName()}</h3>
              <Show when={props.station.lines.length > 0}>
                <LineBadgeCircle
                  lineIds={props.station.lines}
                  agencyId={props.agencyId}
                  hoveredLineId={props.hoveredLineId}
                  onHoverLine={props.onHoverLine}
                  onToggleLine={props.onToggleLine}
                />
              </Show>
            </div>
            <p class={cn("text-[11px] font-semibold", overallStatus().color)}>
              {overallStatusLabel()}
            </p>
          </div>
          <button
            type="button"
            onClick={() => userPrefs.toggleFavouriteStation(props.agencyId, stationName())}
            aria-label={
              isFavourited()
                ? t("Remove {{name}} from favourites", { name: stationName() })
                : t("Add {{name}} to favourites", { name: stationName() })
            }
            class={cn(
              "flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors",
              isFavourited()
                ? "text-warning-400 bg-warning-400/10 hover:bg-warning-400/20"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <StarIcon size={16} filled={isFavourited()} />
          </button>
        </div>
      }
    >
      {/* Above the scroller: on a phone the bottom pill covers the card's lower edge. */}
      <LiveDataCredit
        agencyIds={[
          props.agencyId,
          ...(props.departureSections ?? []).map((section) => section.agencyId),
          ...linkedStations.map((linked) => linked.agencyId),
        ]}
        class="-mt-1 mb-1.5 shrink-0"
      />
      {/* Scrollable Content Container. overscroll-contain stops scroll
          chaining at this container so a swipe down at the top cannot escape
          to the page and trigger the browser's native pull-to-refresh (page
          reload). Same guard as SettingsPopover and NearbyFloatingPill. The
          wider right padding keeps row content clear of the scrollbar gutter
          whenever one is present. */}
      <div
        data-testid="station-popover-content"
        class="min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain touch-pan-y pr-2 flex flex-col gap-2.5"
      >
        <Show when={isStale() && overallStatus().text !== "Service alerts may be out of date"}>
          <p class="text-[11px] text-warning-400">{t("Service alerts may be out of date")}</p>
        </Show>
        {/* Live departures, one labeled section per serving agency */}
        <Show when={(props.departureSections?.length ?? 0) > 0}>
          <div class="flex flex-col gap-2.5">
            <For each={props.departureSections ?? []}>
              {(section) => (
                <StationDeparturesSection
                  agencyId={section.agencyId}
                  stationId={section.stationId}
                  header={section.header}
                />
              )}
            </For>
          </div>
        </Show>

        {/* Unique Service Alerts (Severity-sorted, accordion-expandable) */}
        <Show when={uniqueServiceAlerts().length > 0}>
          <div class="border-t border-border pt-2">
            <StationServiceAlertsSummary alerts={uniqueServiceAlerts()} />
          </div>
        </Show>

        <For each={linkedStations}>
          {(station, index) => (
            <Show when={linkedAlerts(station, index()).length > 0}>
              <div class="flex flex-col gap-1 border-t border-border pt-2">
                <p class="text-[11px] font-semibold text-muted-foreground">{station.header}</p>
                <StationServiceAlertsSummary alerts={linkedAlerts(station, index())} />
              </div>
            </Show>
          )}
        </For>

        {/* Accessibility Status & Outages */}
        <div class="flex flex-col gap-1.5 border-t border-border pt-2 text-[11px]">
          <Show
            when={props.station.accessible}
            fallback={
              <span
                class={
                  props.station.accessible === false
                    ? "font-medium text-destructive"
                    : "text-muted-foreground"
                }
              >
                {props.station.accessible === false
                  ? t("No elevator access")
                  : t("Accessibility information unavailable")}
              </span>
            }
          >
            <div class="flex items-center gap-1.5 font-medium text-accessible">
              <span class="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-white bg-accessible">
                <WheelchairIcon class="h-3 w-3" />
              </span>

              <span>{t("Accessible station")}</span>
            </div>
          </Show>

          {/* Grouped Escalators Outages */}
          <EquipmentOutageCard
            title={t("Escalators Out of Service")}
            items={groupedAccessibilityOutages().escalators}
          />

          {/* Grouped Elevators Outages */}
          <EquipmentOutageCard
            title={t("Elevators Out of Service")}
            items={groupedAccessibilityOutages().elevators}
          />

          {/* Other Accessibility Outages */}
          <Show when={groupedAccessibilityOutages().others.length > 0}>
            <For each={groupedAccessibilityOutages().others}>
              {(outage) => (
                <div class="mt-1 flex min-w-0 items-start gap-1.5 rounded bg-warning/10 p-1.5 border border-warning/25 text-warning-300">
                  <AlertIcon size={12} class="mt-0.5 text-warning-400" />
                  <div class="min-w-0 flex-1 text-[10px] leading-tight wrap-break-word">
                    <div class="font-medium">{outage.title}</div>
                    <Show when={outage.description && outage.description !== outage.title}>
                      <div class="mt-1">{outage.description}</div>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
    </BaseMapPopover>
  );
}
