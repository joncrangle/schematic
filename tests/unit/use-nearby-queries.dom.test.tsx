// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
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
  isOpen?: () => boolean;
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
      options.isOpen ?? (() => options.enabled ?? true),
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
  it("lets an enabled panel reuse the results a press started", async () => {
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

  const agencyOf = (input: { agencyId: string }) => input.agencyId;
  const both = { coveringIds: ["ttc", "go"], stationCoveringIds: ["ttc", "go"] };
  const down = () => Promise.reject(new Error("HTTP 500"));
  const cards = (hook: () => HookResult) =>
    hook()
      .mergedNearby()
      .map((card) => `${card.agencyId}:${card.id}${card.arrivalsStale ? " last known" : ""}`);
  /** `failing` names what refuses to answer, as `agency` or `agency stations`. */
  const answerExcept = (failing: Set<string>) => {
    fetchNearbyTransit.mockImplementation(async (input: { agencyId: string }) => {
      const id = agencyOf(input);
      if (failing.has(id)) return down();
      return [{ ...routeFixture(id === "go" ? "LW" : "52", id === "go" ? 90 : 160), agencyId: id }];
    });
    fetchNearbyStations.mockImplementation(async (input: { agencyId: string }) => {
      const id = agencyOf(input);
      if (failing.has(id) || failing.has(`${id} stations`)) return down();
      return id === "go"
        ? [{ ...stationFixture("union", 240), agencyId: "go", lineIds: ["7"] }]
        : [];
    });
  };
  const refresh = () => queryClient.refetchQueries({ type: "active" });

  it("names only the agency that failed, never one that answered with nothing", async () => {
    answerExcept(new Set(["go"]));
    const hook = renderHook({ effectiveAgency: both });
    await vi.waitFor(() => expect(hook().failure()).not.toBeNull());
    expect(hook().failure()).toEqual({ kind: "agencies", agencyIds: ["go"], isPartial: false });
    expect(cards(hook)).toEqual(["ttc:52"]);
  });

  it("keeps a failed agency's cards in place as last known, then drops them after five minutes", async () => {
    const failing = new Set<string>();
    answerExcept(failing);
    const hook = renderHook({ effectiveAgency: both });
    await vi.waitFor(() => expect(cards(hook)).toEqual(["ttc:52", "go:LW", "go:union"]));
    expect(hook().failure()).toBeNull();

    failing.add("go");
    await refresh();
    await vi.waitFor(() =>
      expect(cards(hook)).toEqual(["ttc:52", "go:LW last known", "go:union last known"]),
    );

    const later = Date.now() + 5 * 60_000 + 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    // Reopened after that long, nothing is current until the panel's requests are answered.
    await vi.waitFor(() => expect(hook().isLoading()).toBe(true), { timeout: 3_000 });
    await refresh();
    await vi.waitFor(() => expect(cards(hook)).toEqual(["ttc:52"]));
    expect(hook().failure()).toMatchObject({ agencyIds: ["go"] });

    failing.clear();
    await refresh();
    await vi.waitFor(() => expect(cards(hook)).toEqual(["ttc:52", "go:LW", "go:union"]));
    expect(hook().failure()).toBeNull();
  });

  it("keeps an agency's routes when only its stations fail, and says so", async () => {
    answerExcept(new Set(["go stations"]));
    const hook = renderHook({ effectiveAgency: both });
    await vi.waitFor(() => expect(hook().failure()).not.toBeNull());
    expect(hook().failure()).toEqual({ kind: "agencies", agencyIds: ["go"], isPartial: true });
    expect(cards(hook)).toEqual(["ttc:52", "go:LW"]);
  });

  it("gives one message when no agency answers, and stops loading", async () => {
    answerExcept(new Set(["ttc", "go"]));
    const hook = renderHook({ effectiveAgency: both });
    await vi.waitFor(() => expect(hook().failure()).toEqual({ kind: "connection" }), {
      timeout: 5_000,
    });
    expect(hook().isLoading()).toBe(false);
    expect(hook().isOutsideServiceArea()).toBe(false);
  });

  it("names a lone agency without stations instead of loading for ever", async () => {
    answerExcept(new Set(["go"]));
    const hook = renderHook({ effectiveAgency: { coveringIds: ["go"], stationCoveringIds: [] } });
    await vi.waitFor(() => expect(hook().failure()).toMatchObject({ agencyIds: ["go"] }), {
      timeout: 5_000,
    });
    expect(hook().isLoading()).toBe(false);
  });

  it("marks every card and gives one message while the rider is offline", async () => {
    answerExcept(new Set());
    const hook = renderHook({ effectiveAgency: both });
    await vi.waitFor(() => expect(cards(hook)).toHaveLength(3));
    window.dispatchEvent(new Event("offline"));
    await vi.waitFor(() => expect(hook().failure()).toEqual({ kind: "connection" }));
    expect(cards(hook).every((card) => card.endsWith("last known"))).toBe(true);
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(hook().failure()).toBeNull());
  });

  it("shows the others when one agency never answers", async () => {
    vi.useFakeTimers();
    try {
      answerExcept(new Set());
      const answer = fetchNearbyTransit.getMockImplementation()!;
      fetchNearbyTransit.mockImplementation((input: { agencyId: string }) =>
        agencyOf(input) === "go" ? new Promise(() => {}) : answer(input),
      );
      const hook = renderHook({ effectiveAgency: both });
      await vi.advanceTimersByTimeAsync(20_500);
      expect(cards(hook)).toEqual(["ttc:52", "go:union"]);
      expect(hook().failure()).toMatchObject({ agencyIds: ["go"], isPartial: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the rider's own agency first and adds a slower neighbour's nearer cards below", async () => {
    answerExcept(new Set());
    const answer = fetchNearbyTransit.getMockImplementation()!;
    let answerGo = () => {};
    fetchNearbyTransit.mockImplementation(async (input: { agencyId: string }) => {
      if (agencyOf(input) === "go") await new Promise<void>((resolve) => (answerGo = resolve));
      return answer(input);
    });
    const hook = renderHook({ effectiveAgency: { ...both, stationCoveringIds: [] } });
    await vi.waitFor(() => expect(cards(hook)).toEqual(["ttc:52"]));
    expect(hook().isLoadingMore()).toBe(true);
    expect(hook().failure()).toBeNull();
    answerGo();
    await vi.waitFor(() => expect(cards(hook)).toEqual(["ttc:52", "go:LW"]));
    expect(hook().isLoadingMore()).toBe(false);
  });

  it("keeps loading when the rider's own agency has nothing and a neighbour may", async () => {
    let answerGo = () => {};
    fetchNearbyTransit.mockImplementation((input: { agencyId: string }) =>
      agencyOf(input) === "go"
        ? new Promise((resolve) => (answerGo = () => resolve([])))
        : Promise.resolve([]),
    );
    const hook = renderHook({ effectiveAgency: { ...both, stationCoveringIds: [] } });
    await vi.waitFor(() =>
      expect(
        queryClient.getQueryCache().find({ queryKey: ["nearby-transit"], exact: false })?.state
          .data,
      ).toBeDefined(),
    );
    expect(hook().isLoading()).toBe(true);
    expect(hook().isOutsideServiceArea()).toBe(false);
    answerGo();
    await vi.waitFor(() => expect(hook().isOutsideServiceArea()).toBe(true));
  });

  it("never reads as nothing nearby while saved routes are on their way, then shows each agency's", async () => {
    const answers: Record<string, (isUp: boolean) => void> = {};
    fetchSavedTransit.mockImplementation(
      (input: { agencyId: string }) =>
        new Promise((resolve, reject) => {
          const id = agencyOf(input);
          answers[id] = (isUp) =>
            isUp
              ? resolve([{ ...routeFixture(`${id}-saved`, 900), agencyId: id }])
              : reject(new Error("HTTP 500"));
        }),
    );
    const hook = renderHook({
      effectiveAgency: both,
      favouriteSurfaceRoutes: [
        { agencyId: "ttc", routeId: "ttc-saved" },
        { agencyId: "go", routeId: "go-saved" },
      ],
    });
    const saved = () =>
      hook()
        .savedArrivals()
        .map((route) => route.routeId);
    await vi.waitFor(() => expect(hook().allQueriesIdle()).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hook().isLoading()).toBe(true);

    answers.ttc!(true);
    await vi.waitFor(() => expect(saved()).toEqual(["ttc-saved"]));
    expect(hook().isLoadingMore()).toBe(true);

    answers.go!(false);
    await vi.waitFor(() => expect(hook().failure()).toMatchObject({ agencyIds: ["go"] }));
    expect(hook().isLoadingMore()).toBe(false);
    expect(saved()).toEqual(["ttc-saved"]);
  });

  describe("with a slow neighbour", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      queryClient.mount();
      answerExcept(new Set());
    });
    afterEach(() => {
      cleanup();
      queryClient.unmount();
      vi.useRealTimers();
    });
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const hangGo = (answerTtc: () => Promise<unknown>) =>
      fetchNearbyTransit.mockImplementation((input: { agencyId: string }) =>
        agencyOf(input) === "go" ? new Promise(() => {}) : answerTtc(),
      );
    const routesOnly = { ...both, stationCoveringIds: [] };

    it.each([
      { pause: "closed", minutes: 2, kept: ["go:LW last known"] },
      { pause: "closed", minutes: 6, kept: [] },
      { pause: "offline", minutes: 6, kept: [] },
    ])(
      "shows each fresh answer at once after $minutes minutes $pause",
      async ({ pause, minutes, kept }) => {
        const [isOpen, setIsOpen] = createSignal(true);
        const hook = renderHook({ effectiveAgency: routesOnly, isOpen });
        await pass(100);
        expect(cards(hook)).toHaveLength(2);

        const isOffline = pause === "offline";
        if (isOffline) window.dispatchEvent(new Event("offline"));
        else setIsOpen(false);
        await pass(minutes * 60_000);
        hangGo(async () => [routeFixture("52", 160)]);
        if (isOffline) window.dispatchEvent(new Event("online"));
        else setIsOpen(true);
        await pass(1_000);
        expect(new Set(cards(hook))).toEqual(new Set(["ttc:52", ...kept]));
        expect(hook().isLoadingMore()).toBe(true);

        await pass(20_000);
        expect(hook().failure()).toMatchObject({ agencyIds: ["go"] });
      },
    );

    it("names a failed agency at once, and a retry meanwhile sends nothing twice", async () => {
      hangGo(down);
      const hook = renderHook({ effectiveAgency: routesOnly });
      await pass(100);
      expect(hook().failure()).toMatchObject({ agencyIds: ["ttc"] });
      hook().retry();
      await pass(100);
      expect(fetchNearbyTransit).toHaveBeenCalledTimes(2);
    });
  });

  it("asks again only once the rider is 25 metres from the position last loaded", async () => {
    const [location, setLocation] = createSignal(DOWNTOWN);
    const hook = renderHook({ location });
    await vi.waitFor(() => expect(hook().isOutsideServiceArea()).toBe(true));
    // Each step is about 11 metres.
    for (const [step, loads] of [1, 1, 2].entries()) {
      setLocation({ ...DOWNTOWN, lat: DOWNTOWN.lat + (step + 1) * 0.0001 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchNearbyTransit).toHaveBeenCalledTimes(loads);
    }
  });

  it("names an agency whose saved routes failed", async () => {
    fetchSavedTransit.mockImplementation(async (input: { agencyId: string }) =>
      agencyOf(input) === "go" ? down() : [routeFixture("97", 900)],
    );
    const hook = renderHook({
      favouriteSurfaceRoutes: [...ttcRoutes("97"), { agencyId: "go", routeId: "LW" }],
      effectiveAgency: { coveringIds: ["ttc"], stationCoveringIds: [] },
    });
    await vi.waitFor(() => expect(hook().failure()).toMatchObject({ agencyIds: ["go"] }));
    expect(
      hook()
        .savedArrivals()
        .map(({ routeId }) => routeId),
    ).toEqual(["97"]);
  });
});
