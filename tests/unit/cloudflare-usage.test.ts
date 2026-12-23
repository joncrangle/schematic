import { expect, it } from "vitest";
import { checkCloudflareUsage } from "../../scripts/check-cloudflare-usage";

type Usage = Record<string, { day: number; month: number }>;

/** Answers each metric's query, and refuses a metric the case leaves out. */
const check = (usage: Usage) =>
  checkCloudflareUsage({
    apiToken: "token",
    accountId: "0123456789abcdef0123456789abcdef",
    // Ten days of December are left.
    now: Date.parse("2026-12-22T00:00:00Z"),
    fetch: (async (_url: string, init: RequestInit) => {
      const { query } = JSON.parse(String(init.body)) as { query: string };
      const [field, totals] = Object.entries(usage).find(([name]) => query.includes(name)) ?? [];
      if (!field || !totals)
        return Response.json({
          data: null,
          errors: [{ message: "account 0123456789abcdef0123456789abcdef is not authorized" }],
        });
      const rows = (value: number) => [{ sum: { [field]: value } }];
      return Response.json({
        data: { viewer: { accounts: [{ day: rows(totals.day), month: rows(totals.month) }] } },
      });
    }) as unknown as typeof globalThis.fetch,
  });

const quiet: Usage = {
  cpuTimeUs: { day: 100_000_000, month: 2_000_000_000 },
  requests: { day: 10_000, month: 200_000 },
  rowsWritten: { day: 1_000_000, month: 30_000_000 },
  rowsRead: { day: 1_000_000, month: 20_000_000 },
};

it("projects the month from the last day's rate, in the plan's units", async () => {
  const report = await check(quiet);

  // Exactly 80% of the D1 write allowance is still inside the guard.
  expect(report.needsAttention).toBe(false);
  expect(report.lines[0]).toBe(
    "Workers CPU ms: 100,000 last 24 hours, 2,000,000 month to date (6.7%), 3,000,000 projected month (10.0% of 30,000,000 included)",
  );
  expect(report.lines[2]).toContain("40,000,000 projected month (80.0% of 50,000,000 included)");
});

it("asks for attention when one projection passes 80%", async () => {
  const report = await check({ ...quiet, rowsWritten: { day: 1_100_000, month: 30_000_000 } });

  expect(report.needsAttention).toBe(true);
  expect(report.lines.filter((line) => line.startsWith("ERROR"))).toEqual([
    expect.stringContaining("D1 rows written"),
  ]);
});

it("reports a metric it cannot read as unread, beside the ones it can", async () => {
  const { cpuTimeUs: _refused, ...rest } = quiet;
  const report = await check({ ...rest, rowsRead: { day: 0, month: 0 } });

  expect(report.needsAttention).toBe(true);
  expect(report.lines[0]).toMatch(/^ERROR: Workers CPU ms: UNREAD, .*not authorized$/);
  expect(report.lines[0]).not.toContain("0123456789abcdef");
  expect(report.lines[1]).toContain("10,000 last 24 hours");
  expect(report.lines[3]).toMatch(/^ERROR: D1 rows read: UNREAD/);
});
