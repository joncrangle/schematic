import { For, Show } from "solid-js";
import { useI18n } from "~/i18n/I18nContext";
import { cn } from "~/lib/utils";
import { useLiveCountdown } from "~/hooks/useLiveCountdown";
import { LineBadgeCircle } from "./LineBadgeCircle";

export interface DirectionArrivalsRowProps {
  /** Already presented in the rider's language. */
  readonly label?: string;
  readonly times: readonly number[];
  /** Those of `times` that come from the timetable, not a tracked vehicle. */
  readonly timetabledTimes?: readonly number[];
  /** A tracked vehicle is also coming that its operator gives no time for. */
  readonly hasDelayed?: boolean;
  readonly lineId?: string;
  readonly routeNumber?: string;
  readonly agencyId?: string;
}

/**
 * One direction's departure cluster for nearby cards: a semantic direction
 * label followed by a compact single-line countdown cluster ("Due" / "N min"),
 * earliest first with the next departure highlighted. The label truncates to
 * yield space to the countdowns instead of widening a station card.
 *
 * Shared by StationArrivalCard and RouteArrivalCard so collapsed and
 * expanded presentations stay pixel-identical across both card kinds.
 */
export function DirectionArrivalsRow(props: DirectionArrivalsRowProps) {
  const { formatCountdown } = useLiveCountdown();
  const { t } = useI18n();

  return (
    <div
      data-testid="direction-arrivals-row"
      class={cn(
        "flex min-w-0 items-center gap-x-2 gap-y-1 overflow-hidden",
        props.hasDelayed && "flex-wrap",
      )}
    >
      {/* Three times and "Delayed" outgrow a station card, so they drop below a label this short. */}
      <div
        class={cn(
          "flex min-w-0 items-center gap-1.5",
          props.hasDelayed && "max-w-max grow basis-24",
        )}
      >
        <Show when={props.lineId}>
          <LineBadgeCircle
            lineIds={[props.lineId!]}
            routeNumber={props.routeNumber}
            agencyId={props.agencyId}
          />
        </Show>
        <Show when={props.label}>
          <span class="min-w-0 flex-1 truncate text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">
            {props.label}
          </span>
        </Show>
      </div>
      <div data-testid="arrival-times" class="flex shrink-0 items-center gap-1.5">
        <For each={props.times}>
          {(arrivalEpoch, index) => {
            const formatted = () => formatCountdown(arrivalEpoch);
            const isNext = () => index() === 0;
            const isTimetabled = () => props.timetabledTimes?.includes(arrivalEpoch) ?? false;

            return (
              <span
                class={cn(
                  "rounded-lg px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap tabular-nums transition-colors",
                  arrivalTimeTone(isNext(), isTimetabled()),
                )}
              >
                <Show when={isTimetabled()}>
                  <span class="sr-only">{t("Scheduled")} </span>
                </Show>
                {formatted()}
              </span>
            );
          }}
        </For>
        <Show when={props.hasDelayed}>
          <DelayedChip />
        </Show>
      </div>
    </div>
  );
}

/** Sets timetable times apart from live ones, the soonest of which stands out. */
export function arrivalTimeTone(isNext: boolean, isTimetabled: boolean): string {
  if (isTimetabled) return "border border-dashed border-muted-foreground/60 text-muted-foreground";
  return isNext
    ? "border border-live/40 bg-live/15 text-live-400"
    : "border border-border bg-accent text-white";
}

/** Stands in for the time of a tracked vehicle its operator calls delayed. */
export function DelayedChip() {
  const { t } = useI18n();
  return (
    <span class="rounded-lg border border-warning/30 bg-warning/6 px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-warning-400">
      {t("Delayed")}
    </span>
  );
}

/** Tells riders what a dashed time means, wherever a card lists one. */
export function TimetabledTimesNote(props: {
  readonly rows: readonly { readonly timetabledTimes?: readonly number[] }[];
}) {
  const { t } = useI18n();
  return (
    <Show when={props.rows.some((row) => (row.timetabledTimes?.length ?? 0) > 0)}>
      <span class="text-[11px] text-muted-foreground">
        {t("Dashed times are scheduled, not tracked.")}
      </span>
    </Show>
  );
}
