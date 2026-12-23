vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { render, cleanup, waitFor, screen, fireEvent } from "@solidjs/testing-library";
import type { JSX } from "@solidjs/web";

/**
 * NearbyPanel nearby list: subway stations and surface routes merge into ONE
 * nearest-first sequence by walking distance. Station cards carry
 * line-number labels and — unlike route cards —
 * expose no Enlarge Map affordance anywhere in their tree.
 */

const mocks = vi.hoisted(() => ({ isDevBuild: true }));
vi.mock("~/lib/devFlags", () => ({ isDevServer: () => mocks.isDevBuild }));

const mockReadCachedRouteTracking = vi.hoisted(() => vi.fn(() => null));
const mockAcquireRouteTracking = vi.hoisted(() =>
  vi.fn(() => ({ data: () => null, release: vi.fn() })),
);
const mockGetAgenciesForPoint = vi.hoisted(() =>
  vi.fn(
    () =>
      [{ manifest: { id: "sample" } }] as unknown as ReturnType<
        typeof import("../../src/agencies/registry").getAgenciesForPoint
      >,
  ),
);
const panelData = vi.hoisted(() => ({
  mergedNearby: [] as readonly unknown[],
  savedArrivals: [] as readonly unknown[],
  savedStations: [] as readonly unknown[],
  fetchError: null as string | null,
  isOutsideServiceArea: false,
  isOutsideCoverage: false,
}));
const mockUseNearbyQueries = vi.hoisted(() => vi.fn());
const mockPrefetch = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("~/hooks/useNearbyQueries", () => ({ useNearbyQueries: mockUseNearbyQueries }));
vi.mock("~/lib/routeTrackingLifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/lib/routeTrackingLifecycle")>();
  return {
    ...actual,
    acquireRouteTracking: mockAcquireRouteTracking,
    readCachedRouteTracking: mockReadCachedRouteTracking,
  };
});
vi.mock("~/agencies/browserRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/agencies/browserRegistry")>();
  return {
    ...actual,
    getAgenciesForPoint: mockGetAgenciesForPoint,
    getAgencyById: vi.fn((id: string) => actual.getAgencyById(id)),
    getActiveAgency: vi.fn(() => actual.getActiveAgency()),
  };
});

import { getLocationLadder } from "~/hooks/useGeolocation";
import {
  UserPreferencesProvider,
  useUserPreferences,
  type UserPreferencesContextValue,
} from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import type { NearbyStationArrival } from "~/domain/surface/types";
import type { EffectiveAgencySnapshot } from "~/domain/location/EffectiveAgency";
import { installMemoryLocalStorage } from "../helpers/local-storage";

/**
 * NearbyPanel reads user preferences: every mount goes through the
 * provider, mirroring the production root layout. `seed` optionally writes
 * initial favourites through the provider itself after the initial render.
 */
function renderInProvider(
  ui: () => JSX.Element,
  {
    seed,
    selectedAgency = "sample",
    effectiveSnapshot,
  }: {
    seed?: (prefs: UserPreferencesContextValue) => void;
    selectedAgency?: string;
    effectiveSnapshot?: Partial<EffectiveAgencySnapshot>;
  } = {},
) {
  const ladder = getLocationLadder();
  const currentFix = ladder.effectiveFix();
  const snapshot: EffectiveAgencySnapshot = {
    fix: currentFix.fix,
    source: currentFix.source,
    status: ladder.status(),
    automaticAgencyId: selectedAgency,
    agencyId: selectedAgency,
    declaredCoveringIds: mockGetAgenciesForPoint().map((provider) => provider.manifest.id),
    coveringIds: mockGetAgenciesForPoint().map((provider) => provider.manifest.id),
    stationCoveringIds: mockGetAgenciesForPoint().map((provider) => provider.manifest.id),
    ...effectiveSnapshot,
  };
  const session = createMockAgencySession({ snapshot });
  return render(() => (
    <UserPreferencesProvider>
      <AgencySessionProvider session={session}>
        {seed ? <PreferenceSeeder seed={seed} /> : null}
        {ui()}
      </AgencySessionProvider>
    </UserPreferencesProvider>
  ));
}

/**
 * Seeds preferences in a microtask after the initial render has settled.
 * Mutating the provider from a component body is rejected by Solid rc.9 as a
 * write inside an owned scope.
 */
function PreferenceSeeder(props: { seed: (prefs: UserPreferencesContextValue) => void }) {
  const prefs = useUserPreferences();
  queueMicrotask(() => props.seed(prefs));
  return null;
}

function stationFixture(): NearbyStationArrival {
  return {
    id: "99999",
    stationName: "Bloor-Yonge",
    lineIds: ["1", "2"],
    agencyId: "sample",
    routeType: "subway",
    distanceMeters: 320,
    walkingMinutes: 4,
    arrivals: [
      { directionId: 1, label: "Southbound", times: [Date.now() + 240_000] },
      { directionId: 0, label: "Northbound", times: [Date.now() + 420_000] },
    ],
  };
}

function routeFixture(routeId: string, shortName: string, stopName: string, meters: number) {
  return {
    id: routeId,
    routeId,
    routeShortName: shortName,
    routeLongName: shortName,
    routeType: "bus" as const,
    agencyId: "sample",
    directionId: 0,
    headsign: "Eastbound",
    stopId: `${routeId}-stop`,
    stopName,
    stopLat: 43.67,
    stopLon: -79.38,
    distanceMeters: meters,
    walkingMinutes: 2,
    arrivals: [],
    alerts: [],
  };
}

function setPanelData(data: Partial<typeof panelData> = {}) {
  panelData.mergedNearby = data.mergedNearby ?? [];
  panelData.savedArrivals = data.savedArrivals ?? [];
  panelData.savedStations = data.savedStations ?? [];
  panelData.fetchError = data.fetchError ?? null;
  panelData.isOutsideServiceArea = data.isOutsideServiceArea ?? false;
  panelData.isOutsideCoverage = data.isOutsideCoverage ?? false;
}

// Each case imports the panel on demand. Load it once up front so the first
// case is not timed against a cold module graph, which exceeds the 1s
// `waitFor` window under CPU load (#678).
beforeAll(async () => {
  await import("~/components/nearby/NearbyPanel");
}, 30_000);

beforeEach(() => {
  mocks.isDevBuild = true;
  installMemoryLocalStorage();
  setPanelData({ mergedNearby: [stationFixture()] });
  mockPrefetch.mockClear();
  mockUseNearbyQueries.mockImplementation(
    (
      _location: unknown,
      favourites: {
        favouriteStations: readonly string[];
        favouriteSurfaceRoutes: readonly unknown[];
      },
    ) => {
      const savedArrivals = () =>
        favourites.favouriteSurfaceRoutes.length ? panelData.savedArrivals : [];
      const savedStations = () =>
        favourites.favouriteStations.length ? panelData.savedStations : [];
      const mergedNearby = () => panelData.mergedNearby;
      const hasData = () =>
        mergedNearby().length > 0 || savedArrivals().length > 0 || savedStations().length > 0;
      return {
        mergedNearby,
        savedArrivals,
        savedStations,
        hasData,
        isLoading: () => false,
        fetchError: () => panelData.fetchError,
        isOutsideServiceArea: () => panelData.isOutsideServiceArea,
        isOutsideCoverage: () => panelData.isOutsideCoverage,
        retry: vi.fn(),
        prefetch: mockPrefetch,
        allQueriesIdle: () => true,
      };
    },
  );
  // No GPS stub: status stays idle and only the dev spoof feeds the panel.
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: undefined,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mockGetAgenciesForPoint.mockReturnValue([{ manifest: { id: "sample" } }] as unknown as ReturnType<
    typeof import("../../src/agencies/registry").getAgenciesForPoint
  >);
  getLocationLadder().clearSpoof();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("NearbyPanel subway stations section", () => {
  it("warms nearby data during an idle window while the panel stays closed", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const panel = await import("~/components/nearby/NearbyPanel");

    renderInProvider(() => <panel.NearbyPanel isOpen={() => false} />, {
      effectiveSnapshot: {
        fix: { latitude: 43.6709, longitude: -79.3857, timestamp: 1 },
        source: "gps",
        status: "granted",
      },
    });

    await vi.advanceTimersByTimeAsync(1_250);

    expect(mockPrefetch).toHaveBeenCalledTimes(1);
  });

  it("renders favourited stations under the Favourites heading even when outside the nearby radius", async () => {
    setPanelData({
      mergedNearby: [],
      savedStations: [
        { ...stationFixture(), id: "99998", stationName: "Finch", distanceMeters: 18_000 },
      ],
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });

    const { container } = renderInProvider(() => <panel.NearbyPanel />, {
      seed: (prefs) =>
        prefs.setPreference("favouriteStations", (prev) => [
          ...prev,
          { agencyId: "sample", stationName: "Finch" },
        ]),
    });

    await waitFor(() => expect(screen.getByText("Favourites")).toBeDefined());
    await waitFor(() => expect(screen.getByText("Finch")).toBeDefined());

    const stationCards = container.querySelectorAll('[data-testid="station-arrival-card"]');
    expect(stationCards.length).toBe(1);
    // The inaccurate route-only heading is gone
    expect(screen.queryByText("Favourite Routes")).toBeNull();
  });

  it("orders nearby routes purely by distance even when a favourite route is farther", async () => {
    // Deliberately unsorted payload: farther favourite first.
    setPanelData({
      mergedNearby: [
        routeFixture("52", "52", "Near Stop", 120),
        routeFixture("300", "300", "Far Stop", 1400),
      ],
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });

    const { container } = renderInProvider(() => <panel.NearbyPanel />, {
      seed: (prefs) =>
        prefs.setPreference("favouriteSurfaceRoutes", (prev) => [
          ...prev,
          { agencyId: "sample", routeId: "300" },
        ]),
    });

    await waitFor(() => expect(screen.getByText("Near Stop")).toBeDefined());
    await waitFor(() => expect(screen.getByText("Far Stop")).toBeDefined());

    const text = container.textContent ?? "";
    expect(text.indexOf("Near Stop")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Near Stop")).toBeLessThan(text.indexOf("Far Stop"));
  });

  it("surfaces delayed live data when nearby cards remain available", async () => {
    setPanelData({
      mergedNearby: [{ ...routeFixture("97", "97", "Yonge Stop", 120), arrivalsStale: true }],
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });
    renderInProvider(() => <panel.NearbyPanel />);

    await waitFor(() => expect(screen.getByText("Live departure data delayed")).toBeDefined());
    expect(screen.getByText("Live departures unavailable")).toBeDefined();
    expect(screen.queryByText("No active departures")).toBeNull();
  });

  it("lets cross-agency Sample Transit subway and selected-agency GO rail cards expand when GO is selected", async () => {
    mockGetAgenciesForPoint.mockReturnValue([
      { manifest: { id: "sample" } },
      { manifest: { id: "regional" } },
    ] as unknown as ReturnType<typeof import("../../src/agencies/registry").getAgenciesForPoint>);
    setPanelData({
      mergedNearby: [
        stationFixture(),
        {
          ...stationFixture(),
          id: "UN",
          stationName: "Hub Station GO",
          agencyId: "regional",
          lineIds: ["LW"],
          routeType: "rail",
          arrivals: [],
          arrivalsStale: true,
        },
      ],
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6455, longitude: -79.3806, accuracyMeters: 10 });
    const { container } = renderInProvider(() => <panel.NearbyPanel />, {
      selectedAgency: "regional",
    });

    await waitFor(() => expect(screen.getByText("Bloor-Yonge")).toBeDefined());
    const accordions = [...container.querySelectorAll<HTMLElement>("[aria-expanded]")];
    expect(accordions).toHaveLength(2);
    for (const stationName of ["Bloor-Yonge", "Hub Station GO"]) {
      const card = screen.getByText(stationName).closest('[data-testid="station-arrival-card"]')!;
      const accordion = card.querySelector<HTMLElement>("[aria-expanded]")!;
      expect(accordion.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(accordion);
      flush();
      expect(accordion.getAttribute("aria-expanded")).toBe("true");
      expect(card.querySelector('[data-testid="station-route-strip-skeleton"]')).not.toBeNull();
    }
  });
});

describe("NearbyPanel failure semantics", () => {
  it("raises the connection-error banner on a stations-only outage and never renders an empty-state", async () => {
    // Surface side succeeds with zero routes (a legitimate empty), while the
    // subway stations feed is down.
    setPanelData({ mergedNearby: [], fetchError: "stations down" });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });
    renderInProvider(() => <panel.NearbyPanel />);

    await waitFor(() => expect(screen.getByText("Connection issue")).toBeDefined(), {
      timeout: 5000,
    });

    // An outage must never masquerade as an all-clear empty state.
    expect(screen.queryByText("Outside Sample Transit Service Area")).toBeNull();
    expect(screen.queryByText("No nearby surface routes")).toBeNull();
  });
});

describe("NearbyPanel outside-coverage empty state", () => {
  it("keeps the agency-scoped copy when inside coverage with no stops nearby", async () => {
    setPanelData({ mergedNearby: [], isOutsideServiceArea: true, isOutsideCoverage: false });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });
    renderInProvider(() => <panel.NearbyPanel />);

    await waitFor(() => expect(screen.getByText("No nearby Sample Transit stops")).toBeDefined());
  });
});

describe("computeListArmed", () => {
  it("latches open across background refetches and closes with the panel", async () => {
    const panel = await import("~/components/nearby/NearbyPanel");
    expect(panel.computeListArmed(true, true, true, false, false)).toBe(true);
    expect(panel.computeListArmed(true, false, true, true, false)).toBe(false);
  });
});
