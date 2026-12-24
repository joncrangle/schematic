// @vitest-environment happy-dom
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@solidjs/testing-library";
import { QueryClientProvider } from "@tanstack/solid-query";
import { queryClient } from "~/lib/queryClient";
import { ROUTE_TRACKING_KEY } from "~/lib/routeTrackingLifecycle";
import { RouteArrivalCard } from "~/components/nearby/RouteArrivalCard";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import type { NearbyRouteArrival, RouteTrackingData } from "~/domain/surface/types";

vi.mock("~/agencies/browserRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/agencies/browserRegistry")>();
  const { makeTestProvider } = await import("../helpers/agency-fixtures");
  const harbour = makeTestProvider({ id: "harbour-streetcar", shortName: "Harbour" });
  return {
    ...actual,
    getAgencyById: (id: string) =>
      id === harbour.manifest.id ? harbour : actual.getAgencyById(id),
  };
});

const mockArrival: NearbyRouteArrival = {
  id: "504",
  routeId: "504",
  routeShortName: "504",
  routeLongName: "King",
  routeType: "streetcar",
  agencyId: "ttc",
  directionId: 0,
  stopId: "15145",
  stopName: "King St West at Spadina Ave",
  stopLat: 43.6453,
  stopLon: -79.3957,
  distanceMeters: 45,
  walkingMinutes: 1,
  headsign: "504A Eastbound to Broadview Station",
  arrivals: [Date.now() + 180_000, Date.now() + 480_000],
  alerts: [],
  directions: [
    {
      directionId: 0,
      label: "Eastbound",
      destination: "Broadview Station",
      headsign: "504A Eastbound to Broadview Station",
      stopId: "15145",
      stopName: "King St West at Spadina Ave",
      stopLat: 43.6453,
      stopLon: -79.3957,
      distanceMeters: 45,
      walkingMinutes: 1,
      arrivals: [Date.now() + 180_000],
    },
    {
      directionId: 1,
      label: "Westbound",
      destination: "Dundas West Station",
      headsign: "504B Westbound to Dundas West Station",
      stopId: "15146",
      stopName: "King St West at Spadina Ave",
      stopLat: 43.6453,
      stopLon: -79.3957,
      distanceMeters: 55,
      walkingMinutes: 1,
      arrivals: [Date.now() + 240_000],
    },
  ],
};

const mockTrackingDataEastbound: RouteTrackingData = {
  route: {
    id: "504",
    shortName: "504",
    longName: "King",
    routeType: "streetcar",
    color: "#da251d",
    textColor: "#ffffff",
  },
  shape: {
    id: "504_0",
    routeId: "504",
    directionId: 0,
    headsign: "Eastbound to Broadview Station",
    polyline: JSON.stringify([
      [43.6453, -79.3957],
      [43.646, -79.39],
    ]),
    minLat: 43.64,
    maxLat: 43.65,
    minLon: -79.4,
    maxLon: -79.38,
    pointCount: 2,
  },
  stops: [
    {
      id: "15145",
      name: "King St West at Spadina Ave",
      lat: 43.6453,
      lon: -79.3957,
      routes: ["504"],
      wheelchair: 1,
    },
    {
      id: "15146",
      name: "King St West at University Ave",
      lat: 43.6475,
      lon: -79.386,
      routes: ["504"],
      wheelchair: 1,
    },
  ],
  vehicles: [
    {
      vehicleId: "4401",
      routeId: "504",
      directionId: 0,
      latitude: 43.644,
      longitude: -79.4,
      currentStopSequence: 1,
      timestamp: Date.now(),
    },
  ],
  alerts: [],
  directionLabels: {
    0: { label: "Eastbound", destination: "Broadview Station" },
    1: { label: "Westbound", destination: "Dundas West Station" },
  },
};

beforeEach(() => {
  queryClient.clear();
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  queryClient.clear();
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
});

function renderCard(props: Parameters<typeof RouteArrivalCard>[0]) {
  const session = createMockAgencySession({ agencyId: "ttc" });
  return render(() => (
    <QueryClientProvider client={queryClient}>
      <UserPreferencesProvider>
        <AgencySessionProvider session={session}>
          <RouteArrivalCard {...props} />
        </AgencySessionProvider>
      </UserPreferencesProvider>
    </QueryClientProvider>
  ));
}

describe("RouteArrivalCard Cache Sharing with TanStack Query", () => {
  it("derives arrival countdowns from approaching vehicles in cache when GTFS-RT arrivals are empty", () => {
    const arrivalWithoutGtfsTimes: NearbyRouteArrival = {
      ...mockArrival,
      arrivals: [],
      directions: [
        {
          directionId: 0,
          label: "Eastbound",
          destination: "Broadview Station",
          headsign: "504A Eastbound to Broadview Station",
          stopId: "15146",
          stopName: "King St West at University Ave",
          stopLat: 43.6475,
          stopLon: -79.386,
          distanceMeters: 45,
          walkingMinutes: 1,
          arrivals: [],
        },
      ],
    };

    // Pre-cache tracking data with a vehicle at stop 1 (approaching stop 2 / 15146)
    queryClient.setQueryData(ROUTE_TRACKING_KEY("ttc", "504", 0), mockTrackingDataEastbound);

    renderCard({
      arrival: arrivalWithoutGtfsTimes,
      isExpanded: false,
      selectedDirectionId: 0,
    });

    // Should derive departure countdown from vehicle 4401 in cache rather than showing "No active departures"
    expect(screen.queryByText("No active departures")).toBeNull();
  });

  it("shows no vehicle-derived countdowns when collapsed-row cached vehicles exceed the freshness window", () => {
    // Collapsed rows read the cache without owning renewal, so vehicle
    // positions older than COLLAPSED_TRACKING_MAX_AGE_MS must not derive
    // countdowns. Freeze Date.now() to make the age math deterministic.
    const frozenNow = 1_700_000_000_000;
    vi.useFakeTimers({ now: frozenNow, toFake: ["Date"] });

    const staleFleet: RouteTrackingData = {
      ...mockTrackingDataEastbound,
      vehicles: [
        {
          ...mockTrackingDataEastbound.vehicles[0],
          timestamp: frozenNow - 61_000, // one second past the 60s window
        },
      ],
    };
    queryClient.setQueryData(ROUTE_TRACKING_KEY("ttc", "504", 0), staleFleet);

    const arrivalWithoutGtfsTimes: NearbyRouteArrival = {
      ...mockArrival,
      arrivals: [],
      directions: [
        {
          directionId: 0,
          label: "Eastbound",
          destination: "Broadview Station",
          headsign: "504A Eastbound to Broadview Station",
          stopId: "15145",
          stopName: "King St West at Spadina Ave",
          stopLat: 43.6453,
          stopLon: -79.3957,
          distanceMeters: 45,
          walkingMinutes: 1,
          arrivals: [],
        },
      ],
    };

    renderCard({
      arrival: arrivalWithoutGtfsTimes,
      isExpanded: false,
      selectedDirectionId: 0,
    });

    // The only cached vehicle is too stale to drive a countdown → fallback copy
    expect(screen.getByText("No active departures")).toBeDefined();
  });
});

describe("Last known chip", () => {
  it("marks times worked out from vehicles while live departures are delayed", () => {
    queryClient.setQueryData(ROUTE_TRACKING_KEY("ttc", "504", 0), {
      ...mockTrackingDataEastbound,
      vehicles: [{ ...mockTrackingDataEastbound.vehicles[0], timestamp: Date.now() }],
    });
    renderCard({
      arrival: {
        ...mockArrival,
        stopId: "15146",
        stopLat: 43.6475,
        stopLon: -79.386,
        arrivals: [],
        directions: undefined,
        arrivalsStale: true,
      },
      isExpanded: false,
      selectedDirectionId: 0,
    });

    expect(screen.queryByText("Live departures unavailable")).toBeNull();
    expect(screen.getByText("Last known")).toBeDefined();
  });

  it("explains when live departures are unavailable without last-known times", () => {
    renderCard({
      arrival: {
        ...mockArrival,
        arrivals: [],
        directions: mockArrival.directions?.map((direction) => ({
          ...direction,
          arrivals: [],
        })),
        arrivalsStale: true,
      },
      isExpanded: false,
      selectedDirectionId: 0,
    });

    expect(screen.getByText("Live departures unavailable")).toBeDefined();
    expect(screen.queryByText("No active departures")).toBeNull();
    expect(screen.queryByText("Last known")).toBeNull();
  });
});

describe("collapsed direction rows", () => {
  it("puts the sooner of two rows with one label first and leaves other rows in place", () => {
    const now = Date.now();
    const row = (directionId: number, headsign: string, minutes: number) => ({
      ...mockArrival.directions![0]!,
      directionId,
      label: "",
      destination: "",
      headsign,
      arrivals: [now + minutes * 60_000 + 5_000],
    });
    renderCard({
      arrival: {
        ...mockArrival,
        directions: [row(0, "Union", 50), row(1, "Harbour", 90), row(2, "Union", 20)],
      },
      isExpanded: false,
    });

    const rows = screen.getAllByTestId("direction-arrivals-row").map((el) => el.textContent);
    expect(rows.map((text) => text?.match(/\d+ min/)?.[0])).toEqual(["20 min", "90 min", "50 min"]);
  });

  it.each([false, true])(
    "never shows a timetable time as live when expanded is %s",
    (isExpanded) => {
      const at = (minutes: number) => Date.now() + minutes * 60_000 + 5_000;
      const arrivals = [at(35), at(50)];
      const card = (timetabledTimes?: number[]) =>
        renderCard({
          arrival: {
            ...mockArrival,
            arrivals,
            directions: [{ ...mockArrival.directions![0]!, arrivals, timetabledTimes }],
          },
          isExpanded,
        });
      const chip = (minutes: number) =>
        screen.getByText(
          (_, el) =>
            el?.tagName === "SPAN" &&
            el.textContent!.endsWith(`${minutes} min`) &&
            !el.querySelector("span:not(.sr-only)"),
        );

      card(arrivals);
      expect(chip(35).textContent).toMatch(/^Scheduled 35 min$/);
      expect(chip(35).className).not.toContain("text-live");
      expect(chip(50).textContent).toMatch(/^Scheduled 50 min$/);
      expect(screen.getByText("Dashed times are scheduled, not tracked.")).toBeTruthy();
      cleanup();

      card([arrivals[1]!]);
      expect(chip(35).textContent).toBe("35 min");
      expect(chip(35).className).toContain("text-live");
      expect(chip(50).textContent).toMatch(/^Scheduled/);
    },
  );

  it.each([false, true])(
    "shows departures of one direction under their own places when expanded is %s",
    (isExpanded) => {
      const now = Date.now();
      const at = (minutes: number) => now + minutes * 60_000 + 5_000;
      const direction = {
        ...mockArrival.directions![0]!,
        arrivals: [at(20), at(50)],
        destinations: [
          { destination: "Elm Falls", arrivals: [at(20)] },
          { destination: "Broadview Station", arrivals: [at(50)] },
        ],
      };
      renderCard({ arrival: { ...mockArrival, directions: [direction] }, isExpanded });

      const rows = screen.getAllByTestId("direction-arrivals-row").map((el) => el.textContent);
      expect(rows).toEqual([
        expect.stringMatching(/^→ Elm Falls20 min/),
        expect.stringMatching(/^Eastbound → Broadview Station50 min/),
      ]);
    },
  );
});
