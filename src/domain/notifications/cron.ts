/** The cron expression that evaluates active alerts and sends Web Push. */
export const ALERT_EVALUATION_CRON = "* * * * *";

/**
 * The cron expression that evaluates slow-moving alert sources (`web` boards,
 * `rss` feeds). Content there changes on hours/days timescales, so polling it
 * every minute burns subrequests without new information. Both expressions are
 * code-owned; wrangler.jsonc mirrors them for deployment.
 */
export const SLOW_ALERT_EVALUATION_CRON = "*/15 * * * *";

/**
 * How long one run owns notification evaluation. A run that dies keeps later ticks
 * waiting this long.
 */
export const EVALUATION_LEASE_MS = 5 * 60_000;

/**
 * A run starts no send after this long. The remainder covers the last push, which
 * times out after ten seconds, and the ledger writes that follow it.
 */
export const EVALUATION_RUN_DEADLINE_MS = EVALUATION_LEASE_MS - 60_000;

/**
 * A run starts no deferred station-title work this long after its tick, so it ends before
 * the next one: ticks are a minute apart, the last push times out after ten seconds, and
 * five more cover the ledger writes that follow it.
 */
export const TITLE_WORK_START_LIMIT_MS = 60_000 - 10_000 - 5_000;
