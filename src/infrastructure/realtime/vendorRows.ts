/**
 * Reads a vendor's rows one at a time, so an unreadable row costs only itself and marks the read
 * partial. Throws when a row failed and none was kept, or an outage would look like an empty fleet.
 */
export function readRows<Row, T>(
  rows: Iterable<Row>,
  read: (row: Row) => T | undefined,
): { items: T[]; partial: boolean } {
  const items: T[] = [];
  let failure: { readonly cause: unknown } | undefined;
  for (const row of rows) {
    try {
      const item = read(row);
      if (item !== undefined) items.push(item);
    } catch (cause) {
      failure ??= { cause };
    }
  }
  if (failure && items.length === 0) throw failure.cause;
  return { items, partial: failure !== undefined };
}

/** A heading is optional, so an unusable one is left out rather than failing its vehicle. */
export function readBearing(value: unknown): number | undefined {
  const degrees = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof degrees === "number" && degrees >= 0 && degrees <= 360 ? degrees : undefined;
}
