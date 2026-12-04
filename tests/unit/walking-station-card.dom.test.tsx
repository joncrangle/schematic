// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { NetworkMap } from "~/components/map/NetworkMap";
import { allProviders } from "~/agencies/browserRegistry";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import {
  NearbyCoordinationProvider,
  createNearbyCoordination,
} from "~/context/NearbyCoordinationContext";
import { createShellSession } from "~/lib/shellSession";
import { createNearbyFocusAdapter } from "~/components/nearby/nearbyFocus";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import { stubInitialResizeObserver } from "../helpers/resize-observer";
import { queryClient } from "~/lib/queryClient";
import { makeAlert } from "../helpers/fixtures";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toWireSnapshot } from "~/domain/snapshotWire";
import type { AgencySnapshot } from "~/agencies/types";

vi.mock("~/agencies/browserRegistry", async () => {
  const { makeTestProvider, makeTestNetwork, makeStationSchematic } =
    await import("../helpers/agency-fixtures");
  const providers = [
    makeTestProvider({ id: "local", shortName: "L" }, makeTestNetwork()),
    makeTestProvider(
      {
        id: "regional",
        name: "Regional Rail",
        shortName: "R",
        modes: ["rail"],
        stationService: { routeType: "rail" },
      },
      makeStationSchematic(["North", "Terminus"], "R"),
    ),
  ];
  return {
    allProviders: () => providers.map((provider) => ({ ...provider, hasLiveAlerts: true })),
    getAgencyById: (id: string) => providers.find((provider) => provider.manifest.id === id),
    interchanges: [
      {
        id: "walking-hub",
        endpoints: [
          { agencyId: "local", stationId: "hub", stationName: "Hub" },
          {
            agencyId: "regional",
            stationId: "north",
            stationName: "North",
            walkingMarkers: { local: { dx: -120, dy: 80, label: "Regional North" } },
          },
        ],
        badgeOffsets: { local: { dx: -190, dy: 80 }, regional: { dx: 0, dy: -24 } },
      },
      {
        id: "own-bay-hub",
        endpoints: [
          { agencyId: "local", stationId: "east", stationName: "East", feedStopIds: ["bay-1"] },
        ],
      },
      {
        id: "bus-loop-hub",
        endpoints: [
          { agencyId: "local", stationId: "west", stationName: "West" },
          { agencyId: "regional", stationName: "West Loop", feedStopIds: ["loop-1"] },
        ],
      },
    ],
  };
});
vi.mock("~/components/map/SpoofDrawer", () => ({ SpoofDrawer: () => null }));
vi.mock("~/components/nearby/NearbyFloatingPill", () => ({ NearbyFloatingPill: () => null }));
vi.mock("~/components/nearby/StationDeparturesSection", () => ({
  StationDeparturesSection: (props: { agencyId: string; stationId: string }) => (
    <div>
      {props.agencyId}/{props.stationId}
    </div>
  ),
}));

function snapshot(agencyId: string, fields: Partial<AgencySnapshot> = {}): Response {
  return Response.json({
    agencyId,
    generatedAt: Date.now(),
    freshness: "live",
    alerts: [],
    ...fields,
  } satisfies AgencySnapshot);
}

const agencyOf = (input: RequestInfo | URL) => String(input).match(/snapshot\/([^?]+)/)![1]!;

beforeEach(() => {
  queryClient.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => snapshot(agencyOf(input))),
  );
});

afterEach(() => {
  cleanup();
  queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderWalkingMap(onSwitch = vi.fn()) {
  // The viewport fits from the ResizeObserver's first entry; happy-dom does not
  // deliver it, so the map would never become ready without this stub.
  stubInitialResizeObserver(1200, 800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1200, 800),
  );
  const coordination = createNearbyCoordination(createShellSession(), createNearbyFocusAdapter());
  return render(() => (
    <UserPreferencesProvider>
      <AgencySessionProvider session={createMockAgencySession({ agencyId: "local" })}>
        <NearbyCoordinationProvider value={coordination}>
          <NetworkMap
            provider={allProviders()[0]!}
            projection={{
              statusOverlaySegments: [],
              stationSeverities: new Map(),
              stationAccessibilityOutages: new Set(),
            }}
            interchangeBadgeVisibility={() => "compact"}
            alertsFreshness="live"
            onTemporaryAgencyView={onSwitch}
          />
        </NearbyCoordinationProvider>
      </AgencySessionProvider>
    </UserPreferencesProvider>
  ));
}

it("opens the peer station card without switching, and switches only through its agency badge", async () => {
  const onSwitch = vi.fn();
  const { getByRole, getByText, queryByRole } = renderWalkingMap(onSwitch);
  fireEvent.click(getByRole("button", { name: /^Regional North, North station, line R,/ }));
  flush();
  await vi.waitFor(() =>
    expect(getByRole("dialog", { name: "North station details" })).toBeTruthy(),
  );
  expect(getByText("regional/north")).toBeTruthy();
  expect(onSwitch).not.toHaveBeenCalled();
  fireEvent.keyDown(getByRole("dialog", { name: "North station details" }), { key: "Escape" });
  flush();
  expect(queryByRole("dialog", { name: "North station details" })).toBeNull();
  fireEvent.click(getByRole("button", { name: "Switch to Regional Rail at North" }));
  flush();
  expect(onSwitch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ agencyId: "regional", stationId: "north" }),
  );
});

it("loads alerts only for the selected peer and keeps pending evidence unavailable", async () => {
  let resolveSnapshot!: (response: Response) => void;
  const fetchSnapshot = vi.fn((input: RequestInfo | URL) =>
    agencyOf(input) === "local"
      ? Promise.resolve(snapshot("local"))
      : new Promise<Response>((resolve) => {
          resolveSnapshot = resolve;
        }),
  );
  vi.stubGlobal("fetch", fetchSnapshot);
  const { getByRole, getByText, queryByText } = renderWalkingMap();
  flush();
  expect(fetchSnapshot).not.toHaveBeenCalled();
  expect(getByRole("button", { name: /^Regional North, North station,/ }).textContent).toContain(
    "Live alerts unavailable",
  );
  fireEvent.click(getByRole("button", { name: /^Regional North, North station,/ }));
  flush();
  await vi.waitFor(() => expect(fetchSnapshot).toHaveBeenCalledTimes(2));
  // The peer's card reads its own agency and the one it links to.
  expect(fetchSnapshot.mock.calls.map(([input]) => String(input)).sort()).toEqual([
    "/api/snapshot/local?locale=en-CA",
    "/api/snapshot/regional?locale=en-CA",
  ]);
  expect(getByText("Live alerts unavailable")).toBeTruthy();
  expect(queryByText("Normal Service")).toBeNull();
  resolveSnapshot(
    Response.json({
      agencyId: "regional",
      generatedAt: Date.now(),
      freshness: "live",
      alerts: [
        makeAlert({
          title: "Regional station disruption",
          scope: "station",
          affectedStations: [{ stationId: "north", stationName: "North" }],
          affectedLineIds: ["R"],
        }),
      ],
    } satisfies AgencySnapshot),
  );
  await vi.waitFor(() => expect(getByText("Regional station disruption")).toBeTruthy());
  expect(getByRole("button", { name: /^Regional North, North station,/ }).textContent).toContain(
    "Delays reported",
  );
  expect(queryByText("Live alerts unavailable")).toBeNull();
  fireEvent.keyDown(getByRole("dialog", { name: "North station details" }), { key: "Escape" });
  flush();
  fireEvent.click(getByRole("button", { name: /^North station, line 2,/ }));
  flush();
  expect(queryByText("Regional station disruption")).toBeNull();
});

it.each([
  ["stale", "Service alerts may be out of date"],
  ["failed", "Live alerts unavailable"],
])("does not claim a peer all-clear from %s evidence", async (state, notice) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      agencyOf(input) === "local"
        ? snapshot("local")
        : state === "failed"
          ? new Response("upstream unavailable", { status: 503 })
          : snapshot("regional", { freshness: "stale" }),
    ),
  );
  const { getByRole, getByText, queryByText } = renderWalkingMap();
  fireEvent.click(getByRole("button", { name: /^Regional North, North station,/ }));
  flush();
  await vi.waitFor(() =>
    expect(Boolean(queryClient.getQueryState(["snapshot", "regional", "en-CA"])?.error)).toBe(
      state === "failed",
    ),
  );
  await vi.waitFor(() => expect(getByText(notice)).toBeTruthy());
  const marker = getByRole("button", { name: /^Regional North, North station,/ });
  expect(marker.textContent).toContain(notice);
  expect(marker.textContent).not.toContain("Normal service");
  expect(queryByText("Normal Service")).toBeNull();
});

const regionalNotice = (fields: Parameters<typeof makeAlert>[0]) =>
  makeAlert({ title: "Regional disruption", kind: "delay", severity: "degraded", ...fields });
const atNorth = {
  scope: "station",
  affectedStations: [{ stationId: "north", stationName: "North" }],
  affectedLineIds: ["R"],
} as const;

/** Serves each agency's snapshot, and the departures of the regional bus loop. */
function stubInterchangeFeeds(
  regional: () => Response | Promise<Response>,
  departures: () => Response = () =>
    Response.json([{ lineIds: ["70"], arrivals: [], boardRouteIds: ["70"] }]),
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/departures/")) return departures();
      return agencyOf(input) === "regional" ? regional() : snapshot("local");
    }),
  );
}

async function openLocalCard(station: "Hub" | "West" | "East") {
  const view = renderWalkingMap();
  flush();
  fireEvent.click(view.getByRole("button", { name: new RegExp(`^${station} station,`) }));
  flush();
  await vi.waitFor(() => view.getByRole("dialog", { name: `${station} station details` }));
  return view;
}

it.each(["degraded", "severe"] as const)(
  "reads a linked agency's %s notice on the interchange card as a delay",
  async (severity) => {
    stubInterchangeFeeds(() =>
      snapshot("regional", {
        alerts: [
          regionalNotice({
            ...atNorth,
            severity,
            kind: severity === "severe" ? "suspension" : "delay",
          }),
        ],
      }),
    );

    const { getByText, queryByText } = await openLocalCard("Hub");

    await vi.waitFor(() => expect(getByText("Service Delay")).toBeTruthy());
    expect(getByText("North · R")).toBeTruthy();
    expect(getByText("Regional disruption")).toBeTruthy();
    expect(queryByText("No Service")).toBeNull();
  },
);

it.each([
  {
    evidence: "pending",
    response: () => new Promise<Response>(() => {}),
    status: "Status unavailable",
  },
  {
    evidence: "failed",
    response: () => new Response("upstream unavailable", { status: 503 }),
    status: "Status unavailable",
  },
  {
    evidence: "stale",
    response: () => snapshot("regional", { freshness: "stale" }),
    status: "Service alerts may be out of date",
  },
  { evidence: "live and empty", response: () => snapshot("regional"), status: "Normal Service" },
])("reads $status when a linked agency's evidence is $evidence", async ({ response, status }) => {
  stubInterchangeFeeds(response);

  const { getByText, queryByText } = await openLocalCard("Hub");

  await vi.waitFor(() => expect(getByText(status)).toBeTruthy());
  expect(queryByText("Normal Service") !== null).toBe(status === "Normal Service");
});

it.each([
  {
    notice: "covers a route boarding there",
    fields: { scope: "route", affectedRouteIds: ["70"] },
  },
  {
    notice: "names the stop by its feed ID",
    fields: { scope: "station", affectedStations: [{ stationName: "loop-1" }] },
  },
] as const)("reads a linked off-map stop's delay when a notice $notice", async ({ fields }) => {
  stubInterchangeFeeds(() => snapshot("regional", { alerts: [regionalNotice(fields)] }));

  const { getByText } = await openLocalCard("West");

  await vi.waitFor(() => expect(getByText("Service Delay")).toBeTruthy());
  expect(getByText("West Loop · R")).toBeTruthy();
});

it.each([
  { routes: "fail to load", departures: () => new Response("unavailable", { status: 503 }) },
  { routes: "come with no group", departures: () => Response.json([]) },
])(
  "keeps an interchange from normal service while a linked stop's routes $routes",
  async ({ departures }) => {
    stubInterchangeFeeds(
      () =>
        snapshot("regional", {
          alerts: [regionalNotice({ scope: "route", affectedRouteIds: ["70"] })],
        }),
      departures,
    );

    const { getByText, queryByText } = await openLocalCard("West");

    await vi.waitFor(() => expect(getByText("Status unavailable")).toBeTruthy());
    expect(queryByText("Normal Service")).toBeNull();
  },
);

it("reads a linked off-map stop's delay from a span on a route its map does not draw", async () => {
  const schematic = makeStationSchematic(["North", "Terminus"], "R");
  const interpreted = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: Date.now() },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "span",
          title: "Regional disruption",
          effect: "SIGNIFICANT_DELAYS",
          routeIds: ["70"],
          fromStationId: "North",
          toStationId: "Depot Road",
          startsAt: 0,
          updatedAt: 0,
        },
      ],
    },
    { agencyId: "regional", schematic, stationIndex: schematic.stationIndex },
  );
  stubInterchangeFeeds(() => Response.json(toWireSnapshot(interpreted)));

  const { getByText } = await openLocalCard("West");

  await vi.waitFor(() => expect(getByText("Service Delay")).toBeTruthy());
  expect(getByText("West Loop · R")).toBeTruthy();
});

it("reads its own agency's delay at a stop off the station", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/departures/")
        ? Response.json([{ lineIds: ["70"], arrivals: [], boardRouteIds: ["70"] }])
        : snapshot("local", {
            alerts: [
              regionalNotice({ title: "Bay detour", scope: "route", affectedRouteIds: ["70"] }),
            ],
          }),
    ),
  );

  const { getByText } = await openLocalCard("East");

  await vi.waitFor(() => expect(getByText("Service Delay")).toBeTruthy());
  expect(getByText("East · L")).toBeTruthy();
  expect(getByText("Bay detour")).toBeTruthy();
});
