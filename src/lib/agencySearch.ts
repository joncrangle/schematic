import type { BrowserAgency } from "~/agencies/types";

export function normalizeAgencySearch(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** What a rider can find an agency by: its name, its id, and where it runs in any language. */
export function agencySearchKeys({ manifest }: BrowserAgency): string[] {
  return [
    manifest.name,
    manifest.id,
    manifest.serviceArea ?? "",
    ...Object.values(manifest.serviceAreaTranslations ?? {}),
  ].map(normalizeAgencySearch);
}
