import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";

const feeds = [{ url: "https://polling.example.test/trips", pollIntervalSeconds: 60 }];

describe("declared feed polling", () => {
  it("shares one upstream document across consumers until the interval expires", async () => {
    let now = 1_000;
    const upstream = vi.fn(async () => new Response("predictions"));
    const cache = new Map();
    const first = createFeedPollingFetch(feeds, { fetch: upstream, now: () => now, memory: cache });
    const second = createFeedPollingFetch(feeds, { fetch: upstream, now: () => now, memory: cache });
    const responses = await Promise.all([first(feeds[0].url), second(feeds[0].url)]);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      "predictions", "predictions",
    ]);
    now += 59_999;
    expect(await (await second(feeds[0].url)).text()).toBe("predictions");
    expect(upstream).toHaveBeenCalledTimes(1);
    now += 1;
    await first(feeds[0].url);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("refreshes recency when a fresh document is reused", async () => {
    const memory = new Map();
    const fetch = createFeedPollingFetch(feeds, {
      fetch: vi.fn(async () => new Response("document")),
      memory,
    });
    await fetch(`${feeds[0].url}?apikey=one`);
    const [first] = [...memory.keys()];
    await fetch(`${feeds[0].url}?apikey=two`);
    await fetch(`${feeds[0].url}?apikey=one`);
    expect([...memory.keys()].at(-1)).toBe(first);
  });

  it("moves a re-polled document to the most recent position", async () => {
    let now = 1_000;
    const memory = new Map();
    const fetch = createFeedPollingFetch(feeds, {
      fetch: vi.fn(async () => new Response("document")),
      now: () => now,
      memory,
    });
    await fetch(`${feeds[0].url}?apikey=one`);
    const [first] = [...memory.keys()];
    await fetch(`${feeds[0].url}?apikey=two`);
    now += 60_000;
    await fetch(`${feeds[0].url}?apikey=one`);
    expect([...memory.keys()].at(-1)).toBe(first);
  });

  it("keeps credentials, POST bodies, and undeclared requests separate", async () => {
    const upstream = vi.fn(async () => new Response("document"));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
    for (const key of ["one", "two", "one"]) {
      await fetch(`${feeds[0].url}?apikey=${key}`);
    }
    await fetch(feeds[0].url, { method: "POST", body: "stop=one" });
    await fetch(feeds[0].url, { method: "POST", body: "stop=two" });
    await fetch("https://polling.example.test/other");
    await fetch("https://polling.example.test/other");
    expect(upstream).toHaveBeenCalledTimes(6);
  });

  it("returns upstream failures during the cooldown and retries at the next interval", async () => {
    let now = 0;
    const upstream = vi.fn().mockResolvedValueOnce(new Response("limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, now: () => now, memory: new Map() });
    expect((await fetch(feeds[0].url)).status).toBe(429);
    expect((await fetch(feeds[0].url)).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(1);
    now = 60_000;
    expect(await (await fetch(feeds[0].url)).text()).toBe("recovered");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("retries immediately after a read that produced no upstream document", async () => {
    const upstream = vi.fn().mockRejectedValueOnce(new TypeError("network lost"))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, now: () => 0, memory: new Map() });
    await expect(fetch(feeds[0].url)).rejects.toThrow("network lost");
    expect(await (await fetch(feeds[0].url)).text()).toBe("recovered");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("matches authenticated dev-proxy and per-stop URLs without caching other hosts", async () => {
    const upstream = vi.fn(async () => new Response("document"));
    const fetch = createFeedPollingFetch([
      { url: "https://operator.example.test/stops/{stopId}", devProxyPrefix: "/__dev/operator", pollIntervalSeconds: 30 },
    ], { fetch: upstream, devProxyOrigin: "https://localhost:3000", memory: new Map() });
    for (let i = 0; i < 2; i += 1) {
      await fetch("https://localhost:3000/__dev/operator/stops/123?key=synthetic");
      await fetch("https://unrelated.example.test/stops/123");
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });
});

it("isolates consumer cancellation from the upstream poll", async () => {
  let finish!: (response: Response) => void;
  const upstream = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
  const first = new AbortController();
  const aborted = fetch(feeds[0].url, { signal: first.signal }).catch(() => "aborted");
  const remaining = fetch(feeds[0].url);
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
  first.abort();
  finish(new Response("predictions"));
  expect(await aborted).toBe("aborted");
  expect(await (await remaining).text()).toBe("predictions");
  expect(await (await fetch(feeds[0].url)).text()).toBe("predictions");
});

it("reuses the same wire observation when conditional validators appear", async () => {
  const upstream = vi.fn(async () => new Response("predictions", { headers: { ETag: "v1" } }));
  const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
  await fetch(feeds[0].url);
  expect(await (await fetch(feeds[0].url, { headers: { "If-None-Match": "v1" } })).text()).toBe("predictions");
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("evicts an observation when the production decoder rejects it", async () => {
  const { Effect } = await import("effect");
  const { fetchDecodedFeeds } = await import("~/infrastructure/realtime/fetchDecodedFeeds");
  const upstream = vi.fn().mockResolvedValueOnce(new Response("broken"))
    .mockResolvedValueOnce(new Response("valid"));
  const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
  const query = () => Effect.runPromise(fetchDecodedFeeds([{
    url: feeds[0].url,
    decode: (bytes) => new TextDecoder().decode(bytes) === "valid" ? Effect.succeed("valid") : Effect.fail(new Error("torn")),
    mapError: (cause) => cause,
  }], { fetch }));
  expect((await query()).usable).toEqual([]);
  expect((await query()).usable).toEqual(["valid"]);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("keeps polling cache reads and writes inside the caller's invocation budget", async () => {
  const { createCloudflareInvocationIo } = await import("~/infrastructure/http/InvocationIo");
  const { createFakeConditionalCache } = await import("../helpers/fake-conditional-cache");
  const { makeTestProvider } = await import("../helpers/agency-fixtures");
  const scoped = createFakeConditionalCache();
  const global = createFakeConditionalCache();
  vi.stubGlobal("caches", { default: global.cache });
  const upstream = vi.fn(async () => new Response(new Uint8Array([10, 5, 10, 3, 50, 46, 48])));
  const io = createCloudflareInvocationIo({ fetch: upstream, cache: scoped.cache, limit: 6 });
  try {
    const provider = makeTestProvider({ alerts: [{ type: "gtfs-rt", url: "https://budget.example.test/alerts", format: "protobuf", pollIntervalSeconds: 60 }] });
    const snapshot = await provider.snapshot!.get({ fetch: io.fetch, now: Date.now, alertConditionalCache: io.cache });
    expect(snapshot.freshness).toBe("live");
    expect(global.operations()).toHaveLength(0);
    expect(scoped.operations().length + upstream.mock.calls.length).toBe(6 - io.budget.remaining);
  } finally { vi.unstubAllGlobals(); }
});

it("lets a new invocation recover after another invocation exhausts its budget", async () => {
  const { createCloudflareInvocationIo } = await import("~/infrastructure/http/InvocationIo");
  const { createFakeConditionalCache } = await import("../helpers/fake-conditional-cache");
  const { makeTestProvider } = await import("../helpers/agency-fixtures");
  const upstream = vi.fn(async () => new Response(new Uint8Array([10, 5, 10, 3, 50, 46, 48])));
  const cache = createFakeConditionalCache();
  const provider = makeTestProvider({ alerts: [{ type: "gtfs-rt", url: "https://recovery.example.test/alerts", format: "protobuf", pollIntervalSeconds: 60 }] });
  const exhausted = createCloudflareInvocationIo({ fetch: upstream, cache: cache.cache, limit: 2 });
  await expect(provider.snapshot!.get({ fetch: exhausted.fetch, now: Date.now, alertConditionalCache: exhausted.cache })).rejects.toThrow();
  const next = createCloudflareInvocationIo({ fetch: upstream, cache: cache.cache, limit: 50 });
  const snapshot = await provider.snapshot!.get({ fetch: next.fetch, now: Date.now, alertConditionalCache: next.cache });
  expect(snapshot.freshness).toBe("live");
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("shares a sliding upstream request budget across provider ports without charging cached stops", async () => {
  let now = 1000;
  const upstream = vi.fn(async () => new Response("board"));
  const memory = new Map();
  const feeds = [
    { url: "https://budget.test/stops/{stopId}", pollIntervalSeconds: 60, requestsPerMinute: 2 },
  ];
  const first = createFeedPollingFetch(feeds, { fetch: upstream, memory, now: () => now });
  const second = createFeedPollingFetch(feeds, { fetch: upstream, memory, now: () => now });
  await first("https://budget.test/stops/1");
  await second("https://budget.test/stops/1");
  await second("https://budget.test/stops/2");
  expect((await first("https://budget.test/stops/3")).status).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(2);
  now += 60000;
  expect((await second("https://budget.test/stops/3")).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(3);
});

describe("transient upstream failures", () => {
  const readText = (bytes: Uint8Array) => Effect.succeed(new TextDecoder().decode(bytes));
  const query = (fetch: typeof globalThis.fetch, attempts = 1) =>
    Effect.runPromise(
      fetchDecodedFeeds([{ url: feeds[0].url, decode: readText, mapError: (cause) => cause }], {
        fetch,
        attempts,
        retryDelayMs: 0,
      }),
    );

  it.each([502, 503, 521, 524])("lets a retry reach the wire after a %i", async (status) => {
    const upstream = vi.fn().mockResolvedValueOnce(new Response("down", { status }))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, now: () => 0, memory: new Map() });
    expect((await query(fetch, 2)).usable).toEqual(["recovered"]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("shares one failed read between concurrent callers, then polls again", async () => {
    let fail!: (response: Response) => void;
    const upstream = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { fail = resolve; }))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, now: () => 0, memory: new Map() });
    const first = fetch(feeds[0].url);
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    const second = fetch(feeds[0].url);
    // The joining caller hashes its key asynchronously before it can see the pending poll.
    await new Promise((resolve) => setTimeout(resolve, 50));
    fail(new Response("down", { status: 521 }));
    expect((await Promise.all([first, second])).map((response) => response.status)).toEqual([521, 521]);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await (await fetch(feeds[0].url)).text()).toBe("recovered");
  });

  it("serves the document another isolate cached after this isolate's wire read failed", async () => {
    const edge = createFakeConditionalCache().cache;
    const failing = vi.fn(async () => new Response("down", { status: 521 }));
    const healthy = vi.fn(async () => new Response("predictions"));
    const badIsolate = createFeedPollingFetch(feeds, { fetch: failing, now: () => 0, memory: new Map(), edgeCache: edge });
    const goodIsolate = createFeedPollingFetch(feeds, { fetch: healthy, now: () => 0, memory: new Map(), edgeCache: edge });
    expect((await query(badIsolate)).usable).toEqual([]);
    expect((await query(goodIsolate)).usable).toEqual(["predictions"]);
    expect((await query(badIsolate)).usable).toEqual(["predictions"]);
  });

  it("holds an upstream rate limit for the interval", async () => {
    const upstream = vi.fn(async () => new Response("limited", { status: 429 }));
    const fetch = createFeedPollingFetch(feeds, { fetch: upstream, now: () => 0, memory: new Map() });
    await fetch(feeds[0].url);
    expect((await fetch(feeds[0].url)).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("reads again once the local request budget refills inside the interval", async () => {
    let now = 0;
    const upstream = vi.fn(async () => new Response("board"));
    const budgeted = [{ url: "https://budget.test/trips", pollIntervalSeconds: 300, requestsPerMinute: 1 }];
    const fetch = createFeedPollingFetch(budgeted, { fetch: upstream, now: () => now, memory: new Map() });
    await fetch("https://budget.test/trips?a=1");
    expect((await fetch("https://budget.test/trips?a=2")).status).toBe(429);
    now = 60_000;
    expect((await fetch("https://budget.test/trips?a=2")).status).toBe(200);
  });
});

it("reads the shared alert copy when this isolate's own alert fetch fails", async () => {
  const global = createFakeConditionalCache();
  vi.stubGlobal("caches", { default: global.cache });
  const source = { type: "gtfs-rt", url: "https://edge-alerts.example.test/alerts", format: "protobuf", pollIntervalSeconds: 60 } as const;
  const alertsOnly = async (fetch: typeof globalThis.fetch) => {
    vi.resetModules();
    const { makeTestProvider } = await import("../helpers/agency-fixtures");
    return makeTestProvider({ alerts: [source] }).snapshot!.get({ fetch, now: Date.now });
  };
  try {
    const healthy = vi.fn(async () => new Response(new Uint8Array([10, 5, 10, 3, 50, 46, 48])));
    expect((await alertsOnly(healthy)).freshness).toBe("live");
    const failing = vi.fn(async () => new Response("down", { status: 521 }));
    expect((await alertsOnly(failing)).freshness).toBe("live");
    expect(failing).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
