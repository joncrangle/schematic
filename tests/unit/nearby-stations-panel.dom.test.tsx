vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, fireEvent, waitFor, screen } from "@solidjs/testing-library";
import type { JSX } from "@solidjs/web";
import type { NearbyFailure } from "~/hooks/useNearbyQueries";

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
  failure: null as NearbyFailure | null,
  isLoadingMore: false,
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
import {
  NearbyCoordinationProvider,
  createNearbyCoordination,
} from "~/context/NearbyCoordinationContext";
import { createNearbyFocusAdapter } from "~/components/nearby/nearbyFocus";
import { createShellSession } from "~/lib/shellSession";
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
  panelData.failure = data.failure ?? null;
  panelData.isLoadingMore = data.isLoadingMore ?? false;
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
        isLoadingMore: () => panelData.isLoadingMore,
        failure: () => panelData.failure,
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

  it("leaves out the delay banner while fresh departures are on their way", async () => {
    setPanelData({
      mergedNearby: [{ ...routeFixture("97", "97", "Yonge Stop", 120), arrivalsStale: true }],
      isLoadingMore: true,
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });
    renderInProvider(() => <panel.NearbyPanel />);

    await waitFor(() => expect(screen.getByText("Loading nearby transit")).toBeDefined());
    expect(screen.queryByText("Live departure data delayed")).toBeNull();
  });

  it("marks only the delayed cards when other cards are current", async () => {
    const times = { arrivals: [Date.now() + 240_000] };
    setPanelData({
      mergedNearby: [
        { ...routeFixture("97", "97", "Yonge Stop", 120), ...times },
        { ...routeFixture("N1", "N1", "Coach Stop", 150), ...times, arrivalsStale: true },
      ],
    });

    const panel = await import("~/components/nearby/NearbyPanel");
    getLocationLadder().applySpoof({ latitude: 43.6709, longitude: -79.3857, accuracyMeters: 10 });
    renderInProvider(() => <panel.NearbyPanel />);

    await waitFor(() => expect(screen.getAllByText("Last known")).toHaveLength(1));
    expect(screen.queryByText("Live departure data delayed")).toBeNull();
  });
});

describe("NearbyPanel failure semantics", () => {
  it("raises the connection-error banner on a stations-only outage and never renders an empty-state", async () => {
    // Surface side succeeds with zero routes (a legitimate empty), while the
    // subway stations feed is down.
    setPanelData({ mergedNearby: [], failure: { kind: "connection" } });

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

  it.each<[string, NearbyFailure, string]>([
    [
      "one agency",
      { kind: "agencies", agencyIds: ["sample"], isPartial: false },
      "Couldn't load Sample Transit",
    ],
    [
      "part of one agency",
      { kind: "agencies", agencyIds: ["sample"], isPartial: true },
      "Couldn't load some departures from Sample Transit",
    ],
    [
      "more agencies than fit",
      { kind: "agencies", agencyIds: ["a", "b", "c"], isPartial: false },
      "Couldn't load 3 networks",
    ],
  ])(
    "says in one line that %s didn't load, beside the cards that did",
    async (_, failure, text) => {
      setPanelData({ mergedNearby: [stationFixture()], failure });
      const panel = await import("~/components/nearby/NearbyPanel");
      getLocationLadder().applySpoof({
        latitude: 43.6709,
        longitude: -79.3857,
        accuracyMeters: 10,
      });
      renderInProvider(() => <panel.NearbyPanel />);

      const notice = await screen.findByTestId("nearby-failure");
      expect(notice.textContent).toContain(text);
      expect(notice.textContent).not.toContain("Showing last known departures");
      expect(screen.getByText("Bloor-Yonge")).toBeDefined();
    },
  );
});

describe("Nearby button", () => {
  async function renderButton() {
    const { NearbyFloatingPill } = await import("~/components/nearby/NearbyFloatingPill");
    const coordination = createNearbyCoordination(createShellSession(), createNearbyFocusAdapter());
    renderInProvider(() => (
      <NearbyCoordinationProvider value={coordination}>
        <NearbyFloatingPill />
      </NearbyCoordinationProvider>
    ));
    await screen.findByText("Nearby Transit");
    const button = screen.getByLabelText("Open nearby transit departures");
    return { button, isOpen: coordination.nearbyOpen };
  }

  it("asks for departures on a press, never on load, hover or focus", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { button } = await renderButton();
    fireEvent.pointerEnter(button);
    fireEvent.focus(button);
    fireEvent.keyDown(button, { key: "Tab" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockPrefetch).not.toHaveBeenCalled();

    for (const key of ["Enter", " "]) {
      fireEvent.keyDown(button, { key });
      expect(mockPrefetch).toHaveBeenCalledTimes(1);
      mockPrefetch.mockClear();
    }
  });

  it("stays closed after a press that becomes a scroll, and opens on the next tap", async () => {
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: { getCurrentPosition: vi.fn() },
    });
    const { button, isOpen } = await renderButton();
    fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
    expect(mockPrefetch).toHaveBeenCalledTimes(1);
    fireEvent.pointerCancel(button, { pointerType: "touch" });
    expect(isOpen()).toBe(false);

    fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
    fireEvent.click(button);
    await waitFor(() => expect(isOpen()).toBe(true));
  });
});
