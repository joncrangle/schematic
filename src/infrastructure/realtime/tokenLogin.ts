import type { FeedAuth } from "~/agencies/types";
import { isFeedSecretName } from "~/infrastructure/env/feedSecretName";
import { logger } from "~/infrastructure/logging/logger";
import {
  backoffMs,
  DAY_MS,
  type FeedLogin,
  type FeedLoginStore,
  type FeedRefusal,
  nextLoginAfterFailure,
} from "~/infrastructure/storage/feedLogins";

export type TokenLoginAuth = Extract<FeedAuth, { type: "token_login" }>;

export interface TokenLoginOptions {
  readonly fetch: typeof fetch;
  readonly getSecret?: (name: string) => string | undefined;
  /** Resolved on first use. A store that can't be reached means no login, never an uncounted one. */
  readonly logins: () => Promise<FeedLoginStore>;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}

const LOGIN_TIMEOUT_MS = 6_000;
/** Longer than a login can take, so a caller that dies holding the claim is replaced once. */
const LOGIN_HOLD_MS = 60_000;
/** A new token refused at once says the login isn't the problem. */
const RELOGIN_INTERVAL_MS = 10 * 60_000;
const FAILURE_BACKOFF = { firstMs: 10 * 60_000, maxMs: 4 * 60 * 60_000 };
/** For a host that refuses even a new token, so it is likely down. */
const OUTAGE_BACKOFF = { firstMs: 20 * 60_000, maxMs: 4 * 60 * 60_000 };
/**
 * A 403 that doesn't call the token invalid usually means the host is down, where a login is wasted.
 * It still logs in after this, in case the host reports an expired token that way.
 */
const FORBIDDEN_HOLD_MS = 30 * 60_000;
/** For a feed that refuses a token other feeds accept. Riders wait this long once it recovers. */
const REFUSAL_BACKOFF = { firstMs: 30_000, maxMs: 5 * 60_000 };
/** How long one feed accepting a token vouches for it when another refuses. */
const VOUCH_MS = 60_000;
/** The same across isolates, for a feed that refuses even a new token. Recorded twice as often. */
const SHARED_VOUCH_MS = 10 * 60_000;
const MAX_TOKENS_PER_REQUEST = 3;
const WAIT_STEP_MS = 400;
const WAIT_STEPS = 10;
const MAX_REFUSAL_BYTES = 4_096;

interface HeldToken {
  readonly sealed: string;
  readonly token: string;
}

/** What this isolate knows of one login. */
interface LoginMemo {
  held?: HeldToken;
  /** Until when nobody may log in. A held token stays in use. */
  loginBlockedUntil: number;
  /** When each feed last accepted or refused the held token. */
  readonly acceptedAt: Map<string, number>;
  readonly refusedAt: Map<string, number>;
  /** Until when each feed is left alone. The others keep reading. */
  readonly pausedUntil: Map<string, number>;
  /** Backed-off feeds, as stored for every isolate. */
  refusals: Record<string, FeedRefusal>;
  /** When each feed was last recorded to accept a token, for every isolate. */
  accepted: Record<string, number>;
}

const memos = new WeakMap<TokenLoginOptions["logins"], Map<string, LoginMemo>>();

function memoFor(logins: TokenLoginOptions["logins"], loginUrl: string): LoginMemo {
  let entries = memos.get(logins);
  if (!entries) memos.set(logins, (entries = new Map()));
  let memo = entries.get(loginUrl);
  if (!memo)
    entries.set(
      loginUrl,
      (memo = {
        loginBlockedUntil: 0,
        acceptedAt: new Map(),
        refusedAt: new Map(),
        pausedUntil: new Map(),
        refusals: {},
        accepted: {},
      }),
    );
  return memo;
}

function hold(memo: LoginMemo, token: HeldToken): void {
  memo.held = token;
  memo.acceptedAt.clear();
  memo.refusedAt.clear();
  // A feed paused over the earlier token may read again. One that refuses every token may not.
  for (const feed of memo.pausedUntil.keys())
    if (!memo.refusals[feed]?.renewedInVain) memo.pausedUntil.delete(feed);
}

/** Whether another feed has just accepted the held token, and none but `feed` refused it since. */
function othersAccept(memo: LoginMemo, feed: string, now: number): boolean {
  const latest = (times: ReadonlyMap<string, number>) =>
    Math.max(0, ...[...times].flatMap(([other, at]) => (other === feed ? [] : [at])));
  const accepted = latest(memo.acceptedAt);
  if (accepted > now - VOUCH_MS && accepted > latest(memo.refusedAt)) return true;
  // An expired token is replaced at once, so what other isolates saw counts only later.
  return (
    memo.refusals[feed]?.renewedInVain === true &&
    Object.entries(memo.accepted).some(
      ([other, at]) => other !== feed && at > now - SHARED_VOUCH_MS && !memo.refusals[other],
    )
  );
}

/** Only a holder of the password can open a stored token, so a copied database reveals none. */
async function sealingKey(password: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`feed-login\u0000${password}`),
  );
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealToken(token: string, password: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(password),
    new TextEncoder().encode(token),
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(body)));
}

/** Undefined for a token sealed under an earlier password. */
async function openToken(sealed: string, password: string): Promise<string | undefined> {
  try {
    const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0));
    const body = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) },
      await sealingKey(password),
      bytes.slice(12),
    );
    return new TextDecoder().decode(body);
  } catch {
    return undefined;
  }
}

/** How a host refuses a token: by calling it invalid, or with a bare HTTP 401 or 403. */
type Refusal = "invalid" | "denied" | "forbidden";

/** Some hosts refuse a token with HTTP 500 or 200 and say why only in a JSON body. */
async function refusalOf(response: Response): Promise<Refusal | undefined> {
  const denied =
    response.status === 401 ? "denied" : response.status === 403 ? "forbidden" : undefined;
  if (!response.headers.get("Content-Type")?.includes("json")) return denied;
  const length = Number(response.headers.get("Content-Length") ?? 0);
  if (length > MAX_REFUSAL_BYTES) return denied;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  return text.length <= MAX_REFUSAL_BYTES && /\b(?:invalid|expired)\s+token\b/iu.test(text)
    ? "invalid"
    : denied;
}

const urlKey = (url: URL) => `${url.origin}${url.pathname}`;

/**
 * Sends feeds declaring `token_login` as a form POST carrying a temporary token, and passes every
 * other request through. Callers and shared polls above it see a plain GET of the declared URL, so
 * no cache key, URL or log line can hold the token.
 */
export function createTokenLoginFetch(
  feeds: readonly { readonly url: string; readonly auth?: FeedAuth | undefined }[],
  options: TokenLoginOptions,
): typeof fetch {
  const auths = new Map<string, TokenLoginAuth>();
  for (const { url, auth } of feeds)
    if (auth?.type === "token_login") auths.set(urlKey(new URL(url)), auth);
  if (auths.size === 0) return options.fetch;

  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const logIn = async (auth: TokenLoginAuth, username: string, password: string) => {
    const form = new FormData();
    form.set("username", username);
    form.set("password", password);
    try {
      const response = await options.fetch(auth.loginUrl, {
        method: "POST",
        body: form,
        // A followed redirect could carry the password to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
      });
      const answer = (await response.json()) as Record<string, unknown> | null;
      const token = answer?.[auth.responseTokenField];
      return response.ok && typeof token === "string" && token.trim() ? token.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const learn = (memo: LoginMemo, stored: FeedLogin | undefined) => {
    memo.refusals = { ...stored?.refusals };
    memo.accepted = { ...stored?.accepted };
    for (const [feed, { retryAt }] of Object.entries(memo.refusals))
      if (retryAt > now()) memo.pausedUntil.set(feed, retryAt);
  };

  /**
   * Leaves one feed alone for a while, in every isolate. The token stays in use for the others.
   * When none accepts it the host may be down, so the feed is asked again every minute.
   */
  const backOff = async (
    auth: TokenLoginAuth,
    feed: string,
    memo: LoginMemo,
    /** How it refused a token just renewed for it. */
    inVain?: Refusal,
  ) => {
    const earlier = memo.refusals[feed];
    const count = othersAccept(memo, feed, now()) ? (earlier?.count ?? 0) + 1 : 0;
    const refusal = {
      count,
      since: earlier?.since ?? now(),
      retryAt: now() + (count > 0 ? backoffMs(count, REFUSAL_BACKOFF) : LOGIN_HOLD_MS),
      renewedInVain: inVain !== undefined || (earlier?.renewedInVain ?? false),
      calledInvalid: inVain ? inVain === "invalid" : (earlier?.calledInvalid ?? false),
    };
    memo.refusals[feed] = refusal;
    memo.pausedUntil.set(feed, refusal.retryAt);
    logger.warn("A feed refuses the token of its login; leaving that feed alone", {
      feed: new URL(feed).pathname,
      retryAt: new Date(refusal.retryAt).toISOString(),
    });
    await (await options.logins()).refuse(auth.loginUrl, feed, now(), refusal);
  };

  /**
   * A token for `feed`. Given the token it refused, finds the one that replaced it, logs in when
   * that could help, or backs the feed off.
   */
  const currentToken = async (
    auth: TokenLoginAuth,
    feed: string,
    memo: LoginMemo,
    refused?: HeldToken & { readonly as: Refusal },
  ): Promise<(HeldToken & { readonly renewed?: true }) | undefined> => {
    const username = isFeedSecretName(auth.usernameSecretName)
      ? options.getSecret?.(auth.usernameSecretName)
      : undefined;
    const password = isFeedSecretName(auth.secretName)
      ? options.getSecret?.(auth.secretName)
      : undefined;
    if (!username || !password) return undefined;
    const { loginUrl } = auth;
    const store = await options.logins();
    const open = async (sealed: string | null | undefined) => {
      if (!sealed || sealed === refused?.sealed) return undefined;
      const token = await openToken(sealed, password);
      if (!token || token === refused?.token) return undefined;
      const found = { sealed, token };
      hold(memo, found);
      return found;
    };

    const stored = await store.read(loginUrl);
    learn(memo, stored);
    const shared = await open(stored?.token);
    if (shared) return shared;
    if (refused) {
      if (now() < (memo.pausedUntil.get(feed) ?? 0)) return undefined;
      const { maxLoginsPerDay } = auth;
      const logins = stored?.logins ?? [];
      const latest = logins.at(-1) ?? 0;
      const earlier = memo.refusals[feed];
      const isUnexplained = refused.as !== "invalid";
      const lastAccepted = Math.max(0, ...Object.values(memo.accepted));
      // What the last login didn't open for one feed it won't for another, unless one took it.
      const isShared = isUnexplained || lastAccepted <= latest;
      const failed = (isShared ? Object.values(memo.refusals) : earlier ? [earlier] : []).filter(
        ({ renewedInVain }) => renewedInVain,
      );
      // A new token that didn't help counts as a failed login, so the day's logins last. A host
      // that refused every request and now calls the token invalid is back, so a login helps.
      const isBack = !isUnexplained && !failed.some(({ calledInvalid }) => calledInvalid);
      const counted = logins.filter((at) => at > now() - DAY_MS);
      // The day's last login waits for a host that is back, or an outage could spend it in vain.
      const isLast = isUnexplained && counted.length >= maxLoginsPerDay - 1;
      const inVain = Math.max(1, logins.filter((at) => at > lastAccepted).length);
      const nextLoginAt = Math.max(
        (failed.length > 0 && !isBack) || isLast
          ? nextLoginAfterFailure(latest, inVain, logins, { ...OUTAGE_BACKOFF, maxLoginsPerDay })
          : latest + RELOGIN_INTERVAL_MS,
        refused.as === "forbidden" ? (earlier?.since ?? now()) + FORBIDDEN_HOLD_MS : 0,
      );
      if (othersAccept(memo, feed, now()) || now() < nextLoginAt) {
        await backOff(auth, feed, memo);
        return undefined;
      }
    }
    const claimed =
      now() >= (stored?.nextLoginAt ?? 0) &&
      (await store.claim(loginUrl, {
        token: stored?.token ?? null,
        now: now(),
        holdMs: LOGIN_HOLD_MS,
        maxLoginsPerDay: auth.maxLoginsPerDay,
      }));
    if (claimed) {
      const token = await logIn(auth, username, password);
      if (!token) {
        const { maxLoginsPerDay } = auth;
        const until = await store.fail(loginUrl, now(), { ...FAILURE_BACKOFF, maxLoginsPerDay });
        memo.loginBlockedUntil = until;
        logger.warn("Feed login failed; no new token until the next try", {
          host: new URL(loginUrl).host,
          retryAt: new Date(until).toISOString(),
        });
        return undefined;
      }
      const fresh = { sealed: await sealToken(token, password), token };
      hold(memo, fresh);
      await store.save(loginUrl, fresh.sealed, now() + RELOGIN_INTERVAL_MS);
      logger.info("Feed login renewed", { host: new URL(loginUrl).host });
      return { ...fresh, renewed: true };
    }
    // Another caller may be logging in right now.
    for (let step = 0; step < WAIT_STEPS; step += 1) {
      const latest = await store.read(loginUrl);
      const renewed = await open(latest?.token);
      if (renewed) return { ...renewed, renewed: true };
      if (!latest || now() - (latest.logins.at(-1) ?? 0) > LOGIN_TIMEOUT_MS) {
        // Past the day's limit nothing says when a login opens, so ask again after a pause.
        memo.loginBlockedUntil = Math.max(latest?.nextLoginAt ?? 0, now() + LOGIN_HOLD_MS);
        logger.warn("Feed login is on hold after a failure or at its daily limit", {
          host: new URL(loginUrl).host,
        });
        return undefined;
      }
      await wait(WAIT_STEP_MS);
    }
    return undefined;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const feed = urlKey(url);
    const auth = auths.get(feed);
    if (!auth) return options.fetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
    headers.delete("Content-Type");
    const send = async ({ token }: HeldToken) => {
      const form = new FormData();
      form.set(auth.tokenField, token);
      return options.fetch(url.href, {
        ...init,
        method: "POST",
        headers,
        body: form,
        redirect: "manual",
      });
    };
    const memo = memoFor(options.logins, auth.loginUrl);
    const unavailable = () => new Response(null, { status: 401, statusText: "No feed token" });
    const isPaused = () => now() < (memo.pausedUntil.get(feed) ?? 0);

    if (isPaused()) return unavailable();
    let token: (HeldToken & { readonly renewed?: true }) | undefined = memo.held;
    if (!token) {
      if (now() < memo.loginBlockedUntil) return unavailable();
      token = await currentToken(auth, feed, memo);
      // The stored login may say this feed is backed off.
      if (!token || isPaused()) return unavailable();
    }
    let response = await send(token);
    for (let sent = 1; ; sent += 1) {
      const refusal = await refusalOf(response);
      if (!refusal) break;
      await response.body?.cancel().catch(() => {});
      if (token.renewed) {
        await backOff(auth, feed, memo, refusal);
        return unavailable();
      }
      let next: typeof token | undefined;
      if (memo.held && memo.held.token !== token.token) next = memo.held;
      else {
        memo.refusedAt.set(feed, now());
        if (now() >= memo.loginBlockedUntil)
          next = await currentToken(auth, feed, memo, { ...token, as: refusal });
      }
      if (!next || sent === MAX_TOKENS_PER_REQUEST) {
        // Without a token to try, ask again after a pause and not on every read.
        if (!isPaused()) memo.pausedUntil.set(feed, now() + LOGIN_HOLD_MS);
        return unavailable();
      }
      token = next;
      response = await send(token);
    }
    if (response.ok) {
      if (memo.held?.token === token.token) memo.acceptedAt.set(feed, now());
      if (memo.refusals[feed] || now() - (memo.accepted[feed] ?? 0) >= SHARED_VOUCH_MS / 2) {
        delete memo.refusals[feed];
        memo.accepted[feed] = now();
        // The reply is good either way. A record left behind only delays a later login.
        await options
          .logins()
          .then((store) => store.accept(auth.loginUrl, feed, now()))
          .catch(() => {});
      }
    }
    // The token alone identifies the caller, and Workers never caches a reply that sets a cookie.
    if (!response.headers.has("Set-Cookie")) return response;
    const plain = new Headers(response.headers);
    plain.delete("Set-Cookie");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: plain,
    });
  }) as typeof fetch;
}
