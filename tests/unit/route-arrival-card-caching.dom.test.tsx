// @vitest-environment happy-dom
import { createSignal, flush } from "solid-js";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@solidjs/testing-library";
import { QueryClientProvider } from "@tanstack/solid-query";
import { queryClient } from "~/lib/queryClient";
import { ROUTE_TRACKING_KEY } from "~/lib/routeTrackingLifecycle";
import { RouteArrivalCard } from "~/components/nearby/RouteArrivalCard";
import { StationArrivalCard } from "~/components/nearby/StationArrivalCard";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { I18nProvider } from "~/i18n/I18nContext";
import { fr } from "~/i18n/fr";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import type { PreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import type {
  NearbyRouteArrival,
  NearbyStationArrival,
  RouteTrackingData,
} from "~/domain/surface/types";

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

function renderFrenchCard(props: Parameters<typeof RouteArrivalCard>[0]) {
  const session = createMockAgencySession({ agencyId: "ttc" });
  const storage: PreferencesStorage = {
    load: async () => ({ ...DEFAULT_PREFERENCES, locale: "fr-CA" }),
    save: async () => {},
  };
  return render(() => (
    <QueryClientProvider client={queryClient}>
      <UserPreferencesProvider storage={storage}>
        <I18nProvider loadDictionary={async () => fr}>
          <AgencySessionProvider session={session}>
            <RouteArrivalCard {...props} />
          </AgencySessionProvider>
        </I18nProvider>
      </UserPreferencesProvider>
    </QueryClientProvider>
  ));
}

describe("RouteArrivalCard Cache Sharing with TanStack Query", () => {
  it("localizes generated direction labels in French", async () => {
    const arrival: NearbyRouteArrival = {
      ...mockArrival,
      directions: mockArrival.directions!.map((direction) => ({
        ...direction,
        generatedLabel: direction.directionId === 0 ? "eastbound" : "westbound",
      })),
    };

    renderFrenchCard({ arrival, isExpanded: false });

    expect(await screen.findAllByText("Direction est → Broadview Station")).toHaveLength(2);
  });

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

describe("a merged station card tracks the line it names", () => {
  // One card, two modes. `lineIds` names the ION as the route the strip tracks
  // and `arrivals` holds a row per mode, held in time order, so the sooner
  // departure leads the list no matter which mode it belongs to.
  //
  // Each direction of the tracked line has its own cached strip, with a stop
  // name that exists only in that direction. Which names appear is therefore
  // the rider's answer to which direction was tracked, and nothing has to
  // inspect the card's internals to read it.
  const NORTHBOUND_STOP = "Fairview North Only Stop";
  const SOUTHBOUND_STOP = "Cedar South Only Stop";
  const NORTHBOUND_LABEL = "Northbound";
  const SOUTHBOUND_LABEL = "Southbound";

  const trackedData = (directionId: 0 | 1) => ({
    ...mockTrackingDataEastbound,
    shape: { ...mockTrackingDataEastbound.shape, directionId },
    stops: [
      {
        id: directionId === 0 ? "ion-north" : "ion-south",
        name: directionId === 0 ? NORTHBOUND_STOP : SOUTHBOUND_STOP,
        lat: 43.6453,
        lon: -79.3957,
        routes: ["ion"],
        wheelchair: 1,
      },
    ],
    directionLabels: {
      0: { label: NORTHBOUND_LABEL, destination: "Fairway" },
      1: { label: SOUTHBOUND_LABEL, destination: "Conestoga" },
    },
  });

  const mixedModeStation: NearbyStationArrival = {
    ...stationFixture("go"),
    id: "conestoga-idx",
    stationName: "Conestoga Station",
    // The tracked line is first in the list, as mergeCards leaves it.
    lineIds: ["ion", "7"],
    lat: 43.45,
    lon: -80.49,
    arrivals: [
      // The bus departs sooner, so this leads the time-ordered list while
      // belonging to a different mode than the tracked line.
      { lineId: "7", directionId: 0, label: "Eastbound", times: [Date.now() + 60_000] },
      { lineId: "ion", directionId: 1, label: "Southbound", times: [Date.now() + 180_000] },
    ],
  };

  function seedTrackedLine(): void {
    queryClient.setQueryData(ROUTE_TRACKING_KEY("go", "ion", 0), trackedData(0));
    queryClient.setQueryData(ROUTE_TRACKING_KEY("go", "ion", 1), trackedData(1));
  }

  it("keeps the rider's own pick for that line", async () => {
    seedTrackedLine();

    renderStation({ station: mixedModeStation, allowExpand: true, isExpanded: true });
    // The rider asks for the other way on the same line. The button's accessible
    // name carries the destination as well as the label.
    fireEvent.click(screen.getByRole("button", { name: new RegExp(NORTHBOUND_LABEL) }));

    await waitFor(() => expect(screen.getByTitle(NORTHBOUND_STOP)).toBeDefined());
    expect(screen.queryByTitle(SOUTHBOUND_STOP)).toBeNull();
  });
});

describe("a station card where only the second line departs", () => {
  // The first listed line terminates here, so only the second one departs.
  const ARRIVING_STOP = "Arriving Line Only Stop";
  const DEPARTING_STOP = "Departing Line Only Stop";
  const [hub] = makeStationSchematic(["Harbour Loop"], "out").stationIndex!;
  const departing = {
    lineId: "out",
    directionId: 0 as const,
    label: "Outbound",
    times: [Date.now() + 180_000],
  };
  const terminusStation: NearbyStationArrival = {
    ...stationFixture("sample"),
    id: hub!.id,
    stationName: hub!.name,
    lineIds: ["in", "out"],
    arrivals: [departing],
  };

  function seedBothLines(): void {
    for (const [routeId, name] of [
      ["in", ARRIVING_STOP],
      ["out", DEPARTING_STOP],
    ] as const) {
      queryClient.setQueryData(ROUTE_TRACKING_KEY("sample", routeId, 0), {
        ...mockTrackingDataEastbound,
        stops: [{ id: routeId, name, lat: 43.5, lon: -79.5, routes: [routeId], wheelchair: 1 }],
      });
    }
  }

  it("moves to the departing line when departures first arrive on an open card", () => {
    seedBothLines();
    const [station, setStation] = createSignal<NearbyStationArrival>({
      ...terminusStation,
      arrivals: [],
    });
    queryClient.setQueryData(["station-departures", "sample", hub!.id, "en-CA"], []);
    render(() => (
      <QueryClientProvider client={queryClient}>
        <UserPreferencesProvider>
          <StationArrivalCard station={station()} allowExpand isExpanded />
        </UserPreferencesProvider>
      </QueryClientProvider>
    ));
    expect(screen.getByTitle(ARRIVING_STOP)).toBeDefined();

    setStation(terminusStation);
    flush();

    expect(screen.getByTitle(DEPARTING_STOP)).toBeDefined();
    expect(screen.queryByTitle(ARRIVING_STOP)).toBeNull();
  });
});

describe("a station card's direction", () => {
  const unlabelled = { label: "", destination: "" };

  function seedDirection(directionId: 0 | 1, data: Partial<RouteTrackingData>): void {
    queryClient.setQueryData(ROUTE_TRACKING_KEY("sample", "loop", directionId), {
      ...mockTrackingDataEastbound,
      route: { ...mockTrackingDataEastbound.route, id: "loop" },
      shape: { ...mockTrackingDataEastbound.shape, directionId },
      stops: [
        {
          id: `stop-${directionId}`,
          name: `Direction ${directionId} Only Stop`,
          lat: 43.5,
          lon: -79.5,
          routes: ["loop"],
          wheelchair: 1,
        },
      ],
      ...data,
    });
  }

  function renderLoopCard(directionId: 0 | 1): void {
    renderStation({
      station: {
        ...stationFixture("sample"),
        lineIds: ["loop"],
        arrivals: [{ lineId: "loop", directionId, label: "", times: [Date.now() + 180_000] }],
      },
      allowExpand: true,
      isExpanded: true,
    });
  }

  const directionButtons = () =>
    screen.queryAllByRole("button", { name: /^(→|Direction \d)/ }).map((b) => b.textContent);

  it.each([
    {
      feed: "publishes one direction",
      availableDirectionIds: [1],
      directionLabels: { 0: unlabelled, 1: { label: "", destination: "Harbour Loop" } },
      expected: ["→ Harbour Loop"],
    },
    {
      feed: "publishes two directions without headsigns",
      availableDirectionIds: [0, 1],
      directionLabels: { 0: unlabelled, 1: unlabelled },
      expected: ["Direction 1", "Direction 2"],
    },
  ])(
    "offers $expected when the route $feed",
    ({ availableDirectionIds, directionLabels, expected }) => {
      seedDirection(1, { availableDirectionIds, directionLabels });

      renderLoopCard(1);

      expect(directionButtons()).toEqual(expected);
    },
  );

  it("moves to the published direction when the default one isn't published", async () => {
    for (const directionId of [0, 1] as const) {
      seedDirection(directionId, { availableDirectionIds: [1] });
    }

    renderLoopCard(0);

    await waitFor(() => expect(screen.getByTitle("Direction 1 Only Stop")).toBeDefined());
    expect(screen.queryByTitle("Direction 0 Only Stop")).toBeNull();
  });

  const departureIn = (directionId: 0 | 1, lineId?: string) => ({
    lineId,
    directionId,
    label: "",
    times: [Date.now() + 180_000],
  });

  it("starts tracking once a live-only card mounted open receives its route", () => {
    queryClient.setQueryData(ROUTE_TRACKING_KEY("sample", "late-route", 0), {
      ...mockTrackingDataEastbound,
      route: { ...mockTrackingDataEastbound.route, id: "late-route" },
      shape: { ...mockTrackingDataEastbound.shape, directionId: 0 },
      stops: [
        {
          id: "late",
          name: "Late Route Stop",
          lat: 43.5,
          lon: -79.5,
          routes: ["late-route"],
          wheelchair: 1,
        },
      ],
    });
    const base = { ...stationFixture("sample"), lineIds: ["loop"], livePredictionsOnly: true };
    queryClient.setQueryData(["station-departures", "sample", base.id, "en-CA"], []);
    const [station, setStation] = createSignal<NearbyStationArrival>({
      ...base,
      arrivals: [departureIn(0)],
    });
    render(() => (
      <QueryClientProvider client={queryClient}>
        <UserPreferencesProvider>
          <StationArrivalCard station={station()} allowExpand isExpanded />
        </UserPreferencesProvider>
      </QueryClientProvider>
    ));
    expect(screen.queryByTitle("Late Route Stop")).toBeNull();

    setStation({ ...base, trackingRouteId: "late-route", arrivals: [departureIn(0)] });
    flush();

    expect(screen.getByTitle("Late Route Stop")).toBeDefined();
  });
});

describe("Last known chip", () => {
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

function stationFixture(agencyId = "ttc"): NearbyStationArrival {
  return {
    id: "99999",
    stationName: "Bloor-Yonge",
    lineIds: ["1"],
    agencyId,
    distanceMeters: 100,
    walkingMinutes: 1,
    arrivals: [],
  };
}

function renderStation(cardProps: Parameters<typeof StationArrivalCard>[0]) {
  return render(() => (
    <UserPreferencesProvider>
      <StationArrivalCard {...cardProps} />
    </UserPreferencesProvider>
  ));
}

describe("card name row", () => {
  function railArrival(over: Partial<NearbyRouteArrival> = {}): NearbyRouteArrival {
    return {
      ...mockArrival,
      id: "LW",
      routeId: "LW",
      routeShortName: "LW",
      routeLongName: "Lakeshore West",
      routeType: "rail",
      agencyId: "go",
      stopId: "aldershot",
      stopName: "Aldershot GO",
      directions: [
        {
          directionId: 0,
          label: "Westbound",
          destination: "Aldershot GO",
          headsign: "Westbound to Aldershot GO",
          stopId: "aldershot",
          stopName: "Aldershot GO",
          stopLat: 43.3356,
          stopLon: -79.7129,
          distanceMeters: 120,
          walkingMinutes: 2,
          arrivals: [Date.now() + 240_000],
        },
      ],
      ...over,
    };
  }

  function cardText(cardProps: Parameters<typeof RouteArrivalCard>[0]): string {
    const { container } = renderCard(cardProps);
    return (container.textContent ?? "").replace(/\s+/g, " ").trim();
  }

  it("names a rail card for the station the rider is standing at", () => {
    // The badge is a line code, so the name row beside it has to say where the
    // rider is. "Lakeshore West" names a corridor, not a station.
    const text = cardText({ arrival: railArrival(), showAgencyBadge: true });

    expect(text).toContain("Aldershot GO");
    expect(text).not.toContain("Lakeshore West");
  });

  it("falls back to the corridor when a rail station has no name", () => {
    const text = cardText({
      arrival: railArrival({ stopName: "", directions: [] }),
      showAgencyBadge: true,
    });

    expect(text).toContain("Lakeshore West");
  });
});

describe("agency pill / badge", () => {
  it("uses the same TTC badge styling for route and station cards", () => {
    renderCard({ arrival: mockArrival, showAgencyBadge: true, selectedDirectionId: 0 });
    const routeBadgeStyle = screen.getByTestId("agency-badge").getAttribute("style");
    cleanup();

    renderStation({ station: stationFixture("ttc"), showAgencyBadge: true });
    expect(screen.getByTestId("agency-badge").getAttribute("style")).toBe(routeBadgeStyle);
  });
});
