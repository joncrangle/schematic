import { For, Show } from "solid-js";
import type { SailingStatus } from "~/domain/surface/types";
import type { TranslationKey } from "~/i18n/en";
import { useI18n } from "~/i18n/I18nContext";
import { cn } from "~/lib/utils";
import { getAgencyById } from "~/agencies/browserRegistry";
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
  /** What a ferry board says about a sailing that isn't routine. */
  readonly sailing?: SailingStatus;
}

const SAILING_NOTES = {
  "at-dock": "Past its time, still at the dock",
  "boat-late": "Late: leaves after its boat arrives, about {{time}}",
  "boat-away": "Past its time, its boat isn't here yet",
  unconfirmed: "Past its time, no live word on this sailing",
  cancelled: "Cancelled",
} satisfies Record<SailingStatus["state"], TranslationKey>;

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
  const { formatCountdown, now } = useLiveCountdown();
  const { t, formatTime } = useI18n();
  // Terminal clocks, not the rider's: a phone may be set to another zone.
  const timeZone = () => getAgencyById(props.agencyId ?? "")?.manifest.timezone;
  const clock = (time: number) =>
    formatTime(time, { hour: "numeric", minute: "2-digit", timeZone: timeZone() });

  // Three times and "Delayed", or more than three times, outgrow a station card, so they drop
  // below a label this short.
  const wraps = () => props.hasDelayed || props.times.length > 3;

  const row = () => (
    <div
      data-testid="direction-arrivals-row"
      class={cn(
        "flex min-w-0 items-center gap-x-2 gap-y-1 overflow-hidden",
        wraps() && "flex-wrap",
      )}
    >
      <div class={cn("flex min-w-0 items-center gap-1.5", wraps() && "max-w-max grow basis-40")}>
        <Show when={props.lineId}>
          <LineBadgeCircle
            lineIds={[props.lineId!]}
            routeNumber={props.routeNumber}
            agencyId={props.agencyId}
          />
        </Show>
        <Show when={props.sailing?.destination ?? props.label}>
          <span class="min-w-0 flex-1 truncate text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">
            {props.sailing?.destination ?? props.label}
          </span>
        </Show>
      </div>
      <div
        data-testid="arrival-times"
        class={cn(
          "flex items-center gap-1.5",
          props.times.length > 3 ? "max-w-full flex-wrap" : "shrink-0",
        )}
      >
        {/* A sailing past its time or cancelled has nothing to count down to. */}
        <Show when={props.sailing && props.sailing.state !== "boat-late"}>
          <For each={props.sailing!.scheduledTimes}>
            {(time) => (
              <span
                class={cn(
                  "rounded-lg border px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap tabular-nums",
                  props.sailing!.state === "cancelled"
                    ? "border-destructive/40 text-destructive line-through"
                    : "border-warning/40 text-warning-400",
                )}
              >
                {clock(time)}
              </span>
            )}
          </For>
        </Show>
        <For each={props.sailing && props.sailing.state !== "boat-late" ? [] : props.times}>
          {(arrivalEpoch, index) => {
            const isNext = () => index() === 0;
            const isTimetabled = () => props.timetabledTimes?.includes(arrivalEpoch) ?? false;
            const isPast = () => isTimetabled() && isPastTimetable(arrivalEpoch, now());
            const formatted = () =>
              isPast() ? clock(arrivalEpoch) : formatCountdown(arrivalEpoch);

            return (
              <span
                class={cn(
                  "rounded-lg px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap tabular-nums transition-colors",
                  arrivalTimeTone(isNext(), isTimetabled()),
                )}
              >
                <Show when={isTimetabled()}>
                  <span class="sr-only">
                    {t(isPast() ? "Past its scheduled time" : "Scheduled")}{" "}
                  </span>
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

  return (
    <Show when={props.sailing} fallback={row()}>
      {(sailing) => (
        <div class="flex min-w-0 flex-col gap-0.5">
          {row()}
          <span
            class={cn(
              "text-[11px] font-semibold",
              sailing().state === "cancelled" ? "text-destructive" : "text-warning-400",
            )}
          >
            {t(SAILING_NOTES[sailing().state], {
              time: sailing().state === "boat-late" ? clock(props.times[0]!) : "",
            })}
            <Show when={sailing().state === "boat-late"}>
              {" "}
              {t("(due out {{time}})", { time: clock(sailing().scheduledTimes[0]!) })}
            </Show>
          </span>
        </div>
      )}
    </Show>
  );
}

/** Sets timetable times apart from live ones, the soonest of which stands out. */
export function arrivalTimeTone(isNext: boolean, isTimetabled: boolean): string {
  if (isTimetabled) return "border border-dashed border-muted-foreground/60 text-muted-foreground";
  return isNext
    ? "border border-live/40 bg-live/15 text-live-400"
    : "border border-border bg-accent text-white";
}

/** "Due" would promise a trip that only the timetable vouches for and whose time has gone. */
function isPastTimetable(time: number, now: number): boolean {
  return now - time > 60_000;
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

/** Whether a card lists timetable times, whose own note replaces "Only tracked departures appear". */
export const listsTimetable = (card: {
  readonly arrivals: readonly { readonly timetabledTimes?: readonly number[] }[];
}) => card.arrivals.some((row) => (row.timetabledTimes?.length ?? 0) > 0);

/** Tells riders what a dashed time means, wherever a card lists one. */
export function TimetabledTimesNote(props: {
  readonly rows: readonly {
    readonly timetabledTimes?: readonly number[];
    readonly omitsLater?: true;
  }[];
}) {
  const { t } = useI18n();
  const { now } = useLiveCountdown();
  return (
    <Show when={props.rows.some((row) => (row.timetabledTimes?.length ?? 0) > 0)}>
      <span class="text-[11px] text-muted-foreground">
        {t("Dashed times are scheduled, not tracked.")}
        <Show
          when={props.rows.some((row) =>
            row.timetabledTimes?.some((time) => isPastTimetable(time, now())),
          )}
        >
          {" "}
          {t("One shown as a clock time has passed: it may be late or already gone.")}
        </Show>
        <Show when={props.rows.some((row) => row.omitsLater)}>
          {" "}
          {t("Later departures may be missing. Check the operator's timetable.")}
        </Show>
      </span>
    </Show>
  );
}
