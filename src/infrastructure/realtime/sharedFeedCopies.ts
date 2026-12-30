import type { FeedCopy, FeedCopyStore } from "~/infrastructure/storage/feedCopies";
import { resolveKeepAlive, type KeepAlive } from "~/infrastructure/http/afterResponse";
import { logger } from "~/infrastructure/logging/logger";
import { refusalWaitMs } from "./fetchDecodedFeeds";
import { registerPolledResponse } from "./polledResponse";

interface SharedFeed {
  readonly url: string;
  readonly pollIntervalSeconds?: number;
  readonly sharedCopies?: true;
}

interface SharedFeedOptions {
  readonly fetch: typeof globalThis.fetch;
  readonly copies: () => Promise<FeedCopyStore>;
  readonly keepAlive?: () => Promise<KeepAlive | undefined>;
}

/** A D1 row holds 2 MB, and base64 adds a third. */
const MAX_COPY_BYTES = 1_000_000;
/**
 * A refusal means another reader was answered moments ago, so its copy is about to appear. The last
 * wait ends sooner than most hosts ask, and the caller can still sit out what is left.
 */
const COPY_WAITS_MS = [200, 400, 600, 800];

/** Workers never settles a lookup whose own request has ended, so none is waited on for long. */
const LOOKUP_TIMEOUT_MS = 1_500;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const addressOf = (url: string): string => {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
};

/**
 * One upstream read per feed for every Worker instance, for a host that answers each feed only once
 * every few seconds. A copy younger than the feed's interval is used instead of asking.
 */
export function createSharedFeedFetch(
  feeds: readonly object[],
  options: SharedFeedOptions,
): typeof globalThis.fetch {
  const shared = new Map(
    feeds
      .filter((feed): feed is SharedFeed => "sharedCopies" in feed && feed.sharedCopies === true)
      .map((feed) => [addressOf(feed.url), (feed.pollIntervalSeconds ?? 0) * 1_000]),
  );
  if (shared.size === 0) return options.fetch;

  // A board asks for all of an agency's feeds at once, so they share one query.
  let asked: { readonly keys: Set<string>; readonly found: Promise<Copies> } | undefined;
  type Copies = ReadonlyMap<string, FeedCopy>;
  const lookUp = async (key: string): Promise<FeedCopy | undefined> => {
    if (!asked) {
      const keys = new Set<string>();
      const found = pause(0).then(async (): Promise<Copies> => {
        asked = undefined;
        return (await options.copies()).read([...keys]);
      });
      asked = { keys, found };
    }
    asked.keys.add(key);
    try {
      const found = await Promise.race([asked.found, pause(LOOKUP_TIMEOUT_MS)]);
      const copy = found?.get(key);
      const age = copy && Date.now() - copy.readAt;
      return age !== undefined && age < shared.get(key)! ? copy : undefined;
    } catch (cause) {
      logger.warn("shared feed copies could not be read", { cause });
      return undefined;
    }
  };
  const respond = ({ body, readAt }: FeedCopy): Response =>
    registerPolledResponse(new Response(body.slice()), {
      observedAt: readAt,
      accept: async () => {},
      reject: async () => {},
    });
  const share = async (key: string, copy: FeedCopy): Promise<void> => {
    const written = options
      .copies()
      .then((copies) => copies.write(key, copy))
      .catch((cause: unknown) => logger.warn("feed copy could not be shared", { cause }));
    const keepAlive = await (options.keepAlive ?? resolveKeepAlive)();
    if (keepAlive) keepAlive(written);
    else await written;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const key = addressOf(url);
    if (!shared.has(key)) return options.fetch(input, init);
    const copy = await lookUp(key);
    if (copy) return respond(copy);
    const response = await options.fetch(input, init);
    if (response.ok) {
      const body = new Uint8Array(await response.arrayBuffer());
      const read = { body, readAt: Date.now() };
      if (body.byteLength > 0 && body.byteLength <= MAX_COPY_BYTES) await share(key, read);
      return new Response(body, { status: response.status, headers: response.headers });
    }
    const retryAfterMs = refusalWaitMs(response.status, response.headers);
    if (retryAfterMs === undefined) return response;
    const refusedAt = Date.now();
    for (const wait of COPY_WAITS_MS) {
      await pause(wait);
      init?.signal?.throwIfAborted();
      const winner = await lookUp(key);
      if (winner) return respond(winner);
    }
    const left = Math.max(0, Math.ceil((refusedAt + retryAfterMs - Date.now()) / 1_000));
    const headers = new Headers(response.headers);
    headers.set("Retry-After", String(left));
    return new Response(null, { status: response.status, headers });
  }) as typeof globalThis.fetch;
}
