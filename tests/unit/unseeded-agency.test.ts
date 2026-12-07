vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencySnapshot } from "~/agencies/types";
import type { RealtimeSource } from "~/domain/surface/realtimeSource";
import type { NearbyStationArrival, SurfaceRoute, SurfaceStop } from "~/domain/surface/types";
import type { StationsSource } from "~/domain/surface/stationsSource";
import {
  createMemorySurfaceDataStore,
  type MemorySurfaceDataStoreOptions,
} from "~/infrastructure/storage/memorySurfaceDataStore";
import { handleRoutesCatalogGet } from "~/services/RoutesCatalogEndpoint";
import { guardUnseededStations } from "~/services/surface/unseededTopology";
import {
  handleFetchAllRoutesCatalog,
  handleFetchNearbyTransit,
  handleFetchSavedTransit,
} from "~/services/surface/SurfaceServer";
import { makeLiveSurfaceTransitLayer } from "~/services/surface/SurfaceTransit";

/**
 * A deployed agency whose static topology has not been seeded yet must report
 * unavailable, never a fresh empty list. A seeded agency with nothing running
 * keeps its ordinary empty state.
 */

const unseeded: MemorySurfaceDataStoreOptions = {
  stops: [],
  shapes: [],
  routes: [],
  routeStops: [],
};

const route: SurfaceRoute = {
  id: "10",
  shortName: "10",
  longName: "Main",
  routeType: "bus",
  color: "#123456",
  textColor: "#FFFFFF",
};
const stop: SurfaceStop = {
  id: "s-10",
  code: "s-10",
  name: "Main & First",
  lat: 43.5,
  lon: -79.5,
  wheelchair: 1,
  routes: ["10"],
};
const seeded: MemorySurfaceDataStoreOptions = { ...unseeded, routes: [route] };

const emptySnapshot = (agencyId: string): AgencySnapshot => ({
  agencyId,
  generatedAt: 0,
  freshness: "live",
  alerts: [],
});

function contextFor(agencyId: string, data: MemorySurfaceDataStoreOptions) {
  return Effect.runPromise(
    Effect.scoped(
      Layer.build(
        makeLiveSurfaceTransitLayer(agencyId, {
          storeLayer: createMemorySurfaceDataStore(data),
          realtimeByAgencyId: new Map<string, RealtimeSource>(),
          snapshot: Effect.succeed(emptySnapshot(agencyId)),
        }),
      ),
    ),
  );
}

const here = { lat: 43.5, lon: -79.5, radius: 500 };

describe("route catalogue of an agency with no seeded rows", () => {
  it("answers 503 no-store instead of an empty list", async () => {
    const ctx = await contextFor("sample", unseeded);
    const response = await handleRoutesCatalogGet("sample", (agencyId) =>
      handleFetchAllRoutesCatalog({ agencyId }, () => Promise.resolve(ctx)),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("serves a seeded agency's catalogue", async () => {
    const ctx = await contextFor("sample", seeded);
    const response = await handleRoutesCatalogGet("sample", (agencyId) =>
      handleFetchAllRoutesCatalog({ agencyId }, () => Promise.resolve(ctx)),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { id: "10", shortName: "10", longName: "Main", routeType: "bus" },
    ]);
  });
});

describe("an empty route catalogue response", () => {
  it("is never cached, so a landing seed is not pinned at the edge", async () => {
    const response = await handleRoutesCatalogGet("sample", () => Promise.resolve([]));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("surface boards of an agency with no seeded rows", () => {
  it("rejects a nearby request instead of returning an empty board", async () => {
    const ctx = await contextFor("sample", unseeded);
    await expect(
      handleFetchNearbyTransit({ agencyId: "sample", ...here }, () => Promise.resolve(ctx)),
    ).rejects.toThrow(/not seeded/i);
  });

  it("rejects a saved-route request instead of returning an empty board", async () => {
    const ctx = await contextFor("sample", unseeded);
    await expect(
      handleFetchSavedTransit(
        { agencyId: "sample", favouriteRoutes: ["10"], favouriteStations: [] } as never,
        () => Promise.resolve(ctx),
      ),
    ).rejects.toThrow(/not seeded/i);
  });

  it("keeps the normal empty board for a seeded agency with nothing nearby", async () => {
    const ctx = await contextFor("sample", { ...seeded, stops: [stop] });
    await expect(
      handleFetchNearbyTransit(
        { agencyId: "sample", lat: 44, lon: -78, radius: 500 },
        () => Promise.resolve(ctx),
      ),
    ).resolves.toEqual([]);
  });
});

const emptyCard = {
  id: "feed-hub",
  stationName: "Hub",
  lineIds: ["1"],
  agencyId: "sample",
  distanceMeters: 0,
  walkingMinutes: 0,
  arrivals: [],
} as unknown as NearbyStationArrival;
const departingCard = {
  ...emptyCard,
  id: "feed-west",
  arrivals: [{ directionId: 0, label: "Northbound", times: [Date.now() + 60_000] }],
} as unknown as NearbyStationArrival;

function stationsSource(cards: readonly NearbyStationArrival[]): StationsSource {
  return {
    fetchNearby: () => Effect.succeed(cards),
    fetchSaved: () => Effect.succeed(cards),
    fetchByIds: () => Effect.succeed(cards),
  };
}

describe("station cards of an agency with no seeded rows", () => {
  const guard = (cards: readonly NearbyStationArrival[], hasTopology: boolean, expects = true) =>
    guardUnseededStations(stationsSource(cards), {
      expectsSeed: expects,
      hasTopology: Effect.succeed(hasTopology),
    });

  it.each(["fetchNearby", "fetchSaved", "fetchByIds"] as const)(
    "%s marks departure-less cards stale",
    async (method) => {
      const source = guard([emptyCard, departingCard], false);
      const cards = await Effect.runPromise(
        method === "fetchByIds"
          ? source.fetchByIds({ stationIds: ["feed-hub"] })
          : method === "fetchNearby"
            ? source.fetchNearby({ lat: 0, lon: 0, radiusMeters: 500 })
            : source.fetchSaved({ stationNames: ["Hub"], lat: 0, lon: 0 }),
      );

      expect(cards.map((card) => card.arrivalsStale)).toEqual([true, undefined]);
    },
  );

  it("leaves an empty card alone once the agency is seeded", async () => {
    const cards = await Effect.runPromise(
      guard([emptyCard], true).fetchByIds({ stationIds: ["feed-hub"] }),
    );

    expect(cards[0]?.arrivalsStale).toBeUndefined();
  });

  it("keeps an empty card unmarked when the seed check itself fails", async () => {
    const source = guardUnseededStations(stationsSource([emptyCard]), {
      expectsSeed: true,
      hasTopology: Effect.fail(new Error("d1 unavailable")),
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["feed-hub"] }));

    expect(cards[0]?.arrivalsStale).toBeUndefined();
  });

  it("does not ask the store about an agency that never seeds topology", async () => {
    const hasTopology = vi.fn(() => Effect.succeed(false));
    const source = guardUnseededStations(stationsSource([emptyCard]), {
      expectsSeed: false,
      hasTopology: Effect.suspend(hasTopology),
    });
    const cards = await Effect.runPromise(source.fetchByIds({ stationIds: ["feed-hub"] }));

    expect(cards[0]?.arrivalsStale).toBeUndefined();
    expect(hasTopology).not.toHaveBeenCalled();
  });

  it("does not ask the store when every card has departures", async () => {
    const hasTopology = vi.fn(() => Effect.succeed(false));
    const source = guardUnseededStations(stationsSource([departingCard]), {
      expectsSeed: true,
      hasTopology: Effect.suspend(hasTopology),
    });
    await Effect.runPromise(source.fetchByIds({ stationIds: ["feed-west"] }));

    expect(hasTopology).not.toHaveBeenCalled();
  });
});
