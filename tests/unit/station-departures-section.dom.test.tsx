// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { queryClient } from "~/lib/queryClient";
import { LineBadgeCircle } from "~/components/nearby/LineBadgeCircle";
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
  it("doesn't say only tracked departures appear beside a scheduled time", () => {
    const time = Date.now() + 605_000;
    const card = (timetabledTimes?: number[], omitsLater?: true) => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard
          station={{
            ...emptyCard(),
            livePredictionsOnly: true,
            arrivals: [
              { directionId: 0, label: "North", times: [time], timetabledTimes, omitsLater },
            ],
          }}
        />
      </UserPreferencesProvider>
    );
    render(() => card());
    expect(screen.getByText(/^Only tracked departures appear/u)).toBeTruthy();
    cleanup();
    render(() => card([time]));
    expect(screen.queryByText(/^Only tracked departures appear/u)).toBeNull();
    expect(screen.queryByText(/Later departures may be missing/u)).toBeNull();
    cleanup();
    render(() => card([time], true));
    expect(screen.getByText(/Later departures may be missing/u)).toBeTruthy();
  });

  it("sets scheduled times apart from tracked ones", () => {
    const [tracked, scheduled] = [Date.now() + 245_000, Date.now() + 605_000];
    const card = (timetabledTimes?: number[]) => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard
          station={{
            ...emptyCard(),
            arrivals: [
              { directionId: 0, label: "North", times: [tracked, scheduled], timetabledTimes },
            ],
          }}
        />
      </UserPreferencesProvider>
    );
    render(() => card([scheduled]));
    expect(screen.getByTestId("arrival-times").textContent).toMatch(/^4 min\s*Scheduled 10 min$/u);
    expect(screen.getByText("Dashed times are scheduled, not tracked.")).toBeTruthy();
    cleanup();
    render(() => card());
    expect(screen.queryByText("Dashed times are scheduled, not tracked.")).toBeNull();
  });

  it("shows a scheduled time already past as a clock time, not as due", () => {
    const past = Date.now() - 300_000;
    const next = Date.now() + 605_000;
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard
          station={{
            ...emptyCard(),
            arrivals: [
              { directionId: 0, label: "North", times: [past, next], timetabledTimes: [past] },
            ],
          }}
        />
      </UserPreferencesProvider>
    ));
    expect(screen.getByTestId("arrival-times").textContent).toMatch(
      /^Past its scheduled time \d+:\d{2}.*10 min$/u,
    );
    expect(screen.getByText(/One shown as a clock time has passed/u)).toBeTruthy();
  });

  it("lists a row whose only bus is delayed without a time", () => {
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard
          station={{
            ...emptyCard(),
            arrivals: [{ directionId: 0, label: "North", times: [], hasDelayed: true }],
          }}
        />
      </UserPreferencesProvider>
    ));
    expect(screen.getByTestId("arrival-times").textContent).toBe("Delayed");
  });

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
});

describe("station badges", () => {
  it("shows the public number of an undrawn route that the board holds by its feed ID", async () => {
    const catalog = [{ id: "16-KAM", shortName: "16", longName: "", routeType: "bus" }];
    stubBrowserFetch(
      vi.fn(async () => ({ ok: true, json: async () => catalog }) as unknown as Response),
    );

    render(() => <LineBadgeCircle lineIds={["16-KAM"]} agencyId="kamloops" />);

    expect(await screen.findByText("16")).toBeDefined();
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

  it("never calls a board idle when some of its stops could not be read", async () => {
    stubFetch([{ lineIds: ["LW"], arrivals: [], boardIncomplete: true }]);

    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationArrivalCard station={{ ...emptyCard(), lineIds: ["LW"] }} allowExpand isExpanded />
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText(/Some stops here couldn't be read/u)).toBeDefined();
    expect(screen.queryByText("No active departures")).toBeNull();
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
