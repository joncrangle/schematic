import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_EVALUATION_CRON,
  ALERT_TICK_MS,
  PUSH_REQUEST_TIMEOUT_MS,
  SLOW_ALERT_EVALUATION_CRON,
  TARGET_DEBT_START_LIMIT_MS,
} from "~/domain/notifications/cron";

describe("notification cron cadence", () => {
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
