import { createMemo, For, Show } from "solid-js";
import { cn } from "~/lib/utils";
import { getAgencyById } from "~/agencies/browserRegistry";
import { resolveLocalizedAttribution } from "~/agencies/types";
import { useI18n } from "~/i18n/I18nContext";

export interface LiveDataCreditProps {
  /** Agencies whose live data is on this surface. */
  readonly agencyIds: readonly (string | undefined)[];
  readonly class?: string;
}

/**
 * The acknowledgement a data source requires beside its live times. Agencies
 * sharing one source share a line, which names them when others are shown too.
 */
export function LiveDataCredit(props: LiveDataCreditProps) {
  const { displayLocale } = useI18n();
  const credits = createMemo(() => {
    const ids = [...new Set(props.agencyIds)].filter((id) => id !== undefined);
    const byCredit = new Map<string, { text: string; url: string; names: string[] }>();
    for (const id of ids) {
      const manifest = getAgencyById(id)?.manifest;
      if (!manifest) continue;
      const credit = resolveLocalizedAttribution(manifest.attribution, displayLocale()).liveCredit;
      if (!credit) continue;
      const key = JSON.stringify([credit.text, credit.url]);
      const line = byCredit.get(key) ?? { ...credit, names: [] };
      line.names.push(manifest.shortName ?? manifest.name);
      byCredit.set(key, line);
    }
    return [...byCredit.values()].map(({ text, url, names }) => ({
      text,
      url,
      label: names.length < ids.length ? names.join(", ") : undefined,
    }));
  });

  return (
    <Show when={credits().length > 0}>
      <div
        data-testid="live-data-credit"
        class={cn("text-[10px] leading-4 text-muted-foreground", props.class)}
      >
        <For each={credits()}>
          {(credit) => (
            <p>
              <Show when={credit.label}>{(label) => <>{label()} · </>}</Show>
              <a
                href={credit.url}
                target="_blank"
                rel="noopener noreferrer"
                class="rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info"
              >
                {credit.text}
              </a>
            </p>
          )}
        </For>
      </div>
    </Show>
  );
}
