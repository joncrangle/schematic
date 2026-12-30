import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";

const feeds = [{ url: "https://polling.example.test/trips", pollIntervalSeconds: 60 }];

describe("declared feed polling", () => {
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
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(new Response("limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, {
      fetch: upstream,
      now: () => now,
      memory: new Map(),
    });
    expect((await fetch(feeds[0].url)).status).toBe(429);
    expect((await fetch(feeds[0].url)).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(1);
    now = 60_000;
    expect(await (await fetch(feeds[0].url)).text()).toBe("recovered");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("holds back only the slow document where its feed says the host computes each one", async () => {
    const asked: (() => void)[] = [];
    const upstream = vi.fn(
      () =>
        new Promise<Response>((_, reject) => {
          asked.push(() => reject(new DOMException("timed out", "TimeoutError")));
        }),
    );
    const boards = "https://polling.example.test/boards";
    const poll = createFeedPollingFetch(
      [{ url: boards, pollIntervalSeconds: 60, timeoutHoldsHost: false }],
      { fetch: upstream as unknown as typeof globalThis.fetch, now: () => 0, memory: new Map() },
    );
    const first = poll(`${boards}?stop=1`).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]!();
    expect(await first).toBe("timed out");
    await expect(poll(`${boards}?stop=1`)).rejects.toThrow("did not answer");
    void poll(`${boards}?stop=2`).catch(() => {});
    await vi.waitFor(() => expect(asked).toHaveLength(2));
  });

  it("answers at once after a source times out, and asks again after half a minute", async () => {
    let now = 0;
    const positions = "https://polling.example.test/positions";
    const pending: { url: string; time: () => void; answer: () => void }[] = [];
    const upstream = vi.fn(
      (url: string) =>
        new Promise<Response>((answer, reject) => {
          pending.push({
            url,
            time: () => reject(new DOMException("timed out", "TimeoutError")),
            answer: () => answer(new Response("answered")),
          });
        }),
    );
    const poll = createFeedPollingFetch([...feeds, { url: positions, pollIntervalSeconds: 5 }], {
      fetch: upstream as unknown as typeof globalThis.fetch,
      now: () => now,
      memory: new Map(),
    });
    const start = async (url: string) => {
      const asked = pending.length;
      const outcome = poll(url).then(
        (response) => response.text(),
        (error: Error) => error.message,
      );
      await vi.waitFor(() => expect(pending).toHaveLength(asked + 1));
      return { outcome, request: pending[asked]! };
    };
    const refusedAtOnce = (url: string) => expect(poll(url)).rejects.toThrow("did not answer");

    const first = await start(feeds[0].url);
    now = 7_500;
    first.request.time();
    expect(await first.outcome).toBe("timed out");
    await refusedAtOnce(feeds[0].url);
    await refusedAtOnce(positions);

    now = 37_500;
    const second = await start(feeds[0].url);
    now = 38_000;
    const other = await start(positions);
    other.request.answer();
    expect(await other.outcome).toBe("answered");
    now = 45_000;
    second.request.time();
    expect(await second.outcome).toBe("timed out");
    // The host answered another document meanwhile, so only the silent one waits.
    await refusedAtOnce(feeds[0].url);
    (await start(positions)).request.answer();
  });

  it("matches authenticated dev-proxy and per-stop URLs without caching other hosts", async () => {
    const upstream = vi.fn(async () => new Response("document"));
    const fetch = createFeedPollingFetch(
      [
        {
          url: "https://operator.example.test/stops/{stopId}",
          devProxyPrefix: "/__dev/operator",
          pollIntervalSeconds: 30,
        },
      ],
      { fetch: upstream, devProxyOrigin: "https://localhost:3000", memory: new Map() },
    );
    for (let i = 0; i < 2; i += 1) {
      await fetch("https://localhost:3000/__dev/operator/stops/123?key=synthetic");
      await fetch("https://unrelated.example.test/stops/123");
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });
});

it("evicts an observation when the production decoder rejects it", async () => {
  const { Effect } = await import("effect");
  const { fetchDecodedFeeds } = await import("~/infrastructure/realtime/fetchDecodedFeeds");
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(new Response("broken"))
    .mockResolvedValueOnce(new Response("valid"));
  const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
  const query = () =>
    Effect.runPromise(
      fetchDecodedFeeds(
        [
          {
            url: feeds[0].url,
            decode: (bytes) =>
              new TextDecoder().decode(bytes) === "valid"
                ? Effect.succeed("valid")
                : Effect.fail(new Error("torn")),
            mapError: (cause) => cause,
          },
        ],
        { fetch },
      ),
    );
  expect((await query()).usable).toEqual([]);
  expect((await query()).usable).toEqual(["valid"]);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("returns a cut-off observation without keeping it for the next read", async () => {
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(new Response("cut"))
    .mockResolvedValueOnce(new Response("whole"));
  const fetch = createFeedPollingFetch(feeds, { fetch: upstream, memory: new Map() });
  const query = () =>
    Effect.runPromise(
      fetchDecodedFeeds(
        [
          {
            url: feeds[0].url,
            decode: (bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
            isCutShort: (text) => text === "cut",
            mapError: (cause) => cause,
          },
        ],
        { fetch },
      ),
    );
  expect((await query()).usable).toEqual(["cut"]);
  expect((await query()).usable).toEqual(["whole"]);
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
    const provider = makeTestProvider({
      alerts: [
        {
          type: "gtfs-rt",
          url: "https://budget.example.test/alerts",
          format: "protobuf",
          pollIntervalSeconds: 60,
        },
      ],
    });
    const snapshot = await provider.snapshot!.get({
      fetch: io.fetch,
      now: Date.now,
      alertConditionalCache: io.cache,
    });
    expect(snapshot.freshness).toBe("live");
    expect(global.operations()).toHaveLength(0);
    expect(scoped.operations().length + upstream.mock.calls.length).toBe(6 - io.budget.remaining);
  } finally {
    vi.unstubAllGlobals();
  }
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

  it("lets a retry reach the wire after a 521", async () => {
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(new Response("down", { status: 521 }))
      .mockResolvedValueOnce(new Response("recovered"));
    const fetch = createFeedPollingFetch(feeds, {
      fetch: upstream,
      now: () => 0,
      memory: new Map(),
    });
    expect((await query(fetch, 2)).usable).toEqual(["recovered"]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("serves the document another isolate cached after this isolate's wire read failed", async () => {
    const edge = createFakeConditionalCache().cache;
    const failing = vi.fn(async () => new Response("down", { status: 521 }));
    const healthy = vi.fn(async () => new Response("predictions"));
    const badIsolate = createFeedPollingFetch(feeds, {
      fetch: failing,
      now: () => 0,
      memory: new Map(),
      edgeCache: edge,
    });
    const goodIsolate = createFeedPollingFetch(feeds, {
      fetch: healthy,
      now: () => 0,
      memory: new Map(),
      edgeCache: edge,
    });
    expect((await query(badIsolate)).usable).toEqual([]);
    expect((await query(goodIsolate)).usable).toEqual(["predictions"]);
    expect((await query(badIsolate)).usable).toEqual(["predictions"]);
  });

  it("keeps visitors' tokens out of the copy other isolates read", async () => {
    const page = (nonce: string, csrf: string) =>
      `<script>var site = {"nonce":"${nonce}","stops":[12]};</script>` +
      `<input value="${csrf}" type="hidden" name="csrf_token">` +
      '<p>Route 1 detour <a href="/map?id=4&amp;_wpnonce=0a1b2c3d4e">map</a></p>';
    const sent = page("5f6a7b8c9d", "Zm9vYmFy/cXV4.c2ln");
    const session = "https://polling.example.test/trips/session";
    const edge = createFakeConditionalCache();
    const isolate = (fetch: typeof globalThis.fetch) =>
      createFeedPollingFetch(feeds, {
        fetch,
        now: () => 0,
        memory: new Map(),
        edgeCache: edge.cache,
      });
    const read = (fetch: typeof globalThis.fetch, url: string) =>
      Effect.runPromise(
        fetchDecodedFeeds([{ url, decode: readText, mapError: (cause) => cause }], { fetch }),
      );
    const first = isolate(async (input) => {
      const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
      if (input === session) headers.set("Set-Cookie", "session=1");
      return new Response(sent, { headers });
    });
    const second = isolate(async () => new Response("down", { status: 521 }));
    for (const url of [feeds[0].url, session])
      expect((await read(first, url)).usable).toEqual([sent]);

    expect((await read(second, feeds[0].url)).usable).toEqual([
      page("1111111111", "111111111111111111"),
    ]);
    // Workers would refuse this reply, and a blanked token would break the session.
    expect((await read(second, session)).usable).toEqual([]);
  });

  it("holds an upstream rate limit for the interval, or for the few seconds its host states", async () => {
    for (const [headers, readsAfterFive] of [
      [{}, 1],
      [{ "Retry-After": "4" }, 2],
    ] as const) {
      let now = 0;
      const upstream = vi.fn(async () => new Response("limited", { status: 429, headers }));
      const fetch = createFeedPollingFetch(feeds, {
        fetch: upstream,
        now: () => now,
        memory: new Map(),
      });
      await fetch(feeds[0].url);
      now = 3_000;
      expect((await fetch(feeds[0].url)).status).toBe(429);
      expect(upstream).toHaveBeenCalledTimes(1);
      now = 5_000;
      await fetch(feeds[0].url);
      expect(upstream).toHaveBeenCalledTimes(readsAfterFive);
    }
  });

  it("reads again once the local request budget refills inside the interval", async () => {
    let now = 0;
    const upstream = vi.fn(async () => new Response("board"));
    const budgeted = [
      { url: "https://budget.test/trips", pollIntervalSeconds: 300, requestsPerMinute: 1 },
    ];
    const fetch = createFeedPollingFetch(budgeted, {
      fetch: upstream,
      now: () => now,
      memory: new Map(),
    });
    await fetch("https://budget.test/trips?a=1");
    expect((await fetch("https://budget.test/trips?a=2")).status).toBe(429);
    now = 60_000;
    expect((await fetch("https://budget.test/trips?a=2")).status).toBe(200);
  });
});

it("reads the shared alert copy when this isolate's own alert fetch fails", async () => {
  const global = createFakeConditionalCache();
  vi.stubGlobal("caches", { default: global.cache });
  const source = {
    type: "gtfs-rt",
    url: "https://edge-alerts.example.test/alerts",
    format: "protobuf",
    pollIntervalSeconds: 60,
  } as const;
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

it("polls again when the poll it would join can no longer finish", async () => {
  let now = 0;
  const upstream = vi
    .fn()
    // Workers never settles a fetch once the request that started it has ended.
    .mockReturnValueOnce(new Promise<Response>(() => {}))
    .mockResolvedValueOnce(new Response("recovered"));
  const fetch = createFeedPollingFetch(feeds, {
    fetch: upstream,
    now: () => now,
    memory: new Map(),
    edgeCache: null,
  });
  const url = feeds[0]!.url;
  await expect(fetch(url, { signal: AbortSignal.abort() })).rejects.toThrow();
  now = 9_000;
  expect(await (await fetch(url)).text()).toBe("recovered");
});

it("isolates consumer cancellation from the upstream poll", async () => {
  let finish!: (response: Response) => void;
  const upstream = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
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
