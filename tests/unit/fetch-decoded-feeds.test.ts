import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_FEED_RESPONSE_BYTES,
  fetchDecodedFeeds,
  MAX_FETCH_ATTEMPTS,
  retryDelayForAttempt,
  type DecodedFeedRequest,
} from "~/infrastructure/realtime/fetchDecodedFeeds";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";

type TestError = { readonly source: string; readonly message: string };

function request(
  url: string,
  overrides?: Partial<DecodedFeedRequest<string, TestError>>,
): DecodedFeedRequest<string, TestError> {
  return {
    url,
    format: "protobuf",
    decode: (body) => Effect.succeed(`decoded:${new TextDecoder().decode(body)}`),
    mapError: (cause) => ({
      source: url,
      message: cause instanceof Error ? cause.message : String(cause),
    }),
    ...overrides,
  };
}

function stubFetch(responses: Response[]): {
  fetch: typeof fetch;
  calls: { url: string; init?: RequestInit }[];
} {
  const calls: { url: string; init?: RequestInit }[] = [];
  const queue = [...responses];
  let lastResponse: Response | undefined;
  const fetch: typeof globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next) {
      lastResponse = next;
      return next;
    }
    if (!lastResponse) throw new Error("No stub response configured");
    return new Response(null, {
      status: lastResponse.status,
      statusText: lastResponse.statusText,
      headers: lastResponse.headers,
    });
  }) as typeof fetch;
  return { fetch, calls };
}

const ok = (text: string): Response => new Response(text, { status: 200 });
const status = (code: number): Response => new Response("upstream", { status: code });

describe("fetchDecodedFeeds (shared ingestion kernel)", () => {
  it("retries a retryable status and succeeds on the next attempt", async () => {
    const { fetch, calls } = stubFetch([status(500), ok("recovered")]);
    const result = await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/a")], {
        fetch,
        attempts: 2,
        retryDelayMs: 0,
      }),
    );

    expect(result.usable).toEqual(["decoded:recovered"]);
    expect(result.firstError).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("never retries a 429 rate-limit, even with attempts remaining", async () => {
    const { fetch, calls } = stubFetch([status(429)]);
    const result = await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/a")], {
        fetch,
        attempts: 3,
        retryDelayMs: 0,
      }),
    );

    expect(result.usable).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("waits once for a host that says when to ask again, if the caller has nothing to show", async () => {
    vi.useFakeTimers();
    try {
      const refused = () => new Response(null, { status: 429, headers: { "Retry-After": "4" } });
      const read = async (hasNothing: boolean, ...answers: Response[]) => {
        const { fetch, calls } = stubFetch(answers);
        const startedAt = Date.now();
        const result = Effect.runPromise(
          fetchDecodedFeeds([request("https://feeds.example.test/a")], {
            fetch,
            attempts: 3,
            waitsWhenRefused: async () => hasNothing,
          }),
        ).then(({ usable }) => ({ usable, calls: calls.length, waited: Date.now() - startedAt }));
        await vi.runAllTimersAsync();
        return result;
      };

      expect(await read(true, refused(), ok("now"))).toEqual({
        usable: ["decoded:now"],
        calls: 2,
        waited: 4_200,
      });
      expect(await read(true, refused(), refused())).toMatchObject({ usable: [], calls: 2 });
      expect(await read(false, refused())).toEqual({ usable: [], calls: 1, waited: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps attempts and jitters retry delays within the configured ceiling", async () => {
    const { fetch, calls } = stubFetch([status(500)]);
    await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/a")], {
        fetch,
        attempts: 99,
        retryDelayMs: 0,
      }),
    );

    expect(calls).toHaveLength(MAX_FETCH_ATTEMPTS);
    expect(retryDelayForAttempt(0, 100, 1_000, () => 0)).toBe(50);
    expect(retryDelayForAttempt(0, 100, 1_000, () => 0.99)).toBe(99);
    expect(retryDelayForAttempt(9, 5_000, 1_000, () => 1)).toBe(1_000);
  });

  it("does not follow redirects for authenticated feed requests", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, {
        status: 302,
        headers: { Location: "https://redirect.example.test/collect" },
      });
    }) as typeof globalThis.fetch;

    const result = await Effect.runPromise(
      fetchDecodedFeeds(
        [
          request("https://feeds.example.test/authorized", {
            auth: { type: "header", headerName: "X-Feed-Key", secretName: "FEED_TEST_KEY" },
          }),
        ],
        { fetch, getSecret: () => "private-test-value", attempts: 3, retryDelayMs: 0 },
      ),
    );

    expect(result.usable).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(new Headers(calls[0]?.init?.headers).get("X-Feed-Key")).toBe("private-test-value");
    expect(calls.map((call) => call.url)).not.toContain("https://redirect.example.test/collect");
  });

  it.each([
    [undefined, "private-test-value"],
    ["Bearer" as const, "Bearer private-test-value"],
  ])("sends a header key under scheme %s and no other new header", async (scheme, expected) => {
    const { fetch, calls } = stubFetch([ok("feed")]);
    await Effect.runPromise(
      fetchDecodedFeeds(
        [
          request("https://feeds.example.test/authorized", {
            auth: {
              type: "header",
              headerName: "Authorization",
              secretName: "FEED_TEST_KEY",
              ...(scheme ? { scheme } : {}),
            },
          }),
        ],
        { fetch, getSecret: () => "private-test-value" },
      ),
    );
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("Authorization")).toBe(expected);
    expect([...headers.keys()]).toEqual(["accept", "authorization", "user-agent"]);
  });

  it("cancels and rejects a response body larger than the bounded feed cap", async () => {
    let cancelled = false;
    const decode = vi.fn((bytes: Uint8Array) => Effect.succeed(String(bytes.byteLength)));
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(DEFAULT_MAX_FEED_RESPONSE_BYTES));
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    ) as typeof globalThis.fetch;

    const result = await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/large", { decode })], { fetch }),
    );

    expect(result.usable).toEqual([]);
    expect(result.firstError?.message).toContain("exceeded");
    expect(decode).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
  });

  it("aborts a hung upstream fetch and reports a timeout", async () => {
    let aborted = false;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      await new Promise<never>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error("test fetch did not receive an abort signal");
        const onAbort = () => {
          aborted = true;
          reject(new Error("aborted"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      throw new Error("unreachable");
    }) as unknown as typeof fetch;

    const result = await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/hung")], {
        fetch: fetchImpl,
        timeoutMs: 10,
      }),
    );

    expect(aborted).toBe(true);
    expect(result.usable).toEqual([]);
    expect(result.firstError?.message).toContain("Timed out after 10ms");
  });

  it("redacts secret query values from transport failure messages", async () => {
    const { fetch } = stubFetch([status(500)]);
    const result = await Effect.runPromise(
      fetchDecodedFeeds(
        [
          request("https://upstream.example.test/gtfs?key=secret-value", {
            auth: { type: "query_param", parameterName: "key", secretName: "FEED_KEY" },
          }),
        ],
        { fetch, getSecret: () => "secret-value" },
      ),
    );

    expect(result.firstError?.message).not.toContain("secret-value");
    expect(result.firstError?.message).toContain("key=");
  });
});

describe("fetchDecodedFeeds (request method and body)", () => {
  it("leaves method and body unset when a feed declares neither", async () => {
    const { fetch, calls } = stubFetch([ok("a")]);
    await Effect.runPromise(
      fetchDecodedFeeds([request("https://feeds.example.test/gtfs-rt")], { fetch }),
    );

    const init = calls[0]?.init ?? {};
    expect("method" in init).toBe(false);
    expect("body" in init).toBe(false);
  });
});

describe("fetchDecodedFeeds (conditional fetch)", () => {
  const URL = "https://feeds.example.test/conditional";

  /** A programmed upstream: one response per poll, recording what it saw. */
  function scriptedUpstream(script: Response[]): {
    fetch: typeof fetch;
    sentValidators: (string | null)[];
  } {
    const queue = [...script];
    const sentValidators: (string | null)[] = [];
    const fetch: typeof globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sentValidators.push(new Headers(init?.headers).get("If-None-Match"));
      const next = queue.shift();
      if (!next) throw new Error("upstream script exhausted");
      return next;
    }) as typeof fetch;
    return { fetch, sentValidators };
  }

  function decodedValue(text: string): { readonly text: string; readonly at: number } {
    return { text, at: -1 };
  }

  function conditionalTestRequest(
    decode: (bytes: Uint8Array) => Effect.Effect<{ text: string; at: number }, unknown>,
  ): DecodedFeedRequest<{ text: string; at: number }, TestError> {
    return {
      url: URL,
      cacheIdentity: "test-decoder-v1",
      decode,
      mapError: (cause) => ({
        source: URL,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    };
  }

  it("decodes an unchanged page again at a quarter hour or a time it states, and a changed one at once", async () => {
    const { cache } = createFakeConditionalCache();
    const START = Date.parse("2026-03-03T14:00:00Z");
    const stated = 120_000;
    let now = 0;
    const decode = vi.fn((bytes: Uint8Array) =>
      Effect.succeed({
        text: new TextDecoder().decode(bytes),
        at: now,
        ends: stated > now ? [START + stated] : [],
      }),
    );
    const unchanged = () => new Response(null, { status: 304 });
    const { fetch, sentValidators } = scriptedUpstream([
      new Response("v1", { headers: { ETag: '"e1"' } }),
      ...Array.from({ length: 5 }, unchanged),
      new Response("v2", { headers: { ETag: '"e2"' } }),
      unchanged(),
    ]);
    const polls: [string | undefined, number][] = [];
    for (now of [7, 119_999, 120_000, 120_007, 899_999, 900_007, 900_008, 900_009]) {
      const { usable } = await Effect.runPromise(
        fetchDecodedFeeds([conditionalTestRequest(decode)], {
          fetch,
          conditionalStore: { cache, now: () => START + now },
        }),
      );
      polls.push([usable[0]?.text, decode.mock.calls.length]);
    }
    expect(polls).toEqual([
      ["v1", 1],
      ["v1", 1],
      ["v1", 2],
      // Read on a whole second, which the page may itself state.
      ["v1", 3],
      ["v1", 3],
      ["v1", 4],
      ["v2", 5],
      ["v2", 5],
    ]);
    expect(sentValidators).toEqual([null, ...Array(6).fill('"e1"'), '"e2"']);
  });

  it("decodes an unchanged page again in a new build", async () => {
    const { cache } = createFakeConditionalCache();
    const { fetch } = scriptedUpstream([
      new Response("page", { headers: { ETag: '"same"' } }),
      ...[1, 2].map(() => new Response(null, { status: 304 })),
    ]);
    const readIn = async (build: number) => {
      vi.stubGlobal("__SCHEMATIC_APP_BUILD_GENERATION__", build);
      vi.resetModules();
      const kernel = await import("~/infrastructure/realtime/fetchDecodedFeeds");
      const request = conditionalTestRequest(() => Effect.succeed(decodedValue(`build ${build}`)));
      const { usable } = await Effect.runPromise(
        kernel.fetchDecodedFeeds([request], {
          fetch,
          conditionalStore: { cache, now: () => 1_007 },
        }),
      );
      return usable[0]?.text;
    };
    expect([await readIn(1), await readIn(1), await readIn(2)]).toEqual([
      "build 1",
      "build 1",
      "build 2",
    ]);
    vi.unstubAllGlobals();
  });

  it("keeps no copy of a page from a shared poll, which never sends validators", async () => {
    const fake = createFakeConditionalCache();
    const upstream = (async () =>
      new Response("shared page", { headers: { ETag: '"same"' } })) as typeof globalThis.fetch;
    const fetch = createFeedPollingFetch([{ url: URL, pollIntervalSeconds: 60 }], {
      fetch: upstream,
      memory: new Map(),
      edgeCache: null,
    });
    const request = conditionalTestRequest(() => Effect.succeed(decodedValue("read")));
    await Effect.runPromise(
      fetchDecodedFeeds([request], {
        fetch,
        conditionalStore: { cache: fake.cache, now: () => 7 },
      }),
    );
    const [stored] = fake.storedUrls();
    expect(await (await fake.cache.match(stored!))?.text()).not.toContain("shared page");
  });

  it.each([
    { page: "too large to keep", body: "x".repeat(2 * 1024 * 1024 + 1) },
    { page: "in another encoding", body: new Uint8Array([0x63, 0x61, 0x66, 0xe9]) },
    { page: "with a nonce", body: '{"ajax_nonce":"0a1b2c3d4e"}' },
    { page: "with a CSRF token", body: '<meta name="csrf-token" content="0a1b2c3d4e">' },
    {
      page: "with an anti-forgery field",
      body: '<input value="0a1b2c3d4e" type="hidden" name="__RequestVerificationToken">',
    },
  ])("asks in full again for a page $page", async ({ body }) => {
    const { cache } = createFakeConditionalCache();
    const { fetch, sentValidators } = scriptedUpstream(
      [1, 2].map(() => new Response(body, { headers: { ETag: '"same"' } })),
    );
    const request = conditionalTestRequest(() => Effect.succeed(decodedValue("read")));
    for (const _ of [1, 2])
      await Effect.runPromise(
        fetchDecodedFeeds([request], { fetch, conditionalStore: { cache, now: () => 1_000 } }),
      );
    expect(sentValidators).toEqual([null, null]);
  });

  it("fails a feed whose header time runs past the end of the reply", async () => {
    const request = conditionalTestRequest(() => Effect.fail(new Error("Bad feed")));
    const result = await Effect.runPromise(
      fetchDecodedFeeds([{ ...request, isClockFree: true }], {
        fetch: async () => new Response(new Uint8Array([10, 3, 24, 255, 255])),
        conditionalStore: { cache: createFakeConditionalCache().cache, now: () => 1_000 },
      }),
    );
    expect(result.firstError).toBeDefined();
  });

  it("fails honestly when a 304 arrives with nothing cached", async () => {
    const fake = createFakeConditionalCache();
    const seen: unknown[] = [];
    const fetch: typeof globalThis.fetch = (async () =>
      new Response(null, { status: 304 })) as typeof fetch;

    const result = await Effect.runPromise(
      fetchDecodedFeeds(
        [
          request(URL, {
            mapError: (cause) => {
              seen.push(cause);
              return { source: URL, message: "mapped" };
            },
          }),
        ],
        { fetch, conditionalStore: { cache: fake.cache, now: () => 1_000 } },
      ),
    );

    expect(result.usable).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ status: 304 });
  });
  it.each([
    {
      name: "decoder configuration",
      before: { cacheIdentity: "decoder-v1-zone-a" },
      after: { cacheIdentity: "decoder-v1-zone-b" },
    },
    {
      name: "representation",
      before: { format: "json" as const },
      after: { format: "protobuf" as const },
    },
  ])(
    "isolates cached decoded values by $name without exposing credentials",
    async ({ before, after }) => {
      const fake = createFakeConditionalCache();
      const decode = vi.fn((bytes: Uint8Array) =>
        Effect.succeed(decodedValue(new TextDecoder().decode(bytes))),
      );
      const { fetch, sentValidators } = scriptedUpstream([
        new Response("first", { headers: { ETag: '"one"' } }),
        new Response("second", { headers: { ETag: '"two"' } }),
      ]);
      for (const overrides of [before, after]) {
        await Effect.runPromise(
          fetchDecodedFeeds([{ ...conditionalTestRequest(decode), ...overrides }], {
            fetch,
            conditionalStore: { cache: fake.cache, now: () => 1_000 },
          }),
        );
      }
      expect(sentValidators).toEqual([null, null]);
      expect(decode).toHaveBeenCalledTimes(2);
      expect(fake.storedUrls()).toHaveLength(2);
      for (const key of fake.storedUrls()) {
        expect(key).toMatch(/^https:\/\/conditional-feed\.schematic\.invalid\/v2\/[a-f0-9]{64}$/);
      }
    },
  );

  it("fetches normally on a cache miss with conditional cache available=false", async () => {
    const fake = createFakeConditionalCache();
    const decode = vi.fn((bytes: Uint8Array) =>
      Effect.succeed(decodedValue(new TextDecoder().decode(bytes))),
    );
    const fetch = vi.fn(async () => new Response("upstream")) as unknown as typeof globalThis.fetch;
    const result = await Effect.runPromise(
      fetchDecodedFeeds([conditionalTestRequest(decode)], {
        fetch,
        maxCacheAgeMs: 60_000,
      }),
    );
    expect(result.usable).toEqual([{ text: "upstream", at: -1 }]);
    expect(result.firstError).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(fake.operations().map(({ type }) => type)).toEqual([]);
  });
  it("keeps live feeds usable when cache match rejects", async () => {
    const fake = createFakeConditionalCache();
    vi.spyOn(fake.cache, "match").mockRejectedValue(new Error("cache unavailable"));
    const fetch = vi.fn(
      async () => new Response("first", { headers: { ETag: '"one"' } }),
    ) as unknown as typeof globalThis.fetch;
    const result = await Effect.runPromise(
      fetchDecodedFeeds([conditionalTestRequest(() => Effect.succeed(decodedValue("first")))], {
        fetch,
        conditionalStore: { cache: fake.cache, now: () => 1_000 },
      }),
    );
    expect(result.usable).toEqual([{ text: "first", at: -1 }]);
    expect(result.firstError).toBeUndefined();
  });

  it.each(["put"] as const)("keeps live feeds usable when cache %s rejects", async (operation) => {
    const fake = createFakeConditionalCache();
    vi.spyOn(fake.cache, operation).mockRejectedValue(new Error("cache unavailable"));
    const fetch = vi.fn(
      async () => new Response("first", { headers: { ETag: '"one"' } }),
    ) as unknown as typeof globalThis.fetch;
    const result = await Effect.runPromise(
      fetchDecodedFeeds([conditionalTestRequest(() => Effect.succeed(decodedValue("first")))], {
        fetch,
        conditionalStore: { cache: fake.cache, now: () => 1_000 },
      }),
    );
    expect(result.usable).toEqual([{ text: "first", at: -1 }]);
    expect(result.firstError).toBeUndefined();
  });

  it("updates response staleness on 200 and 304 while preserving decoded source timestamps", async () => {
    const fake = createFakeConditionalCache();
    const { fetch } = scriptedUpstream([
      new Response("first", { headers: { ETag: '"one"' } }),
      new Response(null, { status: 304, headers: { Warning: '110 proxy "Response is stale"' } }),
      new Response(null, { status: 304 }),
    ]);
    const decode = vi.fn((bytes: Uint8Array) =>
      Effect.succeed({ text: new TextDecoder().decode(bytes), at: 99, stale: false }),
    );
    const request = {
      url: URL,
      cacheIdentity: "response-state-v1",
      decode,
      mapError: (cause: unknown) => ({ source: URL, message: String(cause) }),
      onResponse: (value: { text: string; at: number; stale: boolean }, response: Response) => ({
        ...value,
        stale: response.headers.has("Warning"),
      }),
    };
    const options = { fetch, conditionalStore: { cache: fake.cache, now: () => 1_000 } };
    const first = await Effect.runPromise(fetchDecodedFeeds([request], options));
    expect(first.usable).toEqual([{ text: "first", at: 99, stale: false }]);
    const second = await Effect.runPromise(fetchDecodedFeeds([request], options));
    expect(second.usable).toEqual([{ text: "first", at: 99, stale: true }]);
    const staleCached = await Effect.runPromise(
      fetchDecodedFeeds([request], { ...options, maxCacheAgeMs: 60_000 }),
    );
    expect(staleCached.usable).toEqual(second.usable);
    const third = await Effect.runPromise(fetchDecodedFeeds([request], options));
    expect(third.usable).toEqual([{ text: "first", at: 99, stale: false }]);
    const healthyCached = await Effect.runPromise(
      fetchDecodedFeeds([request], { ...options, maxCacheAgeMs: 60_000 }),
    );
    expect(healthyCached.usable).toEqual(third.usable);
  });
});
