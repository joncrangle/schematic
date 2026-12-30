import { acceptPolledResponse, polledObservedAt, rejectPolledResponse } from "./polledResponse";
import type { CacheMutationReservation, ReservableCache } from "~/infrastructure/http/InvocationIo";
import type { HostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";
import { ProtobufReader } from "./ProtobufReader";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { FeedAccept, FeedAuth } from "~/agencies/types";
import {
  applyDevFeedProxy,
  applyFeedAuthRequest,
  applyFeedFormat,
  redactFeedCause,
  redactFeedUrl,
  type FeedFormat,
} from "./feedAuth";

export const DEFAULT_FETCH_ATTEMPTS = 3;
export const DEFAULT_FETCH_RETRY_DELAY_MS = 250;
export const DEFAULT_FETCH_TIMEOUT_MS = 2_000;
export const MAX_FETCH_ATTEMPTS = 3;
export const MAX_FETCH_RETRY_DELAY_MS = 2_000;
/** The longest `Retry-After` a caller that waits for refused reads sits out. */
const MAX_REFUSAL_WAIT_MS = 5_000;
const REFUSAL_MARGIN_MS = 200;
export const DEFAULT_MAX_FEED_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Larger pages are not kept, so they are fetched in full every time. */
const MAX_KEPT_PAGE_BYTES = 2 * 1024 * 1024;

/** Exponential backoff with downward jitter and a hard maximum delay. */
export function retryDelayForAttempt(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs = MAX_FETCH_RETRY_DELAY_MS,
  random: () => number = Math.random,
): number {
  const base = Number.isFinite(baseDelayMs) ? Math.max(0, Math.floor(baseDelayMs)) : 0;
  const ceiling = Number.isFinite(maxDelayMs) ? Math.max(0, Math.floor(maxDelayMs)) : 0;
  const exponent = Number.isFinite(attempt) ? Math.min(30, Math.max(0, Math.floor(attempt))) : 0;
  const capped = Math.min(ceiling, base * 2 ** exponent);
  const sample = random();
  const jitter = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  return Math.floor(capped * (0.5 + jitter * 0.5));
}

/**
 * Metrolinx warns that repeated 429s can suspend a key. Do not add more
 * pressure when the upstream has explicitly rate-limited this caller.
 */
export function isRetryableFeedStatus(status: number): boolean {
  return status === 408 || status >= 500;
}

/** Transport failure handed to `mapError` so adapters can branch on status. */
export class TransportFailure extends Data.TaggedError("TransportFailure")<{
  readonly status?: number;
  readonly message: string;
  readonly cause?: unknown;
  readonly retryable?: boolean;
  readonly timedOut?: boolean;
  /** How long a host that limits its readers asked to be left alone. */
  readonly retryAfterMs?: number;
}> {}

/** True when nothing arrived, including from a request the decoder made for the page's own data. */
function failedToLoad(cause: unknown): boolean {
  return (
    cause instanceof TransportFailure ||
    (cause instanceof Error && cause.cause instanceof TransportFailure)
  );
}

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

/** The upstream confirmed the cached decoded value is still current. */
export interface NotModifiedResult {
  readonly notModified: true;
}

const NOT_MODIFIED_RESULT: NotModifiedResult = { notModified: true };

function isNotModified(outcome: unknown): outcome is NotModifiedResult {
  return (
    typeof outcome === "object" &&
    outcome !== null &&
    (outcome as { notModified?: unknown }).notModified === true
  );
}

/** Validators and a decoded value observed successfully from one request. */
interface CachedConditionalEntry {
  readonly etag: string | undefined;
  readonly lastModified: string | undefined;
  readonly decoded: unknown;
  readonly observedAt: number;
  readonly failedAt?: number;
  /** The page has since loaded without decoding, so this value may be gone from it. */
  readonly superseded?: true;
  /** Identity of the body this was decoded from; absent when a lookup it needed had failed. */
  readonly body?: string;
  /** The page this was decoded from, to decode again when the server says it is unchanged. */
  readonly page?: string;
  /** Until when that would give the same value; absent when a lookup it needed had failed. */
  readonly reading?: Reading;
}

/** When a page was decoded, and until when decoding it again changes nothing but that time. */
interface Reading {
  /** Another build may read the page differently. */
  readonly build: number | "";
  readonly from: number;
  readonly to: number;
  readonly until: number;
}

declare const __SCHEMATIC_APP_BUILD_GENERATION__: unknown;
const buildGeneration =
  typeof __SCHEMATIC_APP_BUILD_GENERATION__ === "number" ? __SCHEMATIC_APP_BUILD_GENERATION__ : "";

/** Where a GTFS-realtime body states its own time, which moves while its entities do not. */
function headerClock(body: Uint8Array) {
  let clock: { readonly start: number; readonly end: number; readonly at: number } | undefined;
  try {
    const reader = new ProtobufReader(body);
    const [field, wire] = reader.readTag() ?? [];
    if (field !== 1 || wire !== 2) return undefined;
    const header = reader.readSubReader();
    while (header.hasMore()) {
      const start = header.getOffset();
      const [field, wire] = header.readTag()!;
      if (field === 3 && wire === 0) {
        const seconds = header.readVarint();
        if (seconds > 0) clock = { start, end: header.getOffset(), at: seconds * 1_000 };
      } else header.skip(wire!);
    }
  } catch {
    return undefined;
  }
  return clock;
}

/**
 * GTFS-realtime bodies with one identity decode alike but for the times a notice takes from the
 * header. A new quarter hour, by the clock or by the header, keeps those recent and on the right
 * day, since every time zone's midnight starts one. A body without a header time takes the clock's
 * instead, so it has no identity.
 */
async function bodyIdentity(body: Uint8Array, now: number): Promise<string | undefined> {
  const clock = headerClock(body);
  if (!clock) return undefined;
  const timeless = body.slice().fill(0, clock.start, clock.end);
  const digest = await crypto.subtle.digest("SHA-256", timeless as Uint8Array<ArrayBuffer>);
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0"));
  return `${identityPeriod(now)}${Math.floor(clock.at / 900_000)}:${hash.join("")}`;
}

/** The part of a body's identity that says when its value may still be reused. */
function identityPeriod(now: number): string {
  return `${buildGeneration}:${Math.floor(now / 900_000)}:`;
}

/** Times in a decoded value's JSON, where they stand alone, unlike digits in a text. */
const DECODED_TIME = /(?<=[:,[])\d{13}(?=[,}\]])/g;

/**
 * A page's value can change when a time it states passes, and at each quarter hour, as every
 * midnight and age limit falls on one. The parser drops only times already past, so the value still
 * holds the ones to come. A whole second during the reading may be a stated time, so nothing is kept.
 */
function readingOf(decoded: unknown, from: number, to: number): Reading {
  const quarterHour = (Math.floor(from / 900_000) + 1) * 900_000;
  const ahead = (JSON.stringify(decoded).match(DECODED_TIME) ?? [])
    .map(Number)
    .filter((time) => time > to);
  const hasWholeSecond = Math.floor(to / 1_000) * 1_000 >= from;
  return {
    build: buildGeneration,
    from,
    to,
    until: hasWholeSecond ? from : Math.min(quarterHour, ...ahead),
  };
}

/** A kept value as if decoded now, which only moves the times its parser took from the clock. */
function asReadNow(decoded: unknown, { from, to }: Reading, now: number): unknown {
  const text = JSON.stringify(decoded).replace(DECODED_TIME, (time) =>
    Number(time) >= from && Number(time) <= to ? String(now) : time,
  );
  return JSON.parse(text);
}

function readReading(value: unknown): Reading | undefined {
  const { build, from, to, until } = (value ?? {}) as Partial<Record<keyof Reading, unknown>>;
  return build === buildGeneration &&
    typeof from === "number" &&
    typeof to === "number" &&
    typeof until === "number"
    ? { build: buildGeneration, from, to, until }
    : undefined;
}

/**
 * A visitor's nonce or anti-forgery token with a value, by its field name or in either tag order.
 * Every run has a limit, so no page can make the search slow.
 */
const VISITOR_TOKEN = (() => {
  const name =
    "(?:nonce|csrf|xsrf|verification_?token|authenticity_token|theme_token)[\\w.-]{0,32}";
  const quote = "(?:[\"'\\\\]|&#?\\w{1,8};){0,8}";
  const value = "[\\w+/=-]{6}";
  return new RegExp(
    `${name}${quote}(?:\\s*[:=]|[^<>]{0,200}\\s(?:content|value)=)\\s*${quote}${value}` +
      `|\\s(?:content|value)=["']?${value}[^<>]{0,400}(?:name|id)=["'][^"'<>]{0,64}${name}`,
    "i",
  );
})();

/** A token and the rest of its value, which the search leaves out. */
const WHOLE_VISITOR_TOKEN = new RegExp(`(?:${VISITOR_TOKEN.source})([\\w+/=.:|~%-]*)`, "gi");
const IN_LINK = /(?:[?&]|&amp;|&#0?38;)[\w.-]{0,32}$/;

/**
 * An HTML page with its visitors' tokens blanked, for decoders that read only its notices. Digits
 * keep any JSON around a token valid, and a link stays as sent because a notice may include it.
 */
export function withoutVisitorTokens(page: Uint8Array): Uint8Array {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(page);
  const blank = (value: string) => "1".repeat(value.length);
  const blanked = text.replace(WHOLE_VISITOR_TOKEN, (match: string, rest: string, at: number) => {
    if (IN_LINK.test(text.slice(Math.max(0, at - 40), at))) return match;
    if (/^\s/.test(match)) return match.replace(/(?<==["']?)[\w+/=.:|~%-]+/, blank);
    const start = match.length - rest.length - 6;
    return match.slice(0, start) + blank(match.slice(start));
  });
  return blanked === text ? page : new TextEncoder().encode(blanked);
}

/** A page's text, unless it is too large, holds a token or would not turn back into its bytes. */
function pageText(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_KEPT_PAGE_BYTES) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return VISITOR_TOKEN.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

/** A kept value under the time its repeated body states. */
function restamped(entry: CachedConditionalEntry, body: Uint8Array): CachedConditionalEntry {
  const clock = headerClock(body);
  const decoded = entry.decoded as { readonly header?: object };
  if (!clock || !decoded.header) return entry;
  return { ...entry, decoded: { ...decoded, header: { ...decoded.header, timestamp: clock.at } } };
}

const CONDITIONAL_CACHE_TTL_SECONDS = 86_400;

/** Opaque keys keep credentials out of this cache. A page is kept as sent unless it holds a token. */
export async function conditionalCacheKey(
  requestUrl: string,
  headers: Headers,
  cacheIdentity: string,
): Promise<string> {
  const identity = JSON.stringify({
    version: 2,
    requestUrl,
    headers: [...headers.entries()].sort(([left], [right]) => left.localeCompare(right)),
    cacheIdentity,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `https://conditional-feed.schematic.invalid/v2/${hash}`;
}

function readConditionalEnvelope(value: unknown): CachedConditionalEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { etag, lastModified, decoded, observedAt, failedAt, superseded, body, page, reading } =
    record;
  if (decoded === undefined) return undefined;
  if (etag !== undefined && typeof etag !== "string") return undefined;
  if (lastModified !== undefined && typeof lastModified !== "string") return undefined;
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt)) return undefined;
  if (failedAt !== undefined && (typeof failedAt !== "number" || !Number.isFinite(failedAt)))
    return undefined;
  return {
    etag,
    lastModified,
    decoded,
    observedAt,
    failedAt,
    superseded: superseded === true ? true : undefined,
    body: typeof body === "string" ? body : undefined,
    page: typeof page === "string" ? page : undefined,
    reading: readReading(reading),
  };
}

/** Cache failures and corrupt entries are misses, overwritten after a successful fetch. */
async function lookupConditionalEntry(
  store: ConditionalGetStore,
  key: string,
): Promise<CachedConditionalEntry | undefined> {
  try {
    const hit = await store.cache.match(key);
    if (!hit) return undefined;
    const entry = readConditionalEnvelope(await hit.json());
    if (!entry) return undefined;
    const age = store.now() - entry.observedAt;
    return age >= 0 && age <= CONDITIONAL_CACHE_TTL_SECONDS * 1_000 ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** One best-effort write per live result. Failures retain validators while blocking fresh observation reuse. */
async function storeConditionalEntry(
  store: ConditionalGetStore,
  key: string,
  validators: { readonly etag: string | null; readonly lastModified: string | null },
  decoded: unknown,
  observedAt: number,
  failedAt?: number,
  reservation?: CacheMutationReservation,
  superseded?: true,
  source?: Pick<CachedConditionalEntry, "body" | "page" | "reading">,
): Promise<void> {
  try {
    const body = JSON.stringify({
      etag: validators.etag ?? undefined,
      lastModified: validators.lastModified ?? undefined,
      decoded,
      observedAt,
      failedAt,
      superseded,
      body: source?.body,
      page: source?.page,
      reading: source?.reading,
    });
    const put = reservation?.put ?? store.cache.put.bind(store.cache);
    await put(
      key,
      new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${CONDITIONAL_CACHE_TTL_SECONDS}`,
        },
      }),
    );
  } catch {
    // A rejected write cannot fail the successfully fetched feed.
  }
}

export interface DecodedFeedRequest<T, E> {
  readonly url: string;
  readonly auth?: FeedAuth | undefined;
  readonly devProxyPrefix?: string | undefined;
  /** Wire format requested via Accept header; absent sends no Accept header. */
  readonly format?: FeedFormat;
  /** Explicit media type that takes precedence over the format default. */
  readonly accept?: FeedAccept;
  /** Absent keeps the request a GET, matching every pre-existing caller. */
  readonly method?: "GET" | "POST" | undefined;
  /** Request body; only meaningful alongside a POST method. */
  readonly body?: string | undefined;
  readonly headers?: Record<string, string>;
  /** Leave User-Agent to the runtime instead of sending the default browser string. */
  readonly runtimeUserAgent?: boolean | undefined;
  readonly decode: (bytes: Uint8Array) => Effect.Effect<T, unknown>;
  /** Explicit decoder version/configuration namespace. Absent disables decoded-value caching. */
  readonly cacheIdentity?: string;
  /** The page only leads to the data, so an unchanged page proves nothing about it. */
  readonly alwaysFetch?: boolean | undefined;
  /**
   * The body is GTFS-realtime protobuf whose decoder takes no other time than the header's, so a
   * repeated body reuses its value. Any other parser may read the clock, so a page the server says
   * is unchanged is decoded again once time may change its value, and a page sent in full every time.
   */
  readonly isClockFree?: boolean | undefined;
  /** Rejects incompatible cached values before conditional reuse. */
  readonly validateCached?: (value: unknown) => value is T;
  /** Applies current response metadata after decoding or conditional reuse. Must be pure and total. */
  readonly onResponse?: (value: T, response: Response) => T;
  /** Maps transport AND decode failures onto the caller's error tag. */
  readonly mapError: (cause: unknown) => E;
  /** Offers the last good value, at most a day old, when nothing loads; undefined fails as usual. */
  readonly onReadFailure?: ((cached: T) => T | undefined) | undefined;
  /** Also offers it when what loads can't be read, for a list whose silence proves nothing. */
  readonly keepWhenUnreadable?: boolean | undefined;
  /** Whether the value came from a cut-off body, which is returned but never cached. */
  readonly isCutShort?: ((decoded: T) => boolean) | undefined;
}

/**
 * Workers-safe decoded-feed store. Opaque request identities isolate values
 * across credentials, representations and decoder configurations. `now`
 * supplies receipt times and bounds fresh observation reuse.
 */
export interface ConditionalGetStore {
  readonly cache: Cache;
  readonly now: () => number;
  /** Holds one cache write slot while a live poll and any redirects are in progress. */
  readonly reserveMutation?: () => CacheMutationReservation;
}

export interface FetchDecodedFeedsOptions {
  readonly fetch: typeof fetch;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  /** Default 1: current realtime/stations behavior (no retry). */
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  /** Maximum simultaneous feed fetches; absent keeps the shared unbounded behavior. */
  readonly concurrency?: number;
  /** Per-host request slots shared with the rest of the polling scope. */
  readonly hostLimiter?: HostConcurrencyLimiter;
  /** Maximum time spent fetching one feed response, including its body. */
  readonly timeoutMs?: number;
  /**
   * Whether to wait, once, for a host that answers 429 and says to ask again within five seconds.
   * Asked only then. Absent never waits.
   */
  readonly waitsWhenRefused?: () => Promise<boolean>;
  /** Default: 408/5xx, never 429. */
  readonly isRetryable?: (status: number) => boolean;
  /**
   * Enables decoded-value storage for GET requests declaring a cacheIdentity.
   * Upstream validators enable conditional HTTP reuse; validatorless values
   * remain available to cadence readers. Absent keeps unconditional fetches.
   */
  readonly conditionalStore?: ConditionalGetStore | undefined;
  /** Whether a lookup some decoding needed has failed, so an equal body may yet decode better. */
  readonly lookupFailed?: () => boolean;
  /** Reuse a recent observation without HTTP; a miss or failed observation fetches normally. */
  readonly maxCacheAgeMs?: number;
}

export interface FetchedDecodedFeeds<T, E> {
  readonly usable: readonly T[];
  readonly firstError?: E;
}

/** The wait a 429 states in whole seconds, when it is short enough to sit out. */
export function refusalWaitMs(status: number, headers: Headers): number | undefined {
  const seconds = headers?.get("Retry-After");
  if (status !== 429 || !seconds || !/^\d+$/u.test(seconds)) return undefined;
  const wait = Number(seconds) * 1_000;
  return wait <= MAX_REFUSAL_WAIT_MS ? wait : undefined;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body may already be closed or locked by a failed read.
  }
}

function responseTooLarge(
  response: Response,
  url: string,
  auth: FeedAuth | undefined,
  maxBytes: number,
) {
  return new TransportFailure({
    status: response.status,
    message: `Response body exceeded ${maxBytes} bytes fetching ${redactFeedUrl(url, auth)}`,
    retryable: false,
  });
}

export async function readResponseBody(
  response: Response,
  url: string,
  auth: FeedAuth | undefined,
  maxBytes: number = DEFAULT_MAX_FEED_RESPONSE_BYTES,
): Promise<Uint8Array> {
  const contentLength = response.headers?.get("Content-Length");
  if (contentLength != null && /^\d+$/u.test(contentLength)) {
    const advertisedBytes = Number(contentLength);
    if (Number.isSafeInteger(advertisedBytes) && advertisedBytes > maxBytes) {
      await cancelResponseBody(response);
      throw responseTooLarge(response, url, auth, maxBytes);
    }
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw responseTooLarge(response, url, auth, maxBytes);
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The size limit still applies when an upstream stream cannot cancel.
        }
        throw responseTooLarge(response, url, auth, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Shared fetch → decode fanout kernel for every feed ingestion pipeline.
 *
 * One reusable shape: auth/format/proxy request building, status-checked
 * request with opt-in retry, bytes → caller decode, partial-failure collection.
 * The kernel itself never fails, callers keep their own fail/stale policy over
 * `usable` / `firstError`.
 */
export function fetchDecodedFeeds<T, E>(
  feeds: readonly DecodedFeedRequest<T, E>[],
  options: FetchDecodedFeedsOptions,
): Effect.Effect<FetchedDecodedFeeds<T, E>, never> {
  const requestedAttempts = options.attempts ?? 1;
  const attempts = Number.isFinite(requestedAttempts)
    ? Math.min(MAX_FETCH_ATTEMPTS, Math.max(1, Math.floor(requestedAttempts)))
    : MAX_FETCH_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_FETCH_RETRY_DELAY_MS;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const isRetryable = options.isRetryable ?? isRetryableFeedStatus;
  const concurrency =
    options.concurrency === undefined
      ? "unbounded"
      : Number.isFinite(options.concurrency)
        ? Math.max(1, Math.floor(options.concurrency))
        : 1;

  const hostLimiter = options.hostLimiter;
  const runInHostSlot = <T>(url: string, task: () => Promise<T>): Promise<T> =>
    hostLimiter === undefined ? task() : hostLimiter.run(url, task);

  const fetchBytes = (
    requestUrl: string,
    init: RequestInit | undefined,
    sourceUrl: string,
    auth: FeedAuth | undefined,
    hooks?: {
      /** Return the not-modified marker instead of failing a 304. */
      readonly reuseIfNotModified?: boolean;
      /** Observes a reusable 304 or a 200 before its body is read. Never throws. */
      readonly onOkResponse?: (response: Response) => void;
    },
  ): Effect.Effect<Uint8Array | NotModifiedResult, TransportFailure> =>
    Effect.tryPromise({
      try: async () => {
        let lastError: unknown;
        let hasWaited = false;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          // Queue for the host before the timeout starts, so waiting never times out.
          const settled = await runInHostSlot(
            sourceUrl,
            async (): Promise<Uint8Array | NotModifiedResult | undefined> => {
              let response: Response | undefined;
              let bodyBytes: Uint8Array | undefined;
              let timedOut = false;
              let timeoutId: ReturnType<typeof setTimeout> | undefined;
              let removeParentAbortListener: (() => void) | undefined;
              try {
                const controller = new AbortController();
                const parentSignal = init?.signal;
                const onParentAbort = () => controller.abort(parentSignal?.reason);
                if (parentSignal) {
                  if (parentSignal.aborted) onParentAbort();
                  else {
                    parentSignal.addEventListener("abort", onParentAbort, { once: true });
                    removeParentAbortListener = () =>
                      parentSignal.removeEventListener("abort", onParentAbort);
                  }
                }
                timeoutId = setTimeout(() => {
                  timedOut = true;
                  controller.abort();
                }, timeoutMs);
                response = await options.fetch(requestUrl, {
                  ...init,
                  redirect: auth && auth.type !== "none" ? "manual" : "follow",
                  signal: controller.signal,
                });
                // A revalidation hit carries no body: the cached decoded value is
                // the response. Without a cached value a 304 is an upstream
                // protocol violation and falls through to the error path below,
                // exactly as before this hook existed.
                if (response.status === 304 && hooks?.reuseIfNotModified === true) {
                  hooks.onOkResponse?.(response);
                  return NOT_MODIFIED_RESULT;
                }
                if (response.ok) {
                  hooks?.onOkResponse?.(response);
                  bodyBytes = await readResponseBody(response, requestUrl, auth);
                }
              } catch (cause) {
                if (response !== undefined) await cancelResponseBody(response);
                lastError = timedOut
                  ? new TransportFailure({
                      message: `Timed out after ${timeoutMs}ms fetching ${redactFeedUrl(requestUrl, auth)}`,
                      cause: redactFeedCause(cause, auth),
                      timedOut: true,
                    })
                  : cause;
              } finally {
                if (timeoutId !== undefined) clearTimeout(timeoutId);
                removeParentAbortListener?.();
              }

              if (bodyBytes) return bodyBytes;
              if (lastError instanceof TransportFailure && lastError.retryable === false) {
                throw lastError;
              }
              if (response) {
                if (response.ok) {
                  // A response body read failed; retain the body error above and
                  // let the retry policy decide whether to try again.
                  if (lastError === undefined) {
                    lastError = new TransportFailure({
                      message: `Failed reading ${redactFeedUrl(requestUrl, auth)}`,
                    });
                  }
                } else {
                  await cancelResponseBody(response);
                  const failure = new TransportFailure({
                    status: response.status,
                    message: `HTTP ${response.status} fetching ${redactFeedUrl(requestUrl, auth)}`,
                    retryAfterMs: refusalWaitMs(response.status, response.headers),
                  });
                  if (failure.retryAfterMs === undefined && !isRetryable(response.status))
                    throw failure;
                  lastError = failure;
                }
              }
              return undefined;
            },
          );
          if (settled !== undefined) return settled;

          const refusal =
            lastError instanceof TransportFailure ? lastError.retryAfterMs : undefined;
          if (refusal !== undefined) {
            if (hasWaited || (await options.waitsWhenRefused?.()) !== true) throw lastError;
            hasWaited = true;
          }
          if (attempt < attempts - 1) {
            // The host counts whole seconds, so asking exactly on time can still be too soon.
            const delay =
              refusal === undefined
                ? retryDelayForAttempt(attempt, retryDelayMs)
                : refusal + REFUSAL_MARGIN_MS;
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        throw lastError instanceof TransportFailure
          ? lastError
          : new TransportFailure({
              message: `Failed fetching ${redactFeedUrl(sourceUrl, auth)}`,
              cause: redactFeedCause(lastError, auth),
            });
      },
      catch: (cause) =>
        cause instanceof TransportFailure
          ? cause
          : new TransportFailure({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
    });

  return Effect.all(
    feeds.map((feed) =>
      Effect.tryPromise({
        try: () =>
          applyFeedAuthRequest(feed.url, feed.auth, {
            getSecret: options.getSecret,
            init:
              feed.format || feed.accept
                ? applyFeedFormat(feed.format, { accept: feed.accept })
                : undefined,
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.flatMap((request) => {
          const requestUrl = applyDevFeedProxy(
            request.url,
            feed.devProxyPrefix,
            options.devProxyOrigin,
          );
          const headers = new Headers(request.init?.headers);
          if (feed.headers) {
            for (const [key, value] of Object.entries(feed.headers)) headers.set(key, value);
          }
          if (!feed.runtimeUserAgent && !headers.has("User-Agent"))
            headers.set("User-Agent", DEFAULT_USER_AGENT);
          const store = options.conditionalStore;
          const activeStore =
            store !== undefined &&
            feed.cacheIdentity !== undefined &&
            (feed.method === undefined || feed.method === "GET") &&
            feed.body === undefined
              ? store
              : undefined;
          const lookup = Effect.promise(async () => {
            if (activeStore === undefined || feed.cacheIdentity === undefined) return undefined;
            try {
              const key = await conditionalCacheKey(requestUrl, headers, feed.cacheIdentity);
              const entry = await lookupConditionalEntry(activeStore, key);
              return { key, entry };
            } catch {
              return undefined;
            }
          });
          return lookup.pipe(
            Effect.flatMap((cached) => {
              let entry = cached?.entry;
              if (entry && feed.validateCached) {
                try {
                  if (!feed.validateCached(entry.decoded)) entry = undefined;
                } catch {
                  entry = undefined;
                }
              }
              if (
                options.maxCacheAgeMs !== undefined &&
                entry !== undefined &&
                entry.failedAt === undefined
              ) {
                const age = (activeStore?.now() ?? Date.now()) - entry.observedAt;
                if (age >= 0 && age <= options.maxCacheAgeMs)
                  return Effect.succeed(entry.decoded as T);
              }
              let reservation: CacheMutationReservation | undefined;
              if (activeStore !== undefined && cached !== undefined) {
                const reserveMutation =
                  activeStore.reserveMutation ??
                  (activeStore.cache as Partial<ReservableCache>).reserveMutation;
                try {
                  reservation = reserveMutation?.();
                } catch (cause) {
                  return Effect.fail(cause);
                }
              }
              const requestHeaders = new Headers(headers);
              const mayRevalidate = feed.alwaysFetch !== true;
              // "Not modified" only helps when the kept value, or the page behind it, still serves.
              const canRevalidate =
                mayRevalidate &&
                activeStore !== undefined &&
                (feed.isClockFree
                  ? entry?.body?.startsWith(identityPeriod(activeStore.now())) === true
                  : entry?.page !== undefined);
              if (canRevalidate && entry?.etag !== undefined)
                requestHeaders.set("If-None-Match", entry.etag);
              if (canRevalidate && entry?.lastModified !== undefined)
                requestHeaders.set("If-Modified-Since", entry.lastModified);
              const requestInit: RequestInit = {
                ...request.init,
                headers: requestHeaders,
              };
              // Assigned rather than spread so requests that declare neither field stay
              // byte-for-byte identical to the pre-POST kernel: no `method`, no `body`.
              if (feed.method !== undefined) requestInit.method = feed.method;
              if (feed.body !== undefined) requestInit.body = feed.body;
              // Validators observed on the 200 that produced these bytes. Read
              // before the body so a read failure cannot store validators for a
              // value that was never decoded.
              let seenValidators: { etag: string | null; lastModified: string | null } | undefined;
              let observedAt: number | undefined;
              let receivedResponse: Response | undefined;
              const applyResponse = (value: T): Effect.Effect<T, unknown> =>
                Effect.try({
                  try: () =>
                    receivedResponse === undefined
                      ? value
                      : (feed.onResponse?.(value, receivedResponse) ?? value),
                  catch: (cause) => cause,
                });
              return fetchBytes(requestUrl, requestInit, feed.url, feed.auth, {
                reuseIfNotModified:
                  canRevalidate &&
                  entry !== undefined &&
                  (entry.etag !== undefined || entry.lastModified !== undefined),
                onOkResponse: (response) => {
                  receivedResponse = response;
                  observedAt = activeStore?.now();
                  // A 304 may leave its validators out; those it answered still hold.
                  const answered = response.status === 304 ? entry : undefined;
                  seenValidators = {
                    etag: response.headers?.get("ETag") ?? answered?.etag ?? null,
                    lastModified:
                      response.headers?.get("Last-Modified") ?? answered?.lastModified ?? null,
                  };
                },
              }).pipe(
                Effect.flatMap((outcome) =>
                  Effect.promise(async () => {
                    if (activeStore === undefined || !mayRevalidate) return { outcome };
                    if (!feed.isClockFree) {
                      if (isNotModified(outcome)) {
                        const now = activeStore.now();
                        const { page, reading } = entry ?? {};
                        if (entry && reading && now >= reading.to && now < reading.until)
                          return {
                            outcome,
                            page,
                            reading: { ...reading, from: now, to: now },
                            reused: { ...entry, decoded: asReadNow(entry.decoded, reading, now) },
                          };
                        return page === undefined
                          ? { outcome }
                          : { outcome: new TextEncoder().encode(page), page };
                      }
                      // A shared poll drops validators, so its pages are always sent in full.
                      const canRepeat =
                        (seenValidators?.etag || seenValidators?.lastModified) &&
                        (!receivedResponse || polledObservedAt(receivedResponse) === undefined);
                      return { outcome, page: canRepeat ? pageText(outcome) : undefined };
                    }
                    if (isNotModified(outcome))
                      return { outcome, body: entry?.body, reused: entry };
                    const body = await bodyIdentity(outcome, activeStore.now());
                    if (!body || entry?.body !== body) return { outcome, body };
                    // An equal body says what a 304 would have.
                    await acceptPolledResponse(receivedResponse);
                    return {
                      outcome: NOT_MODIFIED_RESULT,
                      body,
                      reused: restamped(entry, outcome),
                    };
                  }),
                ),
                Effect.flatMap(({ outcome, body, page, reading, reused }) => {
                  if (!isNotModified(outcome)) {
                    const from = activeStore?.now() ?? 0;
                    return feed.decode(outcome).pipe(
                      Effect.flatMap(applyResponse),
                      Effect.tap((decoded) =>
                        Effect.promise(() =>
                          feed.isCutShort?.(decoded)
                            ? rejectPolledResponse(receivedResponse)
                            : acceptPolledResponse(receivedResponse),
                        ),
                      ),
                      Effect.tapError(() =>
                        Effect.promise(() => rejectPolledResponse(receivedResponse)),
                      ),
                      Effect.tap((decoded) =>
                        activeStore !== undefined &&
                        cached !== undefined &&
                        !feed.isCutShort?.(decoded)
                          ? Effect.promise(() =>
                              storeConditionalEntry(
                                activeStore,
                                cached.key,
                                seenValidators ?? { etag: null, lastModified: null },
                                decoded,
                                observedAt ?? activeStore.now(),
                                undefined,
                                reservation,
                                undefined,
                                options.lookupFailed?.()
                                  ? { page }
                                  : {
                                      body,
                                      page,
                                      reading:
                                        page === undefined
                                          ? undefined
                                          : readingOf(decoded, from, activeStore.now()),
                                    },
                              ),
                            )
                          : Effect.void,
                      ),
                    );
                  }
                  // A 304 is only honored with a cached value in hand (see
                  // fetchBytes), so the entry is defined here; the guard keeps the
                  // invariant explicit instead of trusting it.
                  if (reused === undefined) {
                    return Effect.fail(
                      new TransportFailure({
                        status: 304,
                        message: `HTTP 304 for ${redactFeedUrl(requestUrl, feed.auth)} without a cached value`,
                      }),
                    );
                  }
                  // Its kept reading still answers the next poll, and writing a large page costs a lot.
                  const isKept =
                    reading !== undefined &&
                    entry?.failedAt === undefined &&
                    entry?.superseded === undefined;
                  return applyResponse(reused.decoded as T).pipe(
                    Effect.tap((refreshed) =>
                      activeStore !== undefined && cached !== undefined && !isKept
                        ? Effect.promise(() =>
                            storeConditionalEntry(
                              activeStore,
                              cached.key,
                              seenValidators ?? { etag: null, lastModified: null },
                              refreshed,
                              observedAt ?? activeStore.now(),
                              undefined,
                              reservation,
                              undefined,
                              { body, page, reading },
                            ),
                          )
                        : Effect.void,
                    ),
                  );
                }),
                Effect.tapError((cause) =>
                  activeStore !== undefined && cached !== undefined && entry !== undefined
                    ? Effect.promise(() =>
                        storeConditionalEntry(
                          activeStore,
                          cached.key,
                          { etag: entry.etag ?? null, lastModified: entry.lastModified ?? null },
                          entry.decoded,
                          entry.observedAt,
                          activeStore.now(),
                          reservation,
                          feed.keepWhenUnreadable || failedToLoad(cause) ? entry.superseded : true,
                          entry,
                        ),
                      )
                    : Effect.void,
                ),
                Effect.ensuring(Effect.sync(() => reservation?.release())),
                Effect.catch((cause) => {
                  const kept =
                    entry && !entry.superseded && (feed.keepWhenUnreadable || failedToLoad(cause))
                      ? feed.onReadFailure?.(entry.decoded as T)
                      : undefined;
                  return kept === undefined ? Effect.fail(cause) : Effect.succeed(kept);
                }),
              );
            }),
          );
        }),
        Effect.mapError((cause) => feed.mapError(cause)),
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      ),
    ),
    { concurrency },
  ).pipe(
    Effect.map((results) => {
      const usable: T[] = [];
      let firstError: E | undefined;
      for (const result of results) {
        if (result.ok) usable.push(result.value);
        else if (firstError === undefined) firstError = result.error;
      }
      return firstError === undefined ? { usable } : { usable, firstError };
    }),
  );
}
