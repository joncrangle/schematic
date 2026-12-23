import { type UsageCredentials, readAccountUsage } from "./lib/remote-seed-store";

/** Workers Paid monthly allowances: https://developers.cloudflare.com/workers/platform/pricing/ */
export const WORKERS_PAID_INCLUDED = {
  cpuMs: 30_000_000,
  requests: 10_000_000,
  d1RowsWritten: 50_000_000,
  d1RowsRead: 25_000_000_000,
} as const;

const WARN_FRACTION = 0.8;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const WORKERS = { dataset: "workersInvocationsAdaptive", time: "datetime" } as const;
const D1 = { dataset: "d1AnalyticsAdaptiveGroups", time: "datetimeHour" } as const;
const METRICS = [
  {
    ...WORKERS,
    label: "Workers CPU ms",
    field: "cpuTimeUs",
    perUnit: 1000,
    included: WORKERS_PAID_INCLUDED.cpuMs,
  },
  {
    // Cloudflare also bills cache hits and static files, which never reach the Worker.
    ...WORKERS,
    label: "Workers requests (without cache hits and static files)",
    field: "requests",
    perUnit: 1,
    included: WORKERS_PAID_INCLUDED.requests,
  },
  {
    ...D1,
    label: "D1 rows written",
    field: "rowsWritten",
    perUnit: 1,
    included: WORKERS_PAID_INCLUDED.d1RowsWritten,
  },
  {
    ...D1,
    label: "D1 rows read",
    field: "rowsRead",
    perUnit: 1,
    included: WORKERS_PAID_INCLUDED.d1RowsRead,
  },
] as const;

export interface UsageReport {
  readonly lines: readonly string[];
  readonly needsAttention: boolean;
}

/** Account-wide usage against the plan. A metric that cannot be read is UNREAD, never zero. */
export async function checkCloudflareUsage(options: UsageCredentials): Promise<UsageReport> {
  const now = options.now ?? Date.now();
  const date = new Date(now);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth());
  const monthEnd = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1);
  // D1 counts by the hour, so the last day is the 24 whole hours before this one.
  const hour = Math.floor(now / HOUR) * HOUR;
  const iso = (time: number) => new Date(time).toISOString();
  const count = (value: number) => Math.round(value).toLocaleString("en-US");

  const results = await Promise.all(
    METRICS.map(async (metric) => {
      const read = () =>
        readAccountUsage(options, metric, {
          day: { [`${metric.time}_geq`]: iso(hour - DAY), [`${metric.time}_lt`]: iso(hour) },
          month: { [`${metric.time}_geq`]: iso(monthStart), [`${metric.time}_leq`]: iso(now) },
        });
      try {
        const usage = await read().catch(read);
        const day = usage.day / metric.perUnit;
        const month = usage.month / metric.perUnit;
        // The last day's rate shows new load at once; a month's average would hide it.
        const projected = month + (day * (monthEnd - now)) / DAY;
        const percent = (value: number) => `${((value / metric.included) * 100).toFixed(1)}%`;
        const over = projected > metric.included * WARN_FRACTION;
        return {
          over,
          line:
            `${over ? "ERROR: " : ""}${metric.label}: ${count(day)} last 24 hours, ` +
            `${count(month)} month to date (${percent(month)}), ` +
            `${count(projected)} projected month (${percent(projected)} of ${count(metric.included)} included)`,
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown error";
        return { over: true, line: `ERROR: ${metric.label}: UNREAD, ${reason}` };
      }
    }),
  );
  return {
    lines: results.map(({ line }) => line),
    needsAttention: results.some(({ over }) => over),
  };
}

if (import.meta.main) {
  const report = await checkCloudflareUsage({
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  });
  console.log(report.lines.join("\n"));
  process.exit(report.needsAttention ? 1 : 0);
}
