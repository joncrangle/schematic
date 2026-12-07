import type { AgencyAlert } from "~/agencies/types";

export function alertTargetRoutes(
  alert: Pick<AgencyAlert, "affectedLineIds" | "affectedRouteIds">,
): readonly string[] {
  return [...(alert.affectedLineIds ?? []), ...(alert.affectedRouteIds ?? [])];
}

/** Every line and route an alert names, on itself or on a selector. */
export function alertNamedRoutes(
  alert: Pick<AgencyAlert, "affectedLineIds" | "affectedRouteIds" | "targets">,
): readonly string[] {
  return [
    ...alertTargetRoutes(alert),
    ...(alert.targets ?? []).flatMap((target) => target.routeId ?? []),
  ];
}

/** The lines and routes a segment notice that names none runs along. */
export function unnamedSpanRoutes(
  // The map's alert shape carries a plain string kind.
  alert: Pick<
    AgencyAlert,
    "scope" | "affectedLineIds" | "affectedRouteIds" | "targets" | "copyStationScopes"
  > & { readonly kind: string },
): readonly string[] {
  if (alert.scope !== "segment" || alert.kind === "accessibility") return [];
  if (alertNamedRoutes(alert).length > 0) return [];
  return [
    ...new Set(
      (alert.copyStationScopes ?? []).flatMap((scope) =>
        scope.span ? (scope.routeIds ?? []) : [],
      ),
    ),
  ];
}

/** The lines a notice affects: those it names, or those its span runs along where it names none. */
export function alertRunLines(alert: Parameters<typeof unnamedSpanRoutes>[0]): readonly string[] {
  return [...(alert.affectedLineIds ?? []), ...unnamedSpanRoutes(alert)];
}
