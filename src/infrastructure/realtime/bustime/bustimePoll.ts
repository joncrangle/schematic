import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import type { BlockTripLookup, SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import { createFeedPollingFetch } from "../feedPolling";
import { fetchDecodedFeeds } from "../fetchDecodedFeeds";
import { readTimeoutMs } from "../vendorDocument";

interface PollOptions {
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  /** Null skips the shared edge copy, whose two calls a read of many documents can't afford. */
  readonly edgeCache?: null;
  /** How long a request may take, for a server that stalls or is slow. */
  readonly requestTimeoutMs?: number;
}

export interface BusTimeOptions extends PollOptions {
  readonly agencyId: string;
  readonly getSourceAgencyScope?: SourceAgencyScopeLookup;
  readonly getTripsByBlockStart?: BlockTripLookup;
}

/** One shared, cached read whose observation time is the response's own clock. */
export async function pollBusTime<T>(
  feed: Extract<RealtimeFeedConfig, { kind: "bustime" | "route_stop_etas" }>,
  url: string,
  options: PollOptions,
  decode: (bytes: Uint8Array, observedAt: number) => T,
): Promise<{ document: T; observedAt: number }> {
  const now = options.now ?? Date.now;
  let observedAt = now();
  const pollingFetch = createFeedPollingFetch(
    [
      {
        ...feed,
        url,
        pollIntervalSeconds: feed.pollIntervalSeconds ?? 30,
        timeoutMs: options.requestTimeoutMs,
      },
    ],
    {
      now,
      devProxyOrigin: options.devProxyOrigin,
      edgeCache: options.edgeCache,
      fetch: (async (input, init) => {
        const response = await options.fetch(input, init);
        if (Number.isFinite(Date.parse(response.headers.get("Date") ?? ""))) return response;
        const headers = new Headers(response.headers);
        headers.set("Date", new Date(now()).toUTCString());
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }) as typeof fetch,
    },
  );
  const result = await Effect.runPromise(
    fetchDecodedFeeds(
      [
        {
          url,
          auth: feed.auth,
          format: feed.format,
          devProxyPrefix: feed.devProxyPrefix,
          decode: (bytes) =>
            Effect.try(() => ({ document: decode(bytes, observedAt), observedAt })),
          mapError: (cause) => cause,
        },
      ],
      {
        fetch: (async (input, init) => {
          const response = await pollingFetch(input, init);
          observedAt = Date.parse(response.headers.get("Date")!);
          return response;
        }) as typeof fetch,
        getSecret: options.getSecret,
        devProxyOrigin: options.devProxyOrigin,
        attempts: 1,
        timeoutMs: readTimeoutMs(options),
      },
    ),
  );
  if (!result.usable.length) throw result.firstError ?? new Error("BusTime poll failed");
  return result.usable[0];
}
