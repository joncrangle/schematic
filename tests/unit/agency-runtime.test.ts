import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";

import { makeTestProvider } from "../helpers/agency-fixtures";
import { makeRequestScopedEffectCache } from "~/domain/requestScopedEffectCache";
import { createAgencyRuntime } from "~/services/AgencyRuntime";
import type { UiLocale } from "~/domain/locale";
import { encodeFeed } from "../helpers/gtfs-rt-binary";

const context = {
  fetch: vi.fn() as unknown as typeof fetch,
  now: () => 123,
};

describe("AgencyRuntime", () => {
  it("forwards alert filters and caches, and falls back from an unsupported locale", async () => {
    const snapshot = {
      agencyId: "snapshot-sample",
      generatedAt: 123,
      freshness: "unavailable" as const,
      alerts: [],
    };
    const get = vi.fn(async () => snapshot);
    const providerFixture = {
      ...makeTestProvider({ id: "snapshot-sample", locale: "en-CA" }),
      snapshot: { get },
    };
    const requestCache = await Effect.runPromise(makeRequestScopedEffectCache());
    const contextRequestCache = await Effect.runPromise(makeRequestScopedEffectCache());
    const alertConditionalCache = Object.create(null) as Cache;
    const runtime = createAgencyRuntime(providerFixture, {
      ...context,
      locale: "fr-CA",
      requestCache: contextRequestCache,
      alertSourceTypes: ["gtfs-rt"],
      alertConditionalCache,
    });

    await runtime.getSnapshot("xx-YY" as unknown as UiLocale);
    await runtime.getSnapshot("en-CA", requestCache);

    expect(get).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        locale: "fr-CA",
        alertSourceTypes: ["gtfs-rt"],
        alertConditionalCache,
        requestCache: contextRequestCache,
      }),
    );
    expect(get).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        locale: "en-CA",
        alertSourceTypes: ["gtfs-rt"],
        alertConditionalCache,
        requestCache,
      }),
    );
  });
});

describe("AgencyRuntime secret injection", () => {
  it("injects getSecret into createRealtimeSource so feed fetches resolve secrets", async () => {
    const mockGetSecret = vi.fn((name: string) =>
      name === "FEED_API_KEY" ? "injected-key" : undefined,
    );
    const emptyFeedBytes = encodeFeed(Math.floor(Date.now() / 1000), []);
    const calls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(new Uint8Array(emptyFeedBytes), { status: 200 });
    }) as unknown as typeof fetch;

    const providerFixture = makeTestProvider({
      id: "regional",
      realtime: {
        feeds: [
          {
            kind: "vehicle_positions",
            url: "https://example.test/vehicles",
            format: "protobuf",
            auth: { type: "query_param", parameterName: "key", secretName: "FEED_API_KEY" },
          },
          {
            kind: "trip_updates",
            url: "https://example.test/trips",
            format: "protobuf",
            auth: { type: "query_param", parameterName: "key", secretName: "FEED_API_KEY" },
          },
        ],
      },
    });
    expect(providerFixture).toBeDefined();
    const runtime = createAgencyRuntime(providerFixture!, {
      fetch: mockFetch,
      now: Date.now,
      getSecret: mockGetSecret,
    });

    await Effect.runPromise(
      runtime
        .getRealtimeSource()
        .fetchRealtime({ agencyId: "regional", generatedAt: Date.now(), routes: [] }),
    );

    expect(mockGetSecret).toHaveBeenCalledWith("FEED_API_KEY");
    expect(calls).toEqual(
      expect.arrayContaining([
        "https://example.test/vehicles?key=injected-key",
        "https://example.test/trips?key=injected-key",
      ]),
    );
  });
});
