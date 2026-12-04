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
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import { I18nProvider } from "~/i18n/I18nContext";

afterEach(cleanup);

const railSchematic = makeStationSchematic(["Sample Station", "Terminus"]);
const railMap = buildMapModel(railSchematic);
const station = (() => {
  const candidate = railMap.stationsById.get("sample-station");
  if (!candidate) throw new Error("Fixture must contain Sample Station");
  return candidate;
})();

const title = "Sample Station - Pedestrian Bridge South of Sample Station GO - Construction";
const description =
  "Until further notice, the pedestrian bridge over Main Avenue will be closed for repairs. Customers wishing to access to the path to the Sample Station GO, will have to cross the street at West Avenue and Main Avenue and proceed to the north stairway on Main Avenue. This will add an additional 10 minutes to your commute.";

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
  it("does not claim normal service or inaccessible facilities without operator information", () => {
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationPopover
          agencyId="intercity"
          station={{ ...station, accessible: undefined }}
          coords={{ x: 100, y: 100 }}
          containerSize={{ width: 320, height: 640 }}
          onClose={() => {}}
          setRef={() => {}}
          alerts={[]}
          alertsAvailable={false}
          linesById={railMap.linesById}
        />
      </UserPreferencesProvider>
    ));
    expect(screen.getByText("Live alerts unavailable")).toBeDefined();
    expect(screen.getByText("Accessibility information unavailable")).toBeDefined();
    expect(screen.queryByText("Normal Service")).toBeNull();
    expect(screen.queryByText("No elevator access")).toBeNull();
  });

  it("translates the stale alert status in the station header", async () => {
    const preferences = { ...DEFAULT_PREFERENCES, locale: "fr-CA" as const };
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage(preferences)}>
        <I18nProvider>
          <StationPopover
            agencyId="intercity"
            station={station}
            coords={{ x: 100, y: 100 }}
            containerSize={{ width: 320, height: 640 }}
            onClose={() => {}}
            setRef={() => {}}
            alerts={[]}
            alertsFreshness="stale"
            linesById={railMap.linesById}
          />
        </I18nProvider>
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText("Les alertes de service sont peut-être périmées")).toBeDefined();
    expect(screen.queryByText("Service alerts may be out of date")).toBeNull();
  });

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

  it("keeps a known delay and warns once that stale alerts may be out of date", () => {
    render(() => (
      <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
        <StationPopover
          agencyId="intercity"
          station={station}
          coords={{ x: 100, y: 100 }}
          containerSize={{ width: 320, height: 640 }}
          onClose={() => {}}
          setRef={() => {}}
          alerts={[{ ...makeAccessibilityAlert({ title }), kind: "delay", severity: "degraded" }]}
          alertsFreshness="stale"
          linesById={railMap.linesById}
        />
      </UserPreferencesProvider>
    ));

    expect(screen.getByText("Service Delay")).toBeDefined();
    expect(screen.getAllByText("Service alerts may be out of date")).toHaveLength(1);
  });

  it("makes a long station-access warning fully readable", () => {
    renderPopover([makeAccessibilityAlert({ title, description })]);

    expect(screen.getByText(title)).toBeDefined();
    expect(screen.getByText(description)).toBeDefined();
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
const onR1: AgencyAlert = { ...notice, id: "r1", affectedRouteIds: ["R1"] };
const onR2: AgencyAlert = { ...notice, id: "r2", affectedRouteIds: ["R2"] };
const delayed: AgencyAlert = { ...notice, id: "delayed", kind: "delay", severity: "degraded" };

describe.each([
  { order: "as listed", reversed: false },
  { order: "reversed", reversed: true },
])("StationPopover status from repeated notices, feed $order", ({ reversed }) => {
  it.each([
    { copies: "on each route", alerts: [onR1, onR2], status: "No Service" },
    { copies: "on one route and station-wide", alerts: [onR1, notice], status: "No Service" },
    {
      copies: "as a delay and a slow zone",
      alerts: [delayed, { ...delayed, id: "slow", kind: "slow-service" as const }],
      status: "Service Delay",
    },
    {
      copies: "as degraded slow zones",
      alerts: ["slow", "slow-again"].map((id) => ({
        ...delayed,
        id,
        kind: "slow-service" as const,
      })),
      status: "Reduced Speed Zone",
    },
  ])("reads $status and lists once copies $copies", ({ alerts, status }) => {
    renderPopover(reversed ? [...alerts].reverse() : alerts, { ...station, lines: ["R1", "R2"] });

    expect(screen.getByText(status)).toBeDefined();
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

  it("reaches the card and map marker of a station off that route", () => {
    const elsewhere = { ...station, lines: ["R2", "R3"] };
    const map = { ...railMap, stationsById: new Map([[station.id, elsewhere]]) };

    expect(
      filterStationAlerts(interpreted(), station.id, station.name, elsewhere.lines),
    ).toHaveLength(1);
    expect(
      deriveMapProjection({ alerts: interpreted() }, map).stationSeverities.get(station.id),
    ).toBe("severe");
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

  it("describes each elevator", () => {
    renderPopover(outages(descriptions));

    for (const description of descriptions) {
      expect(screen.getByText(description, { exact: false })).toBeDefined();
    }
  });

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

describe("StationPopover status during accessibility outages", () => {
  it("leaves service status normal when an outage is severe", () => {
    renderPopover([{ ...notice, kind: "accessibility" }]);

    expect(screen.getByText("Normal Service")).toBeDefined();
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

  it("does not trigger onClose on Escape when coords are null", () => {
    const onClose = vi.fn();

    render(() => (
      <BaseMapPopover
        coords={null}
        containerSize={{ width: 400, height: 800 }}
        onClose={onClose}
        ariaLabel="Station details"
      >
        <div>Content</div>
      </BaseMapPopover>
    ));

    expect(screen.queryByRole("dialog", { name: "Station details" })).toBeNull();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("StationPopover name-only targets", () => {
  const closure: AgencyAlert = {
    id: "closure",
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "station",
    title: "Service suspended",
    affectedStations: [{ stationId: "sample-station", stationName: "Sample Station" }],
    affectedRouteIds: ["R1"],
    targets: [
      { routeId: "R1", station: { stationId: "terminus", stationName: "Terminus" } },
      { station: { stationName: "Sample Station" } },
    ],
    startsAt: 0,
    updatedAt: 0,
  };

  it("reports a station its target only names", () => {
    renderPopover([closure]);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("dots a station its target only names", () => {
    const projection = deriveMapProjection({ alerts: [closure] }, railMap);

    expect(projection.stationSeverities.get(station.id)).toBe("severe");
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

  it.each([
    { notice: "delays an undrawn route", alerts: [{ effect: delay, routeIds: ["70"] }] },
    { notice: "delays the drawn line", alerts: [{ effect: delay, routeIds: ["1"] }] },
    { notice: "suspends one undrawn route", alerts: [{ effect: closed, routeIds: ["70"] }] },
    { notice: "suspends only the drawn line", alerts: [{ effect: closed, routeIds: ["1"] }] },
    {
      notice: "cancels trips on an undrawn route",
      alerts: [{ effect: delay, routeIds: ["70"], tripScoped: true as const }],
    },
    {
      notice: "names the station on an undrawn route",
      alerts: [{ effect: closed, routeIds: ["70"], affectedStations: ["Sample Station"] }],
    },
  ])("reads a delay and lists the notice that $notice", ({ alerts }) => {
    renderCard(alerts);

    expect(screen.getByText("Service Delay")).toBeDefined();
    expect(screen.getByText("Bulletin 0")).toBeDefined();
  });

  it.each([
    {
      loss: "one notice covering them all",
      alerts: [{ effect: closed, routeIds: ["1", "70", "80"] }],
    },
    {
      loss: "separate notices",
      alerts: [
        { effect: closed, routeIds: ["1"] },
        { effect: closed, routeIds: ["70", "80"] },
      ],
    },
    {
      loss: "a stop closure beside route suspensions",
      alerts: [
        { effect: closed, routeIds: ["1"], affectedStations: ["Sample Station"] },
        { effect: closed, routeIds: ["70", "80"] },
      ],
    },
  ])("reports no service once every serving route is suspended by $loss", ({ alerts }) => {
    renderCard(alerts);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("reads a route the map folds into the drawn line as that line", () => {
    renderCard([{ effect: closed, routeIds: ["501"] }], ["501"]);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("keeps a drawn line's stop closure at no service while an undrawn route runs", () => {
    renderCard([{ effect: closed, routeIds: ["1"], affectedStations: ["Sample Station"] }]);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  const elsewhere = {
    affectedStations: ["Terminus"],
    targets: [{ routeId: "70", stopId: "Terminus" }],
  };

  it.each([
    {
      copies: "two merged copies, one naming no stop",
      alerts: [
        { title: "Detour", effect: delay, routeIds: ["70"], targets: [{ routeId: "70" }] },
        { title: "Detour", effect: delay, routeIds: ["70"], ...elsewhere },
      ],
    },
    {
      copies: "two merged copies, one stating only the route",
      alerts: [
        { title: "Detour", effect: delay, routeIds: ["70"] },
        { title: "Detour", effect: delay, routeIds: ["70"], affectedStations: ["Terminus"] },
      ],
    },
    {
      copies: "a route selector beside a separate stop selector",
      alerts: [
        {
          title: "Detour",
          effect: delay,
          routeIds: ["70"],
          affectedStations: ["Terminus"],
          targets: [{ routeId: "70" }, { stopId: "Terminus" }],
        },
      ],
    },
  ])("keeps a route's notice that $copies also bounds elsewhere", ({ alerts }) => {
    renderCard(alerts);

    expect(screen.getByText("Service Delay")).toBeDefined();
    expect(screen.getByText("Detour")).toBeDefined();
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

  it("keeps a route suspended that a merged copy naming a pattern stop states whole", () => {
    const manifest = {
      ...naming,
      alertInterpretation: { ...naming.alertInterpretation, stopIdPattern: "Stop #(\\d+)" },
    };
    const index = stationIndex(["1", "70"]);
    const suspension = {
      title: "Route 70 suspended",
      description: "No service on route 70. Use Stop #900 instead.",
      effect: closed,
      routeIds: ["70"],
      startsAt: 0,
      updatedAt: 0,
    };
    const { alerts } = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: Date.now() },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          { ...suspension, id: "whole" },
          { ...suspension, id: "stopped", affectedStations: ["Terminus"] },
        ],
      },
      { agencyId: "sample", manifest, schematic: railSchematic, stationIndex: index },
    );

    renderPopover(alerts, station, { stationIndex: index, routeNaming: manifest });

    expect(screen.getByText("Service Delay")).toBeDefined();
  });

  const whole = [{ routeId: "1" }, { routeId: "70" }];

  it.each([
    {
      copy: "also pins to another stop",
      routeWide: { targets: whole },
      stopped: { targets: whole.map((target) => ({ ...target, stopId: "Terminus" })) },
    },
    { copy: "states beside a stop closure", routeWide: {}, stopped: {} },
  ])("reads a route-wide suspension a merged copy $copy", ({ routeWide, stopped }) => {
    const suspension = { title: "Suspended", effect: closed, routeIds: ["1", "70"] };

    renderCard(
      [
        { ...suspension, ...routeWide },
        { ...suspension, ...stopped, affectedStations: ["Terminus"] },
      ],
      ["70"],
    );

    expect(screen.getByText("No Service")).toBeDefined();
    expect(screen.getByText("Suspended")).toBeDefined();
  });

  it("keeps a whole route suspended at a station the notice names for another", () => {
    renderCard(
      [
        {
          effect: closed,
          routeIds: ["70", "1"],
          affectedStations: ["Sample Station"],
          targets: [{ routeId: "70" }, { routeId: "1", stopId: "Sample Station" }],
        },
      ],
      ["70"],
    );

    expect(screen.getByText("No Service")).toBeDefined();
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

  it.each([
    {
      notice: "names only other stops",
      alerts: [{ effect: closed, routeIds: ["70"], affectedStations: ["Terminus"] }],
    },
    {
      notice: "covers a route that does not serve it",
      alerts: [{ effect: closed, routeIds: ["90"] }],
    },
  ])("stays in normal service when a notice $notice", ({ alerts }) => {
    renderCard(alerts);

    expect(screen.getByText("Normal Service")).toBeDefined();
    expect(screen.queryByText("Bulletin 0")).toBeNull();
  });

  it("dots a station a notice names on a route the map does not draw", () => {
    const index = stationIndex(["1", "70"]);
    const { alerts } = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: Date.now() },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "stop",
            title: "Bulletin",
            effect: closed,
            routeIds: ["70"],
            affectedStations: ["Sample Station"],
            startsAt: 0,
            updatedAt: 0,
          },
        ],
      },
      { agencyId: "sample", manifest: naming, schematic: railSchematic, stationIndex: index },
    );

    const model = buildMapModel({ ...railSchematic, stationIndex: index });

    expect(deriveMapProjection({ alerts }, model, naming).stationSeverities.get(station.id)).toBe(
      "severe",
    );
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

  const ends = { fromStationId: "West End", toStationId: "Terminus" };

  it.each([
    { stated: "by its ends", alert: ends },
    { stated: "as two listed stops", alert: { affectedStations: ["West End", "Terminus"] } },
    { stated: "in its title", alert: { title: "No service between West End and Terminus" } },
    {
      stated: "to an end the map does not know",
      alert: { fromStationId: "West End", toStationId: "Depot Road" },
    },
  ])("reads a suspension stated $stated", ({ alert }) => {
    renderSegment(alert);

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("reads a span on a route the map does not draw at each station it serves", () => {
    renderSegment({ ...ends, routeIds: ["70"] }, { served: ["1", "70"] });

    expect(screen.getByText("Service Delay")).toBeDefined();
    expect(screen.getByText("Bulletin")).toBeDefined();
  });

  const beyond = ["West End", "Terminus", "Sample Station"];

  it.each([
    { place: "beyond the span", line: beyond, alert: ends },
    {
      place: "beyond a span that also selects its route",
      line: beyond,
      alert: { ...ends, targets: [{ routeId: "1" }] },
    },
    {
      place: "between two listed stops no line orders",
      line: undefined,
      alert: { affectedStations: ["West End", "Terminus"], routeIds: ["70"] },
    },
  ])("stays in normal service at a station $place", ({ line, alert }) => {
    renderSegment(alert, { line, served: ["1", "70"] });

    expect(screen.getByText("Normal Service")).toBeDefined();
  });

  const inside = ["West End", "Sample Station", "Terminus"];
  const atEnd = ["Sample Station", "Middle", "Terminus"];

  it.each([
    { place: "inside it, beside a copy naming a stop", line: inside, from: "West End" },
    { place: "at its end, beside a copy naming a stop", line: atEnd, from: "Sample Station" },
  ])("reads a span a merged copy states in its title at a station $place", ({ line, from }) => {
    renderSegment(
      { title: `No service between ${from} and Terminus` },
      { line, copy: { affectedStations: ["Depot Road"] } },
    );

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it.each([
    {
      span: "on an undrawn route with neither end on the map",
      alert: { fromStationId: "Depot Road", toStationId: "Bus Loop", routeIds: ["70"] },
      status: "Service Delay",
    },
    {
      span: "naming no route, to an end off the map",
      alert: { fromStationId: "West End", toStationId: "Depot Road", routeIds: undefined },
      status: "No Service",
    },
  ])("reads a span $span at a station it may run through", ({ alert, status }) => {
    renderSegment(alert, { served: ["1", "70"] });

    expect(screen.getByText(status)).toBeDefined();
  });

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

  const branched = ["West End", "Mall", "Fork", "Join", "Terminus", "Sample Station"];

  it.each([
    {
      way: "a branch ordering both ends",
      sequences: [
        ["west-end", "mall", "terminus"],
        ["west-end", "sample-station", "terminus"],
      ],
    },
    {
      way: "a branch leaving and rejoining it",
      sequences: [
        ["west-end", "fork", "mall", "join", "terminus"],
        ["fork", "sample-station", "join"],
      ],
    },
  ])("reads a span at a station on $way", ({ sequences }) => {
    renderSegment(ends, { line: branched, sequences });

    expect(screen.getByText("No Service")).toBeDefined();
  });

  it("reads a span's undrawn route at a station outside its drawn part", () => {
    renderSegment(
      { ...ends, routeIds: ["1", "70"] },
      { line: ["West End", "Terminus", "Sample Station"], served: ["1", "70"] },
    );

    expect(screen.getByText("Bulletin")).toBeDefined();
    expect(screen.queryByText("Normal Service")).toBeNull();
  });
});
