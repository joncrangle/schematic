import { createMemo, type Accessor } from "solid-js";
import { useQuery } from "@tanstack/solid-query";
import type { AgencyAlert } from "~/agencies/types";
import type { SeededShortName } from "~/domain/riderNames";
import { useSettledQueryData } from "~/hooks/useSettledQueryData";
import { queryClient } from "~/lib/queryClient";
import { fetchAllRoutesCatalogViaHttp, type RouteMeta } from "~/services/surface/SurfaceClient";

/** Seeded short names for alert chips of routes outside a notice's drawn lines. */
export function useSeededRouteNames(
  agencyId: Accessor<string | undefined>,
  alerts: Accessor<readonly AgencyAlert[] | undefined>,
): Accessor<SeededShortName> {
  const needed = createMemo(() =>
    Boolean(
      alerts()?.some((alert) =>
        alert.affectedRouteIds?.some((id) => !alert.affectedLineIds?.includes(id)),
      ),
    ),
  );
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
    const names = new Map(catalog()?.map((route) => [route.id, route.shortName]));
    return (routeId: string) => names.get(routeId) || undefined;
  });
}
