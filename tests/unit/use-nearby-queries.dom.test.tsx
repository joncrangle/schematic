// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@solidjs/testing-library";
import type { FavouriteStationRef } from "~/domain/preferences/UserPreferences";

/**
 * useNearbyQueries: one place knows "all four nearby queries" and the
 * derived values the panel renders. Returns derived accessors only — never
 * raw query objects — so adding a fifth query touches only this module.
 */

const fetchNearbyTransit = vi.hoisted(() => vi.fn());
const fetchSavedTransit = vi.hoisted(() => vi.fn());
const fetchNearbyStations = vi.hoisted(() => vi.fn());
const fetchSavedStations = vi.hoisted(() => vi.fn());
const ttcBounds = { minLat: 43.58, maxLat: 43.86, minLon: -79.64, maxLon: -79.11 };
const goBounds = { minLat: 43.0, maxLat: 44.5, minLon: -80.0, maxLon: -78.0 };
const mockAllProviders = vi.hoisted(() =>
  vi.fn(
    () =>
      [
        {
          manifest: {
            id: "ttc",
            bounds: [ttcBounds],
            status: "active",
            stationService: { routeType: "subway" },
          },
        } as unknown as ReturnType<
          typeof import("../../src/agencies/registry").allProviders
        >[number],
      ] as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>,
  ),
);
vi.mock("../../src/agencies/browserRegistry", () => ({
  getAgenciesForPoint: vi.fn(),
  allProviders: mockAllProviders,
  getAgencyById: vi.fn(
    (id: string) =>
      ({ manifest: { id } }) as unknown as ReturnType<
        typeof import("../../src/agencies/registry").getAgencyById
      >,
  ),
  getActiveAgency: vi.fn(
    () =>
      ({ manifest: { id: "ttc" } }) as unknown as ReturnType<
        typeof import("../../src/agencies/registry").getActiveAgency
      >,
  ),
}));

import { useNearbyQueries } from "../../src/hooks/useNearbyQueries";
import type { NearbyRouteArrival } from "../../src/domain/surface/types";
import type { NearbyStationArrival } from "../../src/domain/surface/types";
import { queryClient } from "../../src/lib/queryClient";

function routeFixture(routeId: string, meters: number): NearbyRouteArrival {
  return {
    id: routeId,
    routeId,
    routeShortName: routeId,
    routeLongName: `Route ${routeId}`,
    routeType: "bus",
    agencyId: "ttc",
    directionId: 0,
    headsign: "Eastbound",
    stopId: `${routeId}-stop`,
    stopName: `${routeId} Stop`,
    stopLat: 43.67,
    stopLon: -79.38,
    distanceMeters: meters,
    walkingMinutes: 2,
    arrivals: [],
    alerts: [],
  };
}

function stationFixture(id: string, meters: number): NearbyStationArrival {
  return {
    id,
    stationName: `Station ${id}`,
    lineIds: ["1"],
    agencyId: "ttc",
    distanceMeters: meters,
    walkingMinutes: 3,
    arrivals: [{ directionId: 1, label: "Southbound", times: [Date.now() + 60_000] }],
  };
}

const ttcRoutes = (...routeIds: string[]) =>
  routeIds.map((routeId) => ({ agencyId: "ttc", routeId }));

const DOWNTOWN = { lat: 43.6709, lon: -79.3857 };

type HookResult = ReturnType<typeof useNearbyQueries>;

function renderHook(options: {
  location?: () => { lat: number; lon: number } | null;
  favouriteStations?: readonly (string | FavouriteStationRef)[];
  favouriteSurfaceRoutes?: { agencyId: string; routeId: string }[];
  enabled?: boolean;
  effectiveAgency?: {
    coveringIds: readonly string[];
    stationCoveringIds: readonly string[];
  };
}): () => HookResult {
  let captured: HookResult | undefined;
  const location = options.location ?? (() => DOWNTOWN);
  const preferences = {
    favouriteStations: (options.favouriteStations ?? []).map((station) =>
      typeof station === "string" ? { agencyId: "ttc", stationName: station } : station,
    ),
    favouriteSurfaceRoutes: options.favouriteSurfaceRoutes ?? [],
  };
  const effectiveAgency = options.effectiveAgency ?? {
    coveringIds: ["ttc"],
    stationCoveringIds: ["ttc"],
  };
  render(() => {
    captured = useNearbyQueries(
      location,
      preferences as Parameters<typeof useNearbyQueries>[1],
      () => "ttc",
      () => ({
        fix: null,
        source: "default",
        status: "idle",
        automaticAgencyId: "ttc",
        agencyId: "ttc",
        declaredCoveringIds: effectiveAgency.coveringIds,
        ...effectiveAgency,
      }),
      () => options.enabled ?? true,
      {
        fetchNearbyTransit,
        fetchSavedTransit,
        fetchNearbyStations,
        fetchSavedStations,
      },
    );
    return null;
  });
  return () => captured!;
}

beforeEach(() => {
  queryClient.clear();
  fetchNearbyTransit.mockReset();
  fetchNearbyTransit.mockResolvedValue([]);
  fetchSavedTransit.mockReset();
  fetchSavedTransit.mockResolvedValue([]);
  fetchNearbyStations.mockReset();
  fetchNearbyStations.mockResolvedValue([]);
  fetchSavedStations.mockReset();
  fetchSavedStations.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useNearbyQueries", () => {
  it("lets an enabled panel reuse the idle-prefetched nearby results", async () => {
    fetchNearbyTransit.mockResolvedValue([routeFixture("52", 100)]);
    fetchNearbyStations.mockResolvedValue([stationFixture("99999", 200)]);
    const prefetchHook = renderHook({ enabled: false });

    await prefetchHook().prefetch();
    const transitCalls = fetchNearbyTransit.mock.calls.length;
    const stationCalls = fetchNearbyStations.mock.calls.length;

    const liveHook = renderHook({ enabled: true });
    await vi.waitFor(() => expect(liveHook().hasData()).toBe(true));

    expect(fetchNearbyTransit).toHaveBeenCalledTimes(transitCalls);
    expect(fetchNearbyStations).toHaveBeenCalledTimes(stationCalls);
  });

  it("dedupes saved lists against the nearby lists", async () => {
    fetchNearbyTransit.mockResolvedValue([routeFixture("52", 400)]);
    fetchNearbyStations.mockResolvedValue([stationFixture("99999", 300)]);
    fetchSavedTransit.mockResolvedValue([routeFixture("52", 900), routeFixture("97", 900)]);
    fetchSavedStations.mockResolvedValue([
      stationFixture("99999", 900),
      stationFixture("88888", 900),
    ]);
    const hook = renderHook({
      favouriteStations: ["Station 99999"],
      favouriteSurfaceRoutes: ttcRoutes("52"),
    });
    await vi.waitFor(() => expect(hook().savedArrivals().length).toBe(1));
    expect(
      hook()
        .savedArrivals()
        .map((a) => a.routeId),
    ).toEqual(["97"]);
    expect(
      hook()
        .savedStations()
        .map((s) => s.id),
    ).toEqual(["88888"]);
  });

  it("reports loading only while queries are in flight AND nothing has landed", async () => {
    let resolveTransit: (value: NearbyRouteArrival[]) => void = () => {};
    fetchNearbyTransit.mockReturnValue(
      new Promise<NearbyRouteArrival[]>((resolve) => {
        resolveTransit = resolve;
      }),
    );
    const hook = renderHook({});
    await vi.waitFor(() => expect(hook().isLoading()).toBe(true));
    resolveTransit([routeFixture("52", 100)]);
    await vi.waitFor(() => expect(hook().hasData()).toBe(true));
    expect(hook().isLoading()).toBe(false);
  });

  it("marks outside-service-area on success with every list empty", async () => {
    const hook = renderHook({});
    await vi.waitFor(() => expect(hook().isOutsideServiceArea()).toBe(true));
    expect(hook().fetchError()).toBeNull();
  });

  it("short-circuits outside coverage with zero nearby fetches and no loading state", async () => {
    const hook = renderHook({
      effectiveAgency: { coveringIds: [], stationCoveringIds: [] },
    });

    await vi.waitFor(() => expect(hook().isOutsideServiceArea()).toBe(true));
    expect(hook().isLoading()).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchNearbyTransit).not.toHaveBeenCalled();
    expect(fetchNearbyStations).not.toHaveBeenCalled();
  });

  it("retries a successful nearby query when its data is marked stale", async () => {
    fetchNearbyTransit.mockResolvedValue([{ ...routeFixture("97", 100), arrivalsStale: true }]);
    const hook = renderHook({});

    await vi.waitFor(() => expect(hook().mergedNearby()[0]?.arrivalsStale).toBe(true));
    const callsAfterStaleResult = fetchNearbyTransit.mock.calls.length;

    hook().retry();

    await vi.waitFor(() =>
      expect(fetchNearbyTransit.mock.calls.length).toBeGreaterThan(callsAfterStaleResult),
    );
    expect(fetchNearbyStations).toHaveBeenCalledTimes(1);
  });
});

describe("useNearbyQueries multi-agency", () => {
  beforeEach(() => {
    mockAllProviders.mockReturnValue([
      {
        manifest: { id: "ttc", bounds: [ttcBounds], status: "active" },
        createStationsSource: () => ({}),
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
      {
        manifest: { id: "go", bounds: [goBounds], status: "experimental" },
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
    ] as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>);
  });

  afterEach(() => {
    mockAllProviders.mockReturnValue([
      {
        manifest: { id: "ttc", bounds: [ttcBounds], status: "active" },
        createStationsSource: () => ({}),
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
    ] as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>);
  });

  it("fans out nearby queries to covering agencies in parallel", async () => {
    fetchNearbyTransit.mockImplementation(async (input: { agencyId: string }) => {
      if (input.agencyId === "ttc") return [routeFixture("52", 35)];
      if (input.agencyId === "go")
        return [{ ...routeFixture("LW", 15), agencyId: "go", routeType: "rail" as const }];
      return [];
    });
    fetchNearbyStations.mockImplementation(async (input: { agencyId: string }) => {
      if (input.agencyId === "ttc") return [stationFixture("union-ttc", 10)];
      return [];
    });
    const hook = renderHook({
      effectiveAgency: { coveringIds: ["ttc", "go"], stationCoveringIds: ["ttc", "go"] },
    });
    await vi.waitFor(() => expect(hook().mergedNearby().length).toBe(3));
    expect(
      hook()
        .mergedNearby()
        .map((i) => ("stationName" in i ? i.id : (i as NearbyRouteArrival).routeId)),
    ).toEqual(["union-ttc", "52", "LW"]);
    expect(fetchNearbyTransit).toHaveBeenCalledTimes(2);
    expect(fetchNearbyStations).toHaveBeenCalledTimes(2);
  });

  it("uses the manifest radius through the injected fetcher seam", async () => {
    const proximity = { radiusMeters: 900, bucketMeters: 50 } as const;
    const expectedRadius = 900;

    mockAllProviders.mockReturnValue([
      {
        manifest: {
          id: "ttc",
          proximity,
          stationService: { routeType: "subway" },
          status: "active",
        },
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
    ] as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>);
    const hook = renderHook({ enabled: false });

    await hook().prefetch();

    expect(fetchNearbyTransit).toHaveBeenCalledWith(
      expect.objectContaining({ agencyId: "ttc", radius: expectedRadius }),
    );
    expect(fetchNearbyStations).toHaveBeenCalledWith(
      expect.objectContaining({ agencyId: "ttc", radius: expectedRadius }),
    );
  });

  it("asks only the selected agency for its saved stations and disables nearby stations without coverage", async () => {
    mockAllProviders.mockReturnValue([
      {
        manifest: { id: "ttc", stationService: { routeType: "subway" }, status: "active" },
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
      {
        manifest: { id: "go", stationService: { routeType: "rail" }, status: "experimental" },
      } as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>[number],
    ] as unknown as ReturnType<typeof import("../../src/agencies/registry").allProviders>);
    const hook = renderHook({
      enabled: false,
      favouriteStations: ["Union Station"],
      effectiveAgency: { coveringIds: ["ttc"], stationCoveringIds: [] },
    });

    await hook().prefetch();

    expect(fetchNearbyStations).not.toHaveBeenCalled();
    expect(fetchSavedStations).toHaveBeenCalledWith(expect.objectContaining({ agencyId: "ttc" }));
    expect(fetchSavedStations).toHaveBeenCalledTimes(1);
  });

  it("isolates per-agency failures — healthy agency data still renders", async () => {
    fetchNearbyTransit.mockImplementation(async (input: { agencyId: string }) => {
      if (input.agencyId === "go") throw new Error("GO down");
      return [routeFixture("52", 100)];
    });
    fetchNearbyStations.mockResolvedValue([]);
    const hook = renderHook({
      effectiveAgency: { coveringIds: ["ttc", "go"], stationCoveringIds: ["ttc"] },
    });
    await vi.waitFor(() => expect(hook().mergedNearby().length).toBe(1));
    expect(
      hook().mergedNearby()[0] && "routeId" in hook().mergedNearby()[0]
        ? (hook().mergedNearby()[0] as NearbyRouteArrival).routeId
        : "",
    ).toBe("52");
    expect(hook().fetchError()).toBeNull();
  });

  it("surfaces error only when every covering agency fails", async () => {
    fetchNearbyTransit.mockRejectedValue(new Error("all down"));
    fetchNearbyStations.mockRejectedValue(new Error("stations down"));
    const hook = renderHook({
      effectiveAgency: { coveringIds: ["ttc", "go"], stationCoveringIds: ["ttc"] },
    });
    await vi.waitFor(() => expect(hook().fetchError()).toBeTruthy(), { timeout: 5000 });
    expect(hook().fetchError()).toMatch(/all down|stations down/);
  });
});
