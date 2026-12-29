import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { cn } from "~/lib/utils";
import { isListedArrivalGroup, type NearbyStationArrival } from "~/domain/surface/types";
import { formatDistance } from "./nearbyHelpers";
import { AgencyBadge } from "./AgencyBadge";
import { LineBadgeCircle } from "./LineBadgeCircle";
import { DirectionArrivalsRow, listsTimetable, TimetabledTimesNote } from "./DirectionArrivalsRow";
import { presentDirectionLabel } from "~/components/route/directionPresentation";
import { StationDeparturesSection } from "./StationDeparturesSection";
import { StarIcon } from "~/components/icons/StarIcon";
import { useUserPreferences } from "~/context/UserPreferencesContext";
import { LinearStopStrip } from "~/components/route/LinearStopStrip";
import { readCachedRouteTracking, useRouteTrackingHandle } from "~/lib/routeTrackingLifecycle";
import { indexVehicleStops } from "~/domain/surface/corridor/index";
import { handleActionKey } from "~/lib/keyboard";
import { isFavouriteStation } from "~/domain/preferences/UserPreferences";
import { useI18n } from "~/i18n/I18nContext";

export interface StationArrivalCardProps {
  station: NearbyStationArrival;
  showAgencyBadge?: boolean;
  /** Cross-agency station cards may expose the existing horizontal route strip. */
  allowExpand?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onRegisterFirstActionable?: (element: HTMLElement) => void;
}

export function StationArrivalCard(props: StationArrivalCardProps) {
  const i18n = useI18n();
  const { t, locale } = i18n;
  const userPrefs = useUserPreferences();
  const cardAgencyId = () => props.station?.agencyId ?? "";
  const isExpanded = () => props.isExpanded === true;
  const stationId = createMemo(() => props.station?.id);
  // Prefer a departing line, and hold route, line and direction while open so a refresh can't swap the strip.
  const tracked = createMemo<{
    stationId: string | undefined;
    expanded: boolean;
    stated: boolean;
    lineId: string | undefined;
    routeId: string | undefined;
    directionId: 0 | 1;
  }>((previous) => {
    const station = stationId();
    const expanded = isExpanded();
    // A fallback choice isn't held: the first departures may differ.
    if (expanded && previous?.expanded && previous.stated && previous.stationId === station) {
      return previous;
    }
    const lineIds = props.station?.lineIds ?? [];
    const groups = props.station?.arrivals ?? [];
    const line = lineIds.find((id) => groups.some((g) => g.lineId === id)) ?? lineIds[0];
    // The direction must be the tracked line's own; an unlabelled group only stands in without one.
    const own =
      groups.find((g) => line !== undefined && g.lineId === line) ??
      groups.find((g) => line === undefined || g.lineId === undefined);
    return {
      stationId: station,
      expanded,
      // A live-only card with no canonical route yet has nothing to hold.
      stated:
        own !== undefined &&
        !(props.station?.livePredictionsOnly && props.station.trackingRouteId === undefined),
      lineId: line,
      routeId: props.station?.trackingRouteId,
      directionId: own?.directionId ?? 0,
    };
  });
  const lineId = createMemo(() => tracked().lineId);
  const trackingRouteId = () =>
    tracked().routeId ?? (props.station?.livePredictionsOnly ? undefined : lineId());
  const stationTitle = () =>
    props.station
      ? props.station.routeType === "rail"
        ? props.station.lineName
          ? t("{{line}} at {{station}}", {
              line: props.station.lineName,
              station: props.station.stationName,
            })
          : props.station.stationName
        : props.station.stationName
      : "";
  const hasKnownArrivals = () => Boolean(props.station?.arrivals?.some(isListedArrivalGroup));
  // Fallback identity: panel cards ride the index id (`${indexId}:${lineId}`
  // when split by line); the departures lookup matches either namespace, so
  // the base id is enough to recover rows the bulk payload missed. Station ids
  // may hold a ":" themselves, so only the card's own line comes off.
  const fallbackStationId = () => {
    const id = props.station?.id ?? "";
    const suffix = props.station?.lineIds.map((line) => `:${line}`).find((end) => id.endsWith(end));
    return suffix ? id.slice(0, -suffix.length) : id;
  };
  const canExpand = () =>
    Boolean(props.station && props.allowExpand === true && trackingRouteId() !== undefined);
  // A pick survives refresh and collapse, but directions don't carry to another line or route.
  const [chosenDirection, setChosenDirection] = createSignal<{
    lineId: string | undefined;
    routeId: string | undefined;
    directionId: 0 | 1;
  }>();
  const activeDirectionId = createMemo<0 | 1>(() => {
    const chosen = chosenDirection();
    return chosen && chosen.lineId === lineId() && chosen.routeId === trackingRouteId()
      ? chosen.directionId
      : tracked().directionId;
  });
  const trackingTarget = createMemo(() => {
    const route = trackingRouteId();
    return canExpand() && isExpanded() && route
      ? { agencyId: cardAgencyId(), routeId: route, directionId: activeDirectionId() }
      : null;
  });
  // A line with no departures defaults to direction 0, which its route may not publish.
  const trackingHandle = useRouteTrackingHandle(trackingTarget, (data) => {
    const published = data?.availableDirectionIds;
    if (!data || !published || published.includes(data.shape.directionId)) return;
    const directionId = published.find((id) => id === 0 || id === 1);
    const routeId = untrack(trackingRouteId);
    if (directionId === undefined || data.route.id !== routeId) return;
    setChosenDirection({ lineId: untrack(lineId), routeId, directionId });
  });
  const trackingData = () => {
    const live = trackingHandle()?.data();
    if (live) return live;
    const routeId = trackingRouteId();
    return routeId
      ? readCachedRouteTracking({
          agencyId: cardAgencyId(),
          routeId,
          directionId: activeDirectionId(),
          locale: locale(),
        })
      : null;
  };

  const vehicleStopIndices = createMemo(() => {
    const tracking = trackingData();
    return tracking ? indexVehicleStops(tracking.vehicles, tracking.stops) : undefined;
  });

  const riderStop = createMemo(() => ({
    lat: props.station?.lat ?? 0,
    lon: props.station?.lon ?? 0,
  }));
  const stripTracking = createMemo(() => trackingData());

  const toggleExpanded = () => {
    if (canExpand()) props.onToggleExpand?.();
  };

  const isFavourited = () =>
    props.station
      ? isFavouriteStation(userPrefs.preferences, props.station.agencyId, props.station.stationName)
      : false;

  return (
    <div
      data-testid="station-arrival-card"
      class={cn(
        "group rounded-xl border border-border bg-muted p-3 transition-colors",
        canExpand() && !isExpanded() && "cursor-pointer hover:border-ring hover:bg-accent",
        canExpand() && isExpanded() && "border-ring",
      )}
      onClick={() => {
        if (canExpand() && !isExpanded()) toggleExpanded();
      }}
    >
      {/* Card header */}
      <div
        ref={(element) => {
          if (untrack(canExpand)) untrack(() => props.onRegisterFirstActionable?.(element));
        }}
        role={canExpand() ? "button" : undefined}
        tabindex={canExpand() ? 0 : undefined}
        aria-expanded={canExpand() ? (isExpanded() ? "true" : "false") : undefined}
        onClick={(event) => {
          if (canExpand()) {
            event.stopPropagation();
            toggleExpanded();
          }
        }}
        onKeyDown={(event) => {
          if (canExpand()) handleActionKey(toggleExpanded)(event);
        }}
        class={cn(
          "mb-1.5 flex items-center justify-between gap-2",
          canExpand() && "cursor-pointer",
        )}
      >
        <div class="flex min-w-0 items-center gap-2">
          <Show when={props.showAgencyBadge && props.station?.agencyId}>
            <AgencyBadge agencyId={props.station!.agencyId} />
          </Show>
          <LineBadgeCircle
            lineIds={props.station?.lineIds ?? []}
            agencyId={props.station?.agencyId ?? ""}
          />
          <span class="truncate text-[13px] font-semibold text-foreground transition-colors group-hover:text-white">
            {stationTitle()}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <Show when={props.station?.arrivalsStale && hasKnownArrivals()}>
            <span
              role="status"
              aria-label={t("Showing last known arrivals; live feed unavailable")}
              class={cn(
                "inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold",
                "border-warning/30 bg-warning/6 text-warning-400",
              )}
            >
              {t("Last known")}
            </span>
          </Show>
          <span class="flex items-center gap-1 text-[11px] text-muted-foreground">
            <span>📍</span>
            <span>{formatDistance(props.station?.distanceMeters ?? 0, i18n)}</span>
          </span>
          <Show when={canExpand()}>
            <span class="text-xs text-muted-foreground group-hover:text-foreground">
              {isExpanded() ? "▲" : "▼"}
            </span>
          </Show>
          <button
            ref={(element) => {
              if (!untrack(canExpand)) untrack(() => props.onRegisterFirstActionable?.(element));
            }}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              if (props.station) {
                userPrefs.toggleFavouriteStation(props.station.agencyId, props.station.stationName);
              }
            }}
            aria-label={
              isFavourited()
                ? t("Remove {{name}} from favourites", {
                    name: t("{{name}} Station", { name: props.station?.stationName ?? "Station" }),
                  })
                : t("Add {{name}} to favourites", {
                    name: t("{{name}} Station", { name: props.station?.stationName ?? "Station" }),
                  })
            }
            class={cn(
              "flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors",
              isFavourited()
                ? "text-warning-400 hover:text-warning-300"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <StarIcon size={14} filled={isFavourited()} />
          </button>
        </div>
      </div>

      {/* Per-direction departures, bulk rows when known. An expanded card
          with a fresh but empty payload may have missed live data, so it falls
          back to the same arrivals-only source the map popover reads. A stale
          empty payload stays static because another request would only repeat
          the known feed failure. */}
      <Show
        when={hasKnownArrivals()}
        fallback={
          <Show
            when={!props.station?.arrivalsStale && fallbackStationId() && isExpanded()}
            fallback={
              <span
                role={props.station?.arrivalsStale ? "status" : undefined}
                class="text-[11px] italic text-muted-foreground"
              >
                {props.station?.arrivalsStale
                  ? t("Live departures unavailable")
                  : props.station?.livePredictionsOnly
                    ? t("No live predictions available")
                    : t("No active departures")}
              </span>
            }
          >
            <StationDeparturesSection
              agencyId={cardAgencyId()}
              stationId={fallbackStationId()}
              lineIds={props.station.lineIds}
            />
          </Show>
        }
      >
        <div class="flex flex-col gap-1.5">
          <For each={props.station?.arrivals ?? []}>
            {(group) => {
              const isTransfer = () =>
                (props.station?.lineIds?.length ?? 0) > 1 ||
                new Set(props.station?.arrivals?.map((a) => a.lineId).filter(Boolean)).size > 1;

              return (
                <DirectionArrivalsRow
                  label={presentDirectionLabel(
                    group,
                    props.station.arrivals.filter(
                      (row) => row.lineId === group.lineId && row.routeNumber === group.routeNumber,
                    ),
                    t,
                  )}
                  times={group.times}
                  timetabledTimes={group.timetabledTimes}
                  sailing={group.sailing}
                  hasDelayed={group.hasDelayed}
                  lineId={isTransfer() || group.routeNumber ? group.lineId : undefined}
                  routeNumber={group.routeNumber}
                  agencyId={cardAgencyId()}
                />
              );
            }}
          </For>
          <TimetabledTimesNote rows={props.station?.arrivals ?? []} />
        </div>
      </Show>

      <Show
        when={
          props.station?.livePredictionsOnly &&
          !listsTimetable(props.station) &&
          (hasKnownArrivals() || !isExpanded() || props.station?.arrivalsStale)
        }
      >
        <p class="mt-1 text-[11px] text-muted-foreground">
          {t(
            "Only tracked departures appear. Check the operator's timetable for scheduled service.",
          )}
        </p>
      </Show>
      <Show when={canExpand() && isExpanded()}>
        <Show
          when={stripTracking()}
          fallback={
            <div
              data-testid="station-route-strip-skeleton"
              class="mt-3 rounded-xl border border-border bg-background p-3.5"
            >
              <div class="flex items-center justify-between gap-2 mb-3">
                <div class="h-5 w-28 rounded-md bg-muted animate-pulse" />
                <div class="h-5 w-20 rounded-md bg-muted animate-pulse" />
              </div>
              <div class="flex items-center justify-between gap-2 py-2 overflow-hidden">
                <For each={[1, 2, 3, 4, 5, 6]}>
                  {() => <div class="h-3 w-3 shrink-0 rounded-full bg-accent animate-pulse" />}
                </For>
              </div>
            </div>
          }
        >
          <LinearStopStrip
            tracking={stripTracking()!}
            riderStop={riderStop()}
            agencyId={cardAgencyId()}
            selectedDirectionId={activeDirectionId()}
            onSelectDirection={(directionId) =>
              setChosenDirection({
                lineId: lineId(),
                routeId: trackingRouteId(),
                directionId: directionId === 0 ? 0 : 1,
              })
            }
            prefersReducedMotion={userPrefs.isEffectiveReducedMotion()}
            vehicleStopIndices={vehicleStopIndices()}
          />
        </Show>
      </Show>
    </div>
  );
}
