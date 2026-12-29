import * as Effect from "effect/Effect";
import type { FeedAuth } from "~/agencies/types";
import { fetchDecodedFeeds } from "./fetchDecodedFeeds";
import { createFeedPollingFetch } from "./feedPolling";

const EMPTY_BODY = Symbol("empty vendor body");

export interface VendorOptions {
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly devProxyOrigin?: string;
  readonly getSecret?: (name: string) => string | undefined;
  /** Null skips the shared edge copy, whose two calls a read of many documents can't afford. */
  readonly edgeCache?: null;
  /** How long a request may take, for a server that stalls or is slow. */
  readonly requestTimeoutMs?: number;
}
/** Outlasts the poll it waits on, so the reader learns why the poll failed. */
export const readTimeoutMs = ({
  requestTimeoutMs,
}: Pick<VendorOptions, "requestTimeoutMs">): number =>
  requestTimeoutMs === undefined ? 8000 : requestTimeoutMs + 500;

/** Cache dynamic vendor requests with the same byte limits and failure policy as declared feeds. */
export async function readVendorDocument(
  options: VendorOptions,
  url: string,
  request: {
    readonly interval?: number;
    readonly requestsPerMinute?: number;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly text?: boolean;
    readonly form?: string;
    readonly emptyOn204?: boolean;
    readonly auth?: FeedAuth;
    readonly observeResponse?: (response: Response) => void;
  } = {},
): Promise<unknown> {
  const pollingFetch = createFeedPollingFetch(
    [
      {
        url,
        pollIntervalSeconds: request.interval ?? 30,
        requestsPerMinute: request.requestsPerMinute,
        timeoutMs: options.requestTimeoutMs,
      },
    ],
    options,
  );
  const result = await Effect.runPromise(
    fetchDecodedFeeds(
      [
        {
          url,
          auth: request.auth,
          format: "json",
          headers: request.form
            ? { ...request.headers, "Content-Type": "application/x-www-form-urlencoded" }
            : request.body === undefined
              ? request.headers
              : { ...request.headers, "Content-Type": "application/json" },
          ...(request.body === undefined && request.form === undefined
            ? {}
            : { method: "POST" as const, body: request.form ?? JSON.stringify(request.body) }),
          decode: (bytes) =>
            Effect.try(() => {
              if (bytes.length === 0 && request.emptyOn204) return EMPTY_BODY;
              const text = new TextDecoder().decode(bytes);
              return request.text ? text : (JSON.parse(text) as unknown);
            }),
          onResponse: (value, response) => {
            request.observeResponse?.(response);
            if (value !== EMPTY_BODY) return value;
            if (response.status === 204) return [];
            throw new Error("Unrecognized empty vendor document");
          },
          mapError: (cause) => cause,
        },
      ],
      {
        fetch: pollingFetch,
        getSecret: options.getSecret,
        attempts: 1,
        timeoutMs: readTimeoutMs(options),
      },
    ),
  );
  if (!result.usable.length) throw result.firstError ?? new Error("Incomplete vendor document");
  return result.usable[0];
}
