import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_EVALUATION_CRON,
  ALERT_TICK_MS,
  isSlowTick,
  PUSH_REQUEST_TIMEOUT_MS,
  SLOW_ALERT_EVALUATION_CRON,
  SLOW_ALERT_TICK_MS,
  TARGET_DEBT_START_LIMIT_MS,
} from "~/domain/notifications/cron";

const at = (time: string) => Date.parse(`2026-10-14T${time}Z`);

describe("notification cron cadence", () => {
  it("ties the tick lengths to the crons the code names", () => {
    expect(ALERT_EVALUATION_CRON).toBe("* * * * *");
    expect(ALERT_TICK_MS).toBe(60_000);
    expect(SLOW_ALERT_EVALUATION_CRON).toBe("*/15 * * * *");
    expect(SLOW_ALERT_TICK_MS).toBe(15 * 60_000);
  });

  it("calls a minute shared where the slow cron fires", () => {
    expect(
      ["12:00:00", "12:00:59", "12:14:59", "12:15:00", "12:30:00", "12:44:59", "12:45:00"].map(
        (time) => isSlowTick(at(time)),
      ),
    ).toEqual([true, true, false, true, true, false, true]);
  });

  it("deploys exactly the crons the code names", () => {
    const sample = readFileSync("wrangler.sample.jsonc", "utf8");
    expect(sample).toContain(
      `"crons": ["${ALERT_EVALUATION_CRON}", "${SLOW_ALERT_EVALUATION_CRON}"]`,
    );
  });

  it("ends the last deferred send, and its writes, before the next tick", () => {
    expect(TARGET_DEBT_START_LIMIT_MS + PUSH_REQUEST_TIMEOUT_MS).toBeLessThan(ALERT_TICK_MS);
  });
});
