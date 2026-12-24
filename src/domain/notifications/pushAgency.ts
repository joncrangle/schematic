import type { AgencyManifest } from "~/agencies/types";
import { resolveServiceArea } from "~/i18n/agencyServiceArea";

export type PushAgency = Pick<
  AgencyManifest,
  "id" | "name" | "shortName" | "serviceArea" | "serviceAreaTranslations"
>;

const riderName = (agency: PushAgency) => agency.shortName ?? agency.name;
/** "The Bus" and "TheBus" read as one name. */
const comparable = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * The agency's short name, with its place when another agency the rider follows reads
 * the same. The first place listed is enough unless that one shares it too.
 */
export function pushAgencyName(
  agency: PushAgency,
  followed: readonly PushAgency[],
  locale: string,
): string {
  const name = riderName(agency);
  const namesakes = followed.filter(
    (other) => other.id !== agency.id && comparable(riderName(other)) === comparable(name),
  );
  if (namesakes.length === 0) return name;
  const area = resolveServiceArea(agency, locale);
  if (!area) return agency.name;
  const firstPlace = (value: string | undefined) => value?.split(",")[0]!.trim();
  const isShared = namesakes.some(
    (other) => firstPlace(resolveServiceArea(other, locale)) === firstPlace(area),
  );
  return `${name} (${isShared ? area : firstPlace(area)})`;
}
