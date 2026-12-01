/** Whether a trip some entry names has a route in none of its entries. */
export function hasUnroutedTrip(
  entries: readonly { readonly tripId?: string | null; readonly routeId?: string | null }[],
): boolean {
  const routed = new Set(
    entries.flatMap((entry) => (entry.routeId?.trim() ? [entry.tripId?.trim()] : [])),
  );
  return entries.some((entry) => entry.tripId?.trim() && !routed.has(entry.tripId.trim()));
}
