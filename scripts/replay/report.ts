import { metrics, type Measures } from "./metrics";

export type ProfileTotals = Record<string, Measures>;

export function combine(into: Measures, add: Measures): void {
  for (const [key, value] of Object.entries(add)) {
    if (key.includes("max.")) into[key] = Math.max(into[key] ?? 0, value);
    else into[key] = (into[key] ?? 0) + value;
  }
}

export function finish(totals: ProfileTotals): ProfileTotals {
  const done: ProfileTotals = {};
  for (const metric of metrics) {
    const own = totals[metric.id] ?? {};
    done[metric.id] = { ...own, ...(metric.derive?.(own) ?? {}) };
  }
  return done;
}

const format = (value: number | undefined) => {
  if (value === undefined) return "0";
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
};

/** One table per metric, a row per profile. */
export function renderTables(
  results: Record<string, ProfileTotals>,
  sequences: Record<string, number>,
): string {
  const lines: string[] = [];
  for (const metric of metrics) {
    const shown = metric.columns.filter(
      ([key]) =>
        Object.values(results).some((profile) => (profile[metric.id]?.[key] ?? 0) !== 0) ||
        key.indexOf(".") < 0 ||
        key.startsWith("lost.unexplained") ||
        key.startsWith("late.unexplained"),
    );
    const header = ["profile", "sequences", ...shown.map(([, label]) => label)];
    const rows = Object.entries(results).map(([profile, totals]) => [
      profile,
      format(sequences[profile]),
      ...shown.map(([key]) => format(totals[metric.id]?.[key])),
    ]);
    const widths = header.map((cell, i) =>
      Math.max(cell.length, ...rows.map((row) => row[i]!.length)),
    );
    const row = (cells: string[]) =>
      cells
        .map((cell, i) => (i < 2 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)))
        .join("  ");
    lines.push(
      `\n${metric.title}`,
      row(header),
      widths.map((w) => "-".repeat(w)).join("  "),
      ...rows.map(row),
    );
  }
  return lines.join("\n");
}

/** How many differences head shows from main, per profile; all zero when both sides agree. */
export function differences(results: Record<string, ProfileTotals>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(results).map(([profile, totals]) => [
      profile,
      metrics.reduce((sum, metric) => sum + metric.delta(totals[metric.id] ?? {}), 0),
    ]),
  );
}
