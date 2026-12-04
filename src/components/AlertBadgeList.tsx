import { For } from "solid-js";
import { cn } from "~/lib/utils";
import { lineChipStyle } from "~/components/nearby/LineBadgeCircle";
import type { AlertBadge } from "~/domain/serviceAlerts";

/** The wrapping row of line and route chips heading an alert card. */
export function AlertBadgeList(props: {
  readonly badges: readonly AlertBadge[];
  readonly class?: string;
}) {
  return (
    <span class="flex min-w-0 flex-wrap items-center gap-1">
      <For each={props.badges}>
        {(badge) => (
          <span
            class={cn(
              "inline-flex rounded-md px-2 py-0.5 text-[11px] font-semibold",
              !badge.color && "bg-muted text-muted-foreground",
              props.class,
            )}
            style={lineChipStyle(badge.color)}
          >
            {badge.name}
          </span>
        )}
      </For>
    </span>
  );
}
