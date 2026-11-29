import { getAgencyById } from "~/agencies/browserRegistry";
import { agencyBadgeStyle } from "./nearbyHelpers";

export function AgencyBadge(props: { agencyId: string }) {
  const label = () =>
    getAgencyById(props.agencyId)?.manifest.shortName ?? props.agencyId.toUpperCase();
  const style = () => agencyBadgeStyle(props.agencyId);
  return (
    <span
      data-testid="agency-badge"
      class="inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide shadow-xs"
      style={style()}
    >
      {label()}
    </span>
  );
}
