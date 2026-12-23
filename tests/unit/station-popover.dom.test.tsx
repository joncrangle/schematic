// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { StationPopover, type StationPopoverProps } from "~/components/map/StationPopover";
import { BaseMapPopover } from "~/components/map/popovers/BaseMapPopover";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";
import type { AgencyAlert } from "~/agencies/types";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { filterStationAlerts, getUniqueServiceAlerts } from "~/domain/stationAlerts";
import type { DecodedFeed, GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { createMemoryPreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";

afterEach(cleanup);

const railSchematic = makeStationSchematic(["Sample Station", "Terminus"]);
const railMap = buildMapModel(railSchematic);
const station = (() => {
  const candidate = railMap.stationsById.get("sample-station");
  if (!candidate) throw new Error("Fixture must contain Sample Station");
  return candidate;
})();

const title = "Sample Station - Pedestrian Bridge South of Sample Station GO - Construction";

function makeAccessibilityAlert(copy: { title: string; description?: string }): AgencyAlert {
  return {
    id: "go-old-cummer-bridge",
    kind: "accessibility",
    severity: "normal",
    lifecycle: "active",
    scope: "station",
    affectedStations: [{ stationId: "sample-station", stationName: "Sample Station" }],
    title: copy.title,
    description: copy.description,
    startsAt: 0,
    updatedAt: 0,
  };
}

function renderPopover(
  alerts: readonly AgencyAlert[],
  shown = station,
  served: Pick<StationPopoverProps, "stationIndex" | "routeNaming"> = {},
) {
  return render(() => (
    <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
      <StationPopover
        agencyId="sample"
        station={shown}
        coords={{ x: 100, y: 100 }}
        containerSize={{ width: 320, height: 640 }}
        onClose={() => {}}
        setRef={() => {}}
        alerts={alerts}
        stationIndex={served.stationIndex}
        routeNaming={served.routeNaming}
        linesById={railMap.linesById}
      />
    </UserPreferencesProvider>
  ));
}

describe("StationPopover accessibility alerts", () => {
  it("does not claim normal service from stale informational alerts", () => {
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationPopover
          agencyId="intercity"
          station={station}
          coords={{ x: 100, y: 100 }}
          containerSize={{ width: 320, height: 640 }}
          onClose={() => {}}
          setRef={() => {}}
          alerts={[{ ...makeAccessibilityAlert({ title }), kind: "information" }]}
          alertsFreshness="stale"
          linesById={railMap.linesById}
        />
      </UserPreferencesProvider>
    ));

    expect(screen.getAllByText("Service alerts may be out of date")).toHaveLength(1);
    expect(screen.queryByText("Normal Service")).toBeNull();
  });

  it("does not repeat a description when it matches the title", () => {
    renderPopover([makeAccessibilityAlert({ title, description: title })]);

    expect(screen.getAllByText(title)).toHaveLength(1);
  });
});

const notice: AgencyAlert = {
  id: "notice",
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "station",
  affectedStations: [{ stationId: "sample-station", stationName: "Sample Station" }],
  title: "Station closed",
  startsAt: 0,
  updatedAt: 0,
};
const delayed: AgencyAlert = { ...notice, id: "delayed", kind: "delay", severity: "degraded" };

describe.each([
  { order: "as listed", reversed: false },
  { order: "reversed", reversed: true },
])("StationPopover status from repeated notices, feed $order", ({ reversed }) => {
  it("reads Reduced Speed Zone and lists once copies as degraded slow zones", () => {
    const alerts = ["slow", "slow-again"].map((id) => ({
      ...delayed,
      id,
      kind: "slow-service" as const,
    }));

    renderPopover(reversed ? [...alerts].reverse() : alerts, { ...station, lines: ["R1", "R2"] });

    expect(screen.getByText("Reduced Speed Zone")).toBeDefined();
    expect(screen.getAllByText("Station closed")).toHaveLength(1);
  });
});

function interpret(
  alerts: readonly Omit<GenericAlert, "startsAt" | "updatedAt">[],
): readonly AgencyAlert[] {
  const now = 1_800_000_000_000;
  const feed: DecodedFeed = {
    header: { version: "2.0", timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: alerts.map((alert) => ({ ...alert, startsAt: now, updatedAt: now })),
  };
  return interpretSnapshot(feed, {
    agencyId: "sample",
    now,
    manifest: makeTestProvider({
      alertInterpretation: {
        rules: [
          {
            match: { effects: ["MODIFIED_SERVICE"] },
            result: { kind: "suspension", severity: "degraded" },
          },
          {
            match: { effects: ["REDUCED_SERVICE"] },
            result: { kind: "delay", severity: "degraded" },
          },
          {
            match: { titleIncludes: ["elevator"] },
            result: { kind: "accessibility", severity: "normal" },
          },
        ],
      },
    }).manifest,
    stationIndex: railSchematic.stationIndex,
    schematic: railSchematic,
  }).alerts;
}

const closure = { id: "closure", title: "Station closed", effect: "NO_SERVICE" };
const stationWide = { stopId: "feed-sample-station" };
const routeOnly = { routeId: "R1", stopId: "feed-sample-station" };

describe.each([
  { feed: "one alert, station-wide first", alerts: [[stationWide, routeOnly]] },
  { feed: "one alert, route first", alerts: [[routeOnly, stationWide]] },
  { feed: "two copies, station-wide first", alerts: [[stationWide], [routeOnly]] },
  { feed: "two copies, route first", alerts: [[routeOnly], [stationWide]] },
])("a closure targeting the station and one route there: $feed", ({ alerts }) => {
  const interpreted = () => interpret(alerts.map((targets) => ({ ...closure, targets })));

  it("closes the whole station in the popover", () => {
    renderPopover(interpreted(), { ...station, lines: ["R1", "R2"] });

    expect(screen.getByText("No Service")).toBeDefined();
  });
});

const northElevator = "The north elevator to the platform is out of service.";
const southElevator = "The south elevator to the street is out of service.";

describe.each([
  { order: "as listed", descriptions: [northElevator, southElevator] },
  { order: "reversed", descriptions: [southElevator, northElevator] },
])("StationPopover elevator outages sharing a title, feed $order", ({ descriptions }) => {
  const outages = (texts: readonly string[]) =>
    interpret(
      texts.map((description, index) => ({
        id: `outage-${index}`,
        title: "Elevator outage",
        description,
        // Distinct routes keep Core from merging the copies first.
        routeIds: [`R${index}`],
        affectedStations: ["feed-sample-station"],
      })),
    );

  it("lists a repeated outage once", () => {
    renderPopover(outages([descriptions[0]!, descriptions[0]!]));

    expect(screen.getAllByText(descriptions[0]!, { exact: false })).toHaveLength(1);
  });
});

describe.each([
  { order: "suspension first", reversed: false },
  { order: "delay first", reversed: true },
])("equally severe copies of a station notice, $order", ({ reversed }) => {
  it("lists the suspension", () => {
    const copies = [
      { id: "suspended", routeIds: ["R1"], effect: "MODIFIED_SERVICE" },
      { id: "slower", routeIds: ["R2"], effect: "REDUCED_SERVICE" },
    ].map((copy) => ({
      ...copy,
      title: "Platform work",
      affectedStations: ["feed-sample-station"],
    }));
    const alerts = filterStationAlerts(
      interpret(reversed ? copies.reverse() : copies),
      station.id,
      station.name,
    );

    expect(alerts).toHaveLength(2);
    expect(getUniqueServiceAlerts(alerts)).toMatchObject([
      { id: "suspended", kind: "suspension", severity: "degraded" },
    ]);
  });
});

describe("BaseMapPopover Keyboard Behavior", () => {
  it("dismisses on Escape key when rendered with coordinates", () => {
    const onClose = vi.fn();

    render(() => (
      <BaseMapPopover
        coords={{ x: 200, y: 400 }}
        containerSize={{ width: 400, height: 800 }}
        onClose={onClose}
        ariaLabel="Station details"
      >
        <div>Content</div>
      </BaseMapPopover>
    ));

    expect(screen.getByRole("dialog", { name: "Station details" })).toBeDefined();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("StationPopover routes serving a station", () => {
  // Line 1 is drawn; the bus routes board here without being drawn.
  const naming = makeTestProvider({
    alertInterpretation: { lineIds: ["1"], routeLineMap: { "501": "1" } },
  }).manifest;
  const stationIndex = (served: readonly string[]) =>
    railSchematic.stationIndex!.map((entry) =>
      entry.schematicId === "sample-station" ? { ...entry, departureRouteIds: served } : entry,
    );

  function renderCard(
    alerts: readonly Omit<GenericAlert, "id" | "title" | "startsAt" | "updatedAt">[],
    served: readonly string[] = ["1", "70", "80"],
  ) {
    const index = stationIndex(served);
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: Date.now() },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: alerts.map((alert, position) => ({
          id: `notice-${position}`,
          title: `Bulletin ${position}`,
          startsAt: 0,
          updatedAt: 0,
          ...alert,
        })),
      },
      { agencyId: "sample", manifest: naming, schematic: railSchematic, stationIndex: index },
    );
    renderPopover(snapshot.alerts, station, { stationIndex: index, routeNaming: naming });
  }

  const delay = "SIGNIFICANT_DELAYS";
  const closed = "NO_SERVICE";

  it("reports no service once every serving route is suspended by one notice covering them all", () => {
    const alerts = [{ effect: closed, routeIds: ["1", "70", "80"] }];

    renderCard(alerts);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it.each([
    {
      stated: "by a merged copy",
      copies: [{ id: "whole" }, { id: "stop", affectedStations: ["Terminus"] }],
    },
    {
      stated: "by its own selector",
      copies: [
        {
          id: "selected",
          affectedStations: ["Terminus"],
          targets: [{ routeId: "70" }, { stopId: "Terminus" }],
        },
      ],
    },
  ])("marks the map station of a route stated whole $stated beside another stop", ({ copies }) => {
    const detour = { title: "Detour", effect: delay, routeIds: ["70"], startsAt: 0, updatedAt: 0 };
    const index = stationIndex(["1", "70"]);
    const { alerts } = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: Date.now() },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: copies.map((copy) => ({ ...detour, ...copy })),
      },
      { agencyId: "sample", manifest: naming, schematic: railSchematic, stationIndex: index },
    );

    const model = buildMapModel({ ...railSchematic, stationIndex: index });
    const { stationSeverities } = deriveMapProjection({ alerts }, model, naming);

    expect(stationSeverities.get(station.id)).toBe("degraded");
  });

  it("suspends no route that only a stop elsewhere bounds", () => {
    renderCard(
      [
        {
          effect: closed,
          routeIds: ["70", "80"],
          affectedStations: ["Terminus"],
          targets: [{ routeId: "70" }, { routeId: "80", stopId: "Terminus" }],
        },
      ],
      ["70", "80"],
    );

    expect(screen.getByText("Service Delay")).toBeDefined();
  });
});

describe("StationPopover stations inside a segment notice", () => {
  function renderSegment(
    alert: Partial<GenericAlert>,
    {
      line = ["West End", "Sample Station", "Terminus"],
      served,
      sequences,
      copy,
    }: {
      line?: readonly string[];
      served?: readonly string[];
      sequences?: readonly (readonly string[])[];
      copy?: Partial<GenericAlert>;
    } = {},
  ) {
    const drawn = makeStationSchematic(line);
    const schematic = sequences
      ? {
          ...drawn,
          sequences: { "1": sequences[0]! },
          branchSequences: { "1": sequences.slice(1) },
        }
      : drawn;
    const stationIndex = schematic.stationIndex!.map((entry) =>
      served && entry.schematicId === "sample-station"
        ? { ...entry, departureRouteIds: served }
        : entry,
    );
    const manifest = makeTestProvider({ alertInterpretation: { lineIds: ["1"] } }).manifest;
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: Date.now() },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [alert, ...(copy ? [{ ...alert, ...copy }] : [])].map((notice, index) => ({
          id: `segment-${index}`,
          title: "Bulletin",
          effect: "NO_SERVICE",
          routeIds: ["1"],
          startsAt: 0,
          updatedAt: 0,
          ...notice,
        })),
      },
      { agencyId: "sample", manifest, schematic, stationIndex },
    );
    renderPopover(snapshot.alerts, station, { stationIndex, routeNaming: manifest });
  }
  const atEnd = ["Sample Station", "Middle", "Terminus"];

  it("reads a segment at an end its routes do not serve", () => {
    renderSegment({ fromStationId: "West End", toStationId: "Sample Station", routeIds: ["90"] });

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("reads a segment at an end its own stop selector leaves out", () => {
    renderSegment(
      {
        fromStationId: "Sample Station",
        toStationId: "Terminus",
        targets: [{ routeId: "1", stopId: "Middle" }],
      },
      { line: atEnd },
    );

    expect(screen.getByText("No Service")).toBeDefined();
  });
});
