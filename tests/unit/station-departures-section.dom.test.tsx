// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { queryClient } from "~/lib/queryClient";
import { StationDeparturesSection } from "~/components/nearby/StationDeparturesSection";
import { StationArrivalCard } from "~/components/nearby/StationArrivalCard";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { createMemoryPreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";
import type { NearbyStationArrival } from "~/domain/surface/types";
const originalWindowFetch = Object.getOwnPropertyDescriptor(window, "fetch");

function stubFetch(payload: unknown) {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
  stubBrowserFetch(fetch);
}

function stubBrowserFetch(fetch: typeof globalThis.fetch) {
  vi.stubGlobal("fetch", fetch);
  Object.defineProperty(window, "fetch", {
    configurable: true,
    writable: true,
    value: fetch,
  });
}

const liveGroups = [
  {
    lineIds: ["LW"],
    arrivals: [{ directionId: 0, label: "Eastbound", times: [Date.now() + 240_000] }],
  },
];

function emptyCard(): NearbyStationArrival {
  return {
    id: "99999",
    stationName: "Bloor-Yonge",
    lineIds: ["1", "2"],
    agencyId: "ttc",
    distanceMeters: 320,
    walkingMinutes: 4,
    arrivals: [],
  };
}

beforeEach(() => {
  queryClient.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalWindowFetch) {
    Object.defineProperty(window, "fetch", originalWindowFetch);
  }
  queryClient.clear();
});

describe("StationDeparturesSection", () => {
  it("keeps an expanded nearby train card restricted to its lines when the station response includes buses", async () => {
    stubFetch([
      {
        lineIds: ["R1", "42"],
        arrivals: [
          {
            directionId: 0,
            label: "Train destination",
            lineId: "R1",
            times: [Date.now() + 60_000],
          },
          { directionId: 1, label: "Bus destination", lineId: "42", times: [Date.now() + 120_000] },
        ],
      },
    ]);
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard
          station={{
            ...emptyCard(),
            agencyId: "sample",
            id: "campus",
            stationName: "Campus",
            routeType: "rail",
            lineIds: ["R1"],
          }}
          allowExpand
          isExpanded
        />
      </UserPreferencesProvider>
    ));
    expect(await screen.findByText("Train destination")).toBeDefined();
    expect(screen.queryByText("Bus destination")).toBeNull();
    expect(screen.queryByLabelText("Line 42")).toBeNull();
  });

  it("shows a row's plain label when its generated marker is unknown", async () => {
    const times = [Date.now() + 60_000];
    stubFetch([
      {
        lineIds: ["42"],
        arrivals: [{ directionId: 0, label: "Clockwise", generatedLabel: "added-later", times }],
      },
    ]);
    render(() => <StationDeparturesSection agencyId="regional" stationId="campus" />);

    expect(await screen.findByText("Clockwise")).toBeDefined();
  });

  it("heads only the sections that have departures", async () => {
    stubFetch([
      { lineIds: ["R1"], lineName: "Daytime", arrivals: liveGroups[0].arrivals },
      { lineIds: ["R2"], lineName: "Evening", arrivals: [] },
      {
        lineIds: ["R3"],
        lineName: "Weekend",
        arrivals: [{ directionId: 0, label: "Westbound", times: [] }],
      },
    ]);
    render(() => <StationDeparturesSection agencyId="regional" stationId="campus" />);

    // A lone listed section keeps its heading, so riders still see which line it is.
    expect(await screen.findByText("Daytime")).toBeDefined();
    expect(screen.queryByText("Evening")).toBeNull();
    expect(screen.queryByText("Weekend")).toBeNull();
  });
});

describe("StationArrivalCard departures fallback", () => {
  it("recovers rows from the departures source when the bulk payload is empty", async () => {
    stubFetch(liveGroups);

    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard station={{ ...emptyCard(), lineIds: ["LW"] }} allowExpand isExpanded />
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText("Eastbound")).toBeDefined();
  });

  it("keeps the honest static text for stale empty cards instead of refetching", async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => liveGroups }) as Response);
    stubBrowserFetch(fetch);

    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard station={{ ...emptyCard(), arrivalsStale: true }} />
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText("Live departures unavailable")).toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
