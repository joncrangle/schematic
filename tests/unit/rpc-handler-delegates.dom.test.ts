vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// A seeded store keeps the unit tier database-free; an unseeded one would report stale cards.
vi.mock("~/services/surface/agencyStore", async () => {
  const { Effect } = await import("effect");
  const { buildDataStoreService } = await import("~/infrastructure/storage/memorySurfaceDataStore");
  const store = buildDataStoreService({
    stops: [],
    shapes: [],
    routeStops: [],
    routes: [
      {
        id: "1",
        shortName: "1",
        longName: "Line 1",
        routeType: "bus",
        color: "#123456",
        textColor: "#ffffff",
      },
    ],
  });
  return { lazyAgencySurfaceStore: () => Effect.succeed(store) };
});
// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";

/**
 * Per-endpoint RPC seams: the shared runRpc runtime contract (context
 * fetched once, program provided ctx, duration logged under label, failures
 * reject) lives canonically in tests/unit/run-rpc.test.ts, so this file only
 * pins endpoint-specific facts — validator throwing behavior and short-circuit
 * logic. Snapshot cache semantics live canonically in
 * tests/unit/snapshot-cache.test.ts and tests/unit/snapshot-endpoint.test.ts.
 */

import { parseRouteTrackingInput, parseSavedTransitInput } from "~/services/surface/SurfaceClient";
import { parseStationDeparturesInput } from "~/services/StationsClient";
import {
  buildStationsSourceLayer,
  handleFetchFeedStationDepartures,
  handleFetchNearbyStations,
  handleFetchSavedStations,
} from "~/services/StationsServer";
import { parseNearbyRpcInput } from "~/services/nearby/rpcInput";
import { logger } from "~/infrastructure/logging/logger";
import { createSwrFeedCache } from "~/infrastructure/realtime/swrFeedCache";
import { encodeFeed } from "../helpers/gtfs-rt-binary";

describe("SurfaceClient validators", () => {
  it("normalizes supported locale tags at public request boundaries", () => {
    expect(
      parseNearbyRpcInput({ agencyId: "sample", lat: 43.65, lon: -79.38, locale: "fr-FR" }).locale,
    ).toBe("fr-CA");
    expect(
      parseSavedTransitInput({ agencyId: "sample", favouriteRoutes: [], locale: "fr" }).locale,
    ).toBe("fr-CA");
    expect(parseRouteTrackingInput({ agencyId: "sample", routeId: "97" }).locale).toBeUndefined();
  });
});

describe("StationsClient short-circuit logic", () => {
  it("fetchSavedStations short-circuits empty favourites before touching the feed", async () => {
    const getContext = vi.fn(() => Promise.reject(new Error("feed must not be reached")));

    const result = await handleFetchSavedStations(
      { agencyId: "sample", stationNames: [], lat: undefined, lon: undefined },
      getContext,
    );

    expect(result).toEqual([]);
    expect(getContext).not.toHaveBeenCalled();
  });

  it("station-departures validator requires agencyId and stationId", () => {
    expect(() => parseStationDeparturesInput({ agencyId: "sample" })).toThrow(/stationId/);
    expect(() => parseStationDeparturesInput({ stationId: "union" })).toThrow(/agencyId/);
    expect(() => parseStationDeparturesInput({ agencyId: "sample", stationId: "  " })).toThrow(
      /stationId/,
    );
  });
});

describe("RPC failure diagnostics", () => {
  it("names the agency when feed-station departures fail", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    await expect(
      handleFetchFeedStationDepartures({
        agencyId: "missing-agency",
        stationId: "hub",
        stationName: "Hub",
        stopIds: ["stop"],
      }),
    ).rejects.toThrow('Unknown agency "missing-agency"');

    expect(errorSpy).toHaveBeenCalledWith(
      "fetchFeedStationDepartures: RPC failed",
      expect.objectContaining({ agencyId: "missing-agency" }),
    );
    errorSpy.mockRestore();
  });
});

describe("Nearby RPC input", () => {
  it.each([undefined, "", "  ", 42])("rejects invalid agency ids %p", (agencyId) => {
    expect(() => parseNearbyRpcInput({ agencyId, lat: 43.65, lon: -79.38 })).toThrow(/agencyId/);
  });

  it("rejects invalid coordinates", () => {
    expect(() =>
      parseNearbyRpcInput({ agencyId: "sample", lat: Number.NaN, lon: Number.NaN }),
    ).toThrow(/Invalid latitude or longitude/);
  });

  it.each([
    [90.01, 0],
    [0, -180.01],
  ])("rejects out-of-range coordinates %p, %p", (lat, lon) => {
    expect(() => parseNearbyRpcInput({ agencyId: "sample", lat, lon })).toThrow(
      /Invalid latitude or longitude/,
    );
  });

  it("caps numeric radius at the 1.5 km ceiling", () => {
    expect(
      parseNearbyRpcInput({ agencyId: "sample", lat: 43.65, lon: -79.38, radius: 9999 }).radius,
    ).toBe(1500);
  });

  it.each(["abc"])("rejects non-finite radius %p", (radius) => {
    expect(() =>
      parseNearbyRpcInput({ agencyId: "sample", lat: 43.65, lon: -79.38, radius }),
    ).toThrow(/Invalid proximity radius/);
  });
});

describe("createSwrFeedCache onRefreshFailure policies", () => {
  interface TestState {
    readonly generatedAt: number;
  }
  const makeState = (generatedAt: number): TestState => ({ generatedAt });

  it("default retain policy resolves get() with current state when refresh fails", async () => {
    let attempts = 0;
    const cache = createSwrFeedCache<TestState>({
      label: "retain-test",
      ttlMs: 1_000,
      initialState: makeState(0),
      expiryPolicy: "join-refresh",
      refresh: async () => {
        attempts += 1;
        throw new Error("upstream down");
      },
    });

    const result = await cache.get();

    expect(result).toEqual(makeState(0));
    expect(attempts).toBe(1);
  });

  it("throw policy propagates the failure and clears in-flight so the next call retries", async () => {
    const boom = new Error("feed exploded");
    let attempts = 0;
    const cache = createSwrFeedCache<TestState>({
      label: "throw-test",
      ttlMs: 1_000,
      initialState: makeState(0),
      expiryPolicy: "join-refresh",
      onRefreshFailure: "throw",
      refresh: async () => {
        attempts += 1;
        if (attempts === 1) throw boom;
        return makeState(1234);
      },
    });

    await expect(cache.get()).rejects.toBe(boom);

    const recovered = await cache.get();
    expect(recovered).toEqual(makeState(1234));
    expect(attempts).toBe(2);
  });
});

describe("StationsSource resolution", () => {
  it("keeps the Worker fetch receiver bound for station feed requests", async () => {
    const fetch = vi.fn(function (this: unknown) {
      if (this !== globalThis) throw new TypeError("detached fetch");
      const bytes = encodeFeed(Math.floor(Date.now() / 1_000), []);
      const body = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(body).set(bytes);
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as unknown as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);

    try {
      const ctx = await Effect.runPromise(
        Effect.scoped(Layer.build(buildStationsSourceLayer("sample"))),
      );
      const stations = await handleFetchNearbyStations(
        { agencyId: "sample", lat: 43.5, lon: -79.5, radius: 1_500 },
        () => Promise.resolve(ctx),
      );

      expect(fetch).toHaveBeenCalledOnce();
      expect(stations.length).toBeGreaterThan(0);
      expect(stations.every((station) => station.arrivalsStale !== true)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
