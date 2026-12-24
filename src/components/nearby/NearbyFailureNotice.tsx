import { Show } from "solid-js";
import { getAgencyById } from "~/agencies/browserRegistry";
import type { NearbyFailure } from "~/hooks/useNearbyQueries";
import { useI18n } from "~/i18n/I18nContext";
import { cn } from "~/lib/utils";

/** More names than this no longer fit a short line on a phone. */
const MAX_NAMES = 2;

/**
 * Says what didn't load, in one line however many agencies failed, so a missing card never reads
 * as no service.
 */
export function NearbyFailureNotice(props: {
  readonly failure: NearbyFailure;
  /** Cards from before the failure are on screen. */
  readonly showsLastKnown: boolean;
  readonly onRetry: () => void;
}) {
  const { t, plural, formatList } = useI18n();
  const isConnection = () => props.failure.kind === "connection";
  const title = () => {
    if (props.failure.kind === "connection") return t("Connection issue");
    const { agencyIds, isPartial } = props.failure;
    const agencies =
      agencyIds.length > MAX_NAMES
        ? plural("Network count", agencyIds.length)
        : formatList(agencyIds.map((id) => getAgencyById(id)?.manifest.name ?? id));
    return isPartial
      ? t("Couldn't load some departures from {{agencies}}", { agencies })
      : t("Couldn't load {{agencies}}", { agencies });
  };
  const detail = () =>
    props.showsLastKnown
      ? t("Showing last known departures")
      : isConnection()
        ? t("Unable to load nearby transit data")
        : undefined;

  return (
    <div
      role="status"
      data-testid="nearby-failure"
      class={cn(
        "flex items-center gap-2.5 rounded-xl border p-2.5 text-xs",
        isConnection()
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : "border-warning/30 bg-warning/10 text-warning-400",
      )}
    >
      <span class="shrink-0 text-base" aria-hidden="true">
        📡
      </span>
      <div class="min-w-0 flex-1">
        <div class="font-semibold">{title()}</div>
        <Show when={detail()}>{(text) => <div class="text-[11px] opacity-80">{text()}</div>}</Show>
      </div>
      <button
        type="button"
        onClick={() => props.onRetry()}
        class={cn(
          "shrink-0 cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors",
          isConnection()
            ? "border-destructive/30 bg-destructive/15 hover:bg-destructive/25"
            : "border-warning/30 bg-warning/15 hover:bg-warning/25",
        )}
      >
        {t("Retry")}
      </button>
    </div>
  );
}
