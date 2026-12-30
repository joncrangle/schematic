import type { D1DatabaseBinding } from "./RuntimeBindings";
import { ensureSurfaceSchema } from "./surfaceStore/schema";

export const DAY_MS = 24 * 60 * 60_000;

/** A feed that refuses a token its host's other feeds may still accept. */
export interface FeedRefusal {
  /** Refusals in a row, across every isolate. */
  readonly count: number;
  /** When this run of refusals began. Absent on a record from an earlier release. */
  readonly since?: number;
  /** No caller reads the feed again before this. */
  readonly retryAt: number;
  /** Whether it refused a token just renewed for it, so another login would not help. */
  readonly renewedInVain: boolean;
  /** Whether the host then called that new token invalid, and not merely refused the request. */
  readonly calledInvalid: boolean;
}

/** The one stored login of a feed host. Its token is sealed by the caller and never read here. */
export interface FeedLogin {
  readonly token: string | null;
  /** When each login of the last day was started, by any caller, oldest first. */
  readonly logins: readonly number[];
  /** No caller may log in again before this. */
  readonly nextLoginAt: number;
  /** By feed URL. */
  readonly refusals: Readonly<Record<string, FeedRefusal>>;
  /** When each feed was last recorded to accept a token, by its URL. */
  readonly accepted: Readonly<Record<string, number>>;
}

export interface FailureBackoff {
  readonly firstMs: number;
  readonly maxMs: number;
}

/** Doubles from `firstMs` with every failure in a row. */
export const backoffMs = (failures: number, { firstMs, maxMs }: FailureBackoff): number =>
  Math.min(maxMs, firstMs * 2 ** Math.min(failures - 1, 20));

/**
 * When to log in again after a failure. The first tries follow quickly. Once three quarters of
 * the day's logins are gone the rest are spread evenly until the oldest one stops counting, so an
 * outage never leaves the whole night without a try. A new outage still gets its first retry quickly.
 */
export function nextLoginAfterFailure(
  now: number,
  failures: number,
  logins: readonly number[],
  { maxLoginsPerDay, ...backoff }: FailureBackoff & { readonly maxLoginsPerDay: number },
): number {
  const soon = now + backoffMs(failures, backoff);
  const counted = logins.filter((at) => at > now - DAY_MS);
  const left = maxLoginsPerDay - counted.length;
  const isFirst = failures === 1 && left > 1;
  if (isFirst || left * 4 > maxLoginsPerDay || counted.length === 0) return soon;
  const freed = Math.min(...counted) + DAY_MS;
  return Math.max(soon, now + Math.ceil((freed - now) / (Math.max(left, 0) + 1)));
}

const feedPath = (feedUrl: string) => `$.${JSON.stringify(feedUrl)}`;

export interface FeedLoginStore {
  readonly read: (loginUrl: string) => Promise<FeedLogin | undefined>;
  /**
   * Whether this caller, alone among all of them, may log in now to replace `token`. Every login
   * claimed counts towards the limit, however it ends.
   */
  readonly claim: (
    loginUrl: string,
    claim: {
      readonly token: string | null;
      readonly now: number;
      /** How long others wait for this caller before one of them may try instead. */
      readonly holdMs: number;
      readonly maxLoginsPerDay: number;
    },
  ) => Promise<boolean>;
  readonly save: (loginUrl: string, token: string, nextLoginAt: number) => Promise<void>;
  /** Records a failed login and returns when the next may start. */
  readonly fail: (
    loginUrl: string,
    now: number,
    limits: FailureBackoff & { readonly maxLoginsPerDay: number },
  ) => Promise<number>;
  /** Backs one feed off for every caller. A refusal already backed off isn't counted again. */
  readonly refuse: (
    loginUrl: string,
    feedUrl: string,
    now: number,
    refusal: FeedRefusal,
  ) => Promise<void>;
  /** Records that a feed accepts the token, which ends its refusal. */
  readonly accept: (loginUrl: string, feedUrl: string, now: number) => Promise<void>;
}

/** Feed logins in the shared transit database, which every isolate and data centre reads alike. */
export function makeD1FeedLogins(db: D1DatabaseBinding): FeedLoginStore {
  return {
    read: async (loginUrl) => {
      await ensureSurfaceSchema(db);
      const row = await db
        .prepare(
          "SELECT token, next_login_at, refusals, accepted, logins FROM feed_logins WHERE login_url = ?",
        )
        .bind(loginUrl)
        .first<{
          token: string | null;
          next_login_at: number;
          refusals: string;
          accepted: string;
          logins: string;
        }>();
      return row
        ? {
            token: row.token,
            logins: JSON.parse(row.logins) as number[],
            nextLoginAt: Number(row.next_login_at),
            refusals: JSON.parse(row.refusals) as FeedLogin["refusals"],
            accepted: JSON.parse(row.accepted) as FeedLogin["accepted"],
          }
        : undefined;
    },
    claim: async (loginUrl, { token, now, holdMs, maxLoginsPerDay }) => {
      if (maxLoginsPerDay < 1) return false;
      await ensureSurfaceSchema(db);
      // One statement, so two callers can't both pass its conditions.
      const row = await db
        .prepare(
          `INSERT INTO feed_logins (login_url, next_login_at, logins) VALUES (?, ?, json_array(?))
           ON CONFLICT (login_url) DO UPDATE SET next_login_at = excluded.next_login_at, logins = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(feed_logins.logins) WHERE value > ? UNION ALL SELECT ?))
           WHERE feed_logins.next_login_at <= ? AND feed_logins.token IS ? AND (SELECT COUNT(*) FROM json_each(feed_logins.logins) WHERE value > ?) < ?
           RETURNING login_url`,
        )
        .bind(
          loginUrl,
          now + holdMs,
          now,
          now - DAY_MS,
          now,
          now,
          token,
          now - DAY_MS,
          maxLoginsPerDay,
        )
        .first();
      return row !== null;
    },
    save: async (loginUrl, token, nextLoginAt) => {
      await db
        .prepare(
          "UPDATE feed_logins SET token = ?, next_login_at = ?, failures = 0 WHERE login_url = ?",
        )
        .bind(token, nextLoginAt, loginUrl)
        .run();
    },
    fail: async (loginUrl, now, limits) => {
      // Only the caller holding the claim gets here, so nothing changes between the statements.
      const row = await db
        .prepare(
          "UPDATE feed_logins SET failures = failures + 1 WHERE login_url = ? RETURNING failures, logins",
        )
        .bind(loginUrl)
        .first<{ failures: number; logins: string }>();
      if (!row) return now + limits.maxMs;
      const next = nextLoginAfterFailure(
        now,
        Number(row.failures),
        JSON.parse(row.logins) as number[],
        limits,
      );
      await db
        .prepare("UPDATE feed_logins SET next_login_at = ? WHERE login_url = ?")
        .bind(next, loginUrl)
        .run();
      return next;
    },
    refuse: async (loginUrl, feedUrl, now, refusal) => {
      const path = feedPath(feedUrl);
      await db
        .prepare(
          `UPDATE feed_logins SET refusals = json_set(refusals, ?, json(?))
           WHERE login_url = ? AND (COALESCE(json_extract(refusals, ?), 0) <= ? OR ? > COALESCE(json_extract(refusals, ?), 0))`,
        )
        .bind(
          path,
          JSON.stringify(refusal),
          loginUrl,
          `${path}.retryAt`,
          now,
          Number(refusal.renewedInVain),
          `${path}.renewedInVain`,
        )
        .run();
    },
    accept: async (loginUrl, feedUrl, now) => {
      const path = feedPath(feedUrl);
      await db
        .prepare(
          "UPDATE feed_logins SET refusals = json_remove(refusals, ?), accepted = json_set(accepted, ?, ?) WHERE login_url = ?",
        )
        .bind(path, path, now, loginUrl)
        .run();
    },
  };
}
