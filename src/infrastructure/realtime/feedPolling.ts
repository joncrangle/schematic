import { polledObservedAt, registerPolledResponse } from "./polledResponse";
import {
  conditionalCacheKey,
  isRetryableFeedStatus,
  readResponseBody,
  refusalWaitMs,
  withoutVisitorTokens,
} from "./fetchDecodedFeeds";

interface PollingFeed {
  readonly url: string;
  readonly pollIntervalSeconds?: number;
  readonly requestsPerMinute?: number;
  readonly devProxyPrefix?: string;
  /** How long this document may take, when its source computes it slowly. */
  readonly timeoutMs?: number;
  /** False where one slow document says nothing of the rest of its host. */
  readonly timeoutHoldsHost?: boolean;
  /** True where an HTTP 400 may pass on the next try, so only every third in a row is held. */
  readonly retriesRefusals?: boolean;
}
interface PolledDocument {
  readonly bytes: Uint8Array;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly [string, string][];
  readonly observedAt: number;
}
interface PollEntry {
  readonly startedAt: number;
  readonly pending: Promise<PolledDocument>;
  document?: PolledDocument;
  /** Refusals in a row, this poll's included if it was refused. */
  readonly tries: number;
}
interface PollingOptions {
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly devProxyOrigin?: string;
  readonly memory?: Map<string, PollEntry>;
  readonly edgeCache?: Cache | null;
}

const documents = new Map<string, PollEntry>();

interface SourceSilence {
  /** When each silent document or host may be asked again. */
  readonly until: Map<string, number>;
  readonly hostAnsweredAt: Map<string, number>;
}
const silences = new WeakMap<Map<string, PollEntry>, SourceSilence>();
function silenceFor(memory: Map<string, PollEntry>): SourceSilence {
  let silence = silences.get(memory);
  if (!silence) {
    silence = { until: new Map(), hostAnsweredAt: new Map() };
    silences.set(memory, silence);
  }
  return silence;
}
const requestBudgets = new WeakMap<typeof fetch, Map<string, number[]>>();
const OBSERVED_AT = "x-schematic-feed-observed-at";
const LOCAL_BUDGET_EXHAUSTED = "Local feed request budget exhausted";
/** Ends before the 8-second station reads that wait on it, so the reader learns why. */
const POLL_TIMEOUT_MS = 7_500;
/** Riders get the unavailable answer at once for this long after a source fails to answer. */
const UNANSWERED_COOLDOWN_MS = 30_000;
/** A publisher that refuses at random is asked this often, then left alone for a minute. */
const REFUSAL_TRIES = 3;
const REFUSAL_COOLDOWN_MS = 60_000;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;

function edgeCache(): Cache | undefined {
  return (globalThis as typeof globalThis & { caches?: { default?: Cache } }).caches?.default;
}

function response(document: PolledDocument): Response {
  return new Response(
    document.status === 204 || document.status === 304 ? null : document.bytes.slice(),
    {
      status: document.status,
      statusText: document.statusText,
      headers: [...document.headers],
    },
  );
}

function pathPattern(pathname: string): RegExp {
  const path = decodeURI(pathname)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("\\{stopId\\}", "[^/]+")
    .replaceAll("\\{date\\}", "[^/]+")
    .replaceAll("\\{terminal\\}", "[^/]+")
    .replaceAll("\\{board\\}", "[^/]+");
  return new RegExp(`^${path}(?:/|$)`);
}

/** Conditional validators belong to one consumer, never to the shared poll. */
function withoutValidators(source: Headers): Headers {
  const headers = new Headers(source);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return headers;
}

function trim(memory: Map<string, PollEntry>): void {
  let size = [...memory.values()].reduce(
    (sum, entry) => sum + (entry.document?.bytes.length ?? 0),
    0,
  );
  for (const [key, entry] of memory) {
    if (size <= MAX_CACHE_BYTES && memory.size <= MAX_CACHE_ENTRIES) break;
    if (!entry.document) continue;
    size -= entry.document.bytes.length;
    memory.delete(key);
  }
}

/** Share wire documents, never filtered or decoded results, across provider ports. */
export function createFeedPollingFetch(
  feeds: readonly PollingFeed[],
  options: PollingOptions,
): typeof fetch {
  const now = options.now ?? Date.now;
  const memory = options.memory ?? documents;
  const cache = options.edgeCache === undefined ? edgeCache() : (options.edgeCache ?? undefined);
  const silence = silenceFor(memory);
  const isSilent = (source: string): boolean => {
    const until = silence.until.get(source);
    if (until === undefined) return false;
    if (now() < until) return true;
    silence.until.delete(source);
    return false;
  };
  const rules = feeds
    .filter((feed) => feed.pollIntervalSeconds !== undefined)
    .map((feed) => {
      const source = new URL(feed.url);
      const proxy =
        feed.devProxyPrefix && options.devProxyOrigin
          ? new URL(
              `${feed.devProxyPrefix.replace(/\/+$/, "")}${source.pathname}`,
              options.devProxyOrigin,
            )
          : undefined;
      const paths = [pathPattern(source.pathname), proxy && pathPattern(proxy.pathname)];
      return { feed, source, proxy, paths };
    });
  if (rules.length === 0) return options.fetch;

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const rule = rules.find(
      ({ source, proxy, paths }) =>
        ((url.origin === source.origin && paths[0]!.test(decodeURI(url.pathname))) ||
          (url.origin === proxy?.origin && paths[1]?.test(decodeURI(url.pathname)))) &&
        [...source.searchParams].every(([key, value]) => url.searchParams.get(key) === value),
    );
    if (!rule) return options.fetch(input, init);
    const intervalMs = rule.feed.pollIntervalSeconds! * 1000;
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.clone().text();
    const sharedHeaders = withoutValidators(request.headers);
    const key = await conditionalCacheKey(
      request.url,
      sharedHeaders,
      JSON.stringify(["wire-poll-v1", intervalMs, request.method, body]),
    );
    let entry = memory.get(key);
    const age =
      entry === undefined ? Infinity : now() - (entry.document?.observedAt ?? entry.startedAt);
    // Workers never settles a poll whose own request has ended, so none is joined past its timeout.
    const timeoutMs = rule.feed.timeoutMs ?? POLL_TIMEOUT_MS;
    const refusals = rule.feed.retriesRefusals && entry?.document?.status === 400 ? entry.tries : 0;
    const reusableMs = refusals
      ? refusals % REFUSAL_TRIES === 0
        ? REFUSAL_COOLDOWN_MS
        : 0
      : entry?.document
        ? // A host that said when to ask again is asked then.
          Math.min(
            intervalMs,
            refusalWaitMs(entry.document.status, new Headers([...entry.document.headers])) ??
              intervalMs,
          )
        : Math.min(intervalMs, timeoutMs);
    if (entry && age >= 0 && age < reusableMs) {
      // Refresh recency so trim evicts idle feeds before frequently read ones.
      memory.delete(key);
      memory.set(key, entry);
    } else {
      const startedAt = now();
      const pending = (async (): Promise<PolledDocument> => {
        if (cache) {
          try {
            const hit = await cache.match(key);
            if (hit) {
              const observedAt = Number(hit.headers.get(OBSERVED_AT));
              const age = now() - observedAt;
              if (Number.isFinite(observedAt) && age >= 0 && age < intervalMs) {
                const headers = new Headers(hit.headers);
                headers.delete(OBSERVED_AT);
                return {
                  bytes: await readResponseBody(hit, "cached feed", undefined),
                  status: hit.status,
                  statusText: hit.statusText,
                  headers: [...headers],
                  observedAt,
                };
              }
            }
          } catch {
            // An unavailable edge cache falls back to the process poller.
          }
        }
        if (rule.feed.requestsPerMinute) {
          let origins = requestBudgets.get(options.fetch);
          if (!origins) {
            origins = new Map();
            requestBudgets.set(options.fetch, origins);
          }
          const timestamp = now();
          const recent = (origins.get(url.origin) ?? []).filter((time) => timestamp - time < 60000);
          origins.set(url.origin, recent);
          if (recent.length >= rule.feed.requestsPerMinute)
            return {
              bytes: new Uint8Array(),
              status: 429,
              statusText: LOCAL_BUDGET_EXHAUSTED,
              headers: [],
              observedAt: timestamp,
            };
          recent.push(timestamp);
        }
        if (isSilent(key) || isSilent(url.origin))
          throw new Error(`${url.host} did not answer moments ago`);
        const upstream = await options.fetch(request.url, {
          ...init,
          method: request.method,
          body,
          headers: sharedHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });
        silence.hostAnsweredAt.set(url.origin, now());
        const document = {
          bytes: await readResponseBody(upstream, "polled feed", undefined),
          status: upstream.status,
          statusText: upstream.statusText,
          headers: [...upstream.headers],
          // Another instance's copy keeps the age it had.
          observedAt: polledObservedAt(upstream) ?? now(),
        };
        return document;
      })();
      entry = { startedAt, pending, tries: refusals + 1 };
      memory.delete(key);
      memory.set(key, entry);
      const current = entry;
      pending.then(
        (document) => {
          // Held failures would shadow the edge copy and turn kernel retries into hits.
          if (
            isRetryableFeedStatus(document.status) ||
            document.statusText === LOCAL_BUDGET_EXHAUSTED
          ) {
            if (memory.get(key) === current) memory.delete(key);
            return;
          }
          current.document = document;
          trim(memory);
        },
        (cause) => {
          // A thrown read produced no upstream document, so the next caller retries.
          if (memory.get(key) === current) memory.delete(key);
          // Unless it timed out: asking again only makes the next rider wait as long.
          if (!(cause instanceof Error) || cause.name !== "TimeoutError") return;
          for (const [source, ended] of silence.until)
            if (ended <= now()) silence.until.delete(source);
          const until = now() + UNANSWERED_COOLDOWN_MS;
          silence.until.set(key, until);
          // One slow document says nothing of a host that answered another meanwhile.
          if (
            rule.feed.timeoutHoldsHost !== false &&
            (silence.hostAnsweredAt.get(url.origin) ?? -Infinity) < startedAt
          )
            silence.until.set(url.origin, until);
        },
      );
    }
    const document = await waitForPoll(entry.pending, request.signal);
    return registerPolledResponse(response(document), {
      observedAt: document.observedAt,
      accept: async () => {
        if (!cache || document.status < 200 || document.status >= 300) return;
        const headers = new Headers([...document.headers]);
        // Workers never caches a reply that sets a cookie, whose token its reader may need.
        if (headers.has("Set-Cookie")) return;
        const isPage = headers.get("Content-Type")?.includes("html");
        try {
          const stored = response(
            isPage ? { ...document, bytes: withoutVisitorTokens(document.bytes) } : document,
          );
          stored.headers.set(OBSERVED_AT, String(document.observedAt));
          stored.headers.set("Cache-Control", `public, max-age=${Math.ceil(intervalMs / 1000)}`);
          await cache.put(key, stored);
        } catch {
          /* A cache write cannot fail a validated feed. */
        }
      },
      reject: async () => {
        if (memory.get(key) === entry) memory.delete(key);
        try {
          await cache?.delete(key);
        } catch {
          /* A corrupt observation is never reused locally. */
        }
      },
    });
  }) as typeof fetch;
}

function waitForPoll<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
