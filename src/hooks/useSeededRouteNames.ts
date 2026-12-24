import { createMemo, type Accessor } from "solid-js";
import { useQuery } from "@tanstack/solid-query";
import { getAgencyById } from "~/agencies/browserRegistry";
import type { AgencyAlert } from "~/agencies/types";
import { riderRouteNumber, type SeededShortName } from "~/domain/riderNames";
import { useSettledQueryData } from "~/hooks/useSettledQueryData";
import { queryClient } from "~/lib/queryClient";
import { fetchAllRoutesCatalogViaHttp, type RouteMeta } from "~/services/surface/SurfaceClient";

/** Seeded short names for alert chips of routes and lines the map doesn't draw. */
export function useSeededRouteNames(
  agencyId: Accessor<string | undefined>,
  alerts: Accessor<readonly AgencyAlert[] | undefined>,
  drawnLines: Accessor<readonly { readonly id: string }[] | undefined>,
): Accessor<SeededShortName> {
  const needed = createMemo(() =>
    Boolean(
      alerts()?.some(
        (alert) =>
          alert.affectedRouteIds?.some((id) => !alert.affectedLineIds?.includes(id)) ||
          alert.affectedLineIds?.some((id) => !drawnLines()?.some((line) => line.id === id)),
      ),
    ),
  );
  return useRouteCatalogNames(agencyId, needed);
}

/** Seeded short names from the agency's route catalog, fetched once when first needed. */
export function useRouteCatalogNames(
  agencyId: Accessor<string | undefined>,
  needed: Accessor<boolean>,
): Accessor<SeededShortName> {
  const queryKey = () => ["routes-catalog", agencyId() ?? ""] as const;
  useQuery(
    () => ({
      queryKey: queryKey(),
      enabled: Boolean(agencyId()) && needed(),
      queryFn: () => fetchAllRoutesCatalogViaHttp(agencyId()!),
      staleTime: 1000 * 60 * 60,
    }),
    () => queryClient,
  );
  const catalog = useSettledQueryData<readonly RouteMeta[]>(queryKey);

  return createMemo(() => {
    const agency = getAgencyById(agencyId() ?? "")?.manifest;
    const names = new Map(
      catalog()?.map((route) => [route.id, riderRouteNumber(agency, route) || route.longName]),
    );
    return (routeId: string) => names.get(routeId) || undefined;
  });
}
