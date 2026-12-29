import { describe, expect, it } from "vitest";
import type { AgencyAlert } from "~/agencies/types";
import {
  alertStationRouteImpact,
  filterStationAlerts,
  getGroupedStationOutages,
  getStationServiceAlertGroups,
  getStationOverallStatus,
  getUniqueServiceAlerts,
  readStationCard,
  resolveAgencyStationReference,
  resolveSchematicStationIdFromFeedId,
  resolveStationNameFromId,
  stationRoutes,
} from "~/domain/stationAlerts";

const stationIndex = [
  {
    id: "feed-union",
    schematicId: "union",
    name: "Union",
    lat: 43.645,
    lon: -79.38,
    lines: ["1"],
    platformIds: ["feed-union-north", "feed-union-south"],
  },
] as const;

describe("station identity resolution", () => {
  it("links feed and platform IDs to schematic IDs while retaining display names", () => {
    expect(resolveSchematicStationIdFromFeedId("feed-union", stationIndex)).toBe("union");
    expect(resolveSchematicStationIdFromFeedId("feed-union-south", stationIndex)).toBe("union");
    expect(resolveStationNameFromId("feed-union-south", stationIndex)).toBe("Union");
  });

  it("falls back to an unambiguous name when an alias has no known target", () => {
    expect(
      resolveAgencyStationReference("Union", {
        stationIndex,
        stationAliases: { Union: "missing" },
      }),
    ).toEqual({ stationId: "union", stationName: "Union" });
  });

  it("resolves a configured alias only when its schematic target is unambiguous", () => {
    expect(
      resolveAgencyStationReference("Dundas", {
        stationAliases: { dundas: "tmu" },
        schematicStations: [{ id: "tmu", name: "TMU" }],
      }),
    ).toEqual({ stationId: "tmu", stationName: "TMU" });

    expect(
      resolveAgencyStationReference("Central", {
        schematicStations: [
          { id: "central-east", name: "Central" },
          { id: "central-west", name: "Central" },
        ],
      }),
    ).toEqual({ stationName: "Central" });
  });
});

describe("station status display", () => {
  const delayed = {
    id: "delayed",
    scope: "station" as const,
    kind: "delay" as const,
    severity: "degraded" as const,
    lifecycle: "active" as const,
    title: "Transit Alert",
    startsAt: 0,
    updatedAt: 0,
  };
  const closed = { ...delayed, id: "closed", severity: "severe" as const };

  const suspension = { ...delayed, id: "suspension", kind: "suspension" as const };

  const elevator = {
    ...delayed,
    kind: "accessibility" as const,
    severity: "normal" as const,
    title: "Accessibility notice",
  };

  const outage = (id: string, equipment: string) => ({
    ...elevator,
    id,
    equipmentOutages: [
      { id, type: "elevator" as const, equipment, location: "Union", rawText: "Out of service" },
    ],
  });
  const platformLift = outage("platform", "Platform elevator");
  const streetLift = outage("street", "Street elevator");

  it("keeps outages that differ only in equipment, platform first", () => {
    const alerts = [platformLift, streetLift];

    expect(getGroupedStationOutages(alerts).elevators.map(({ id }) => id)).toEqual(
      alerts.map(({ id }) => id),
    );
  });

  const nameOnlyClosure = {
    ...closed,
    affectedRouteIds: ["R1"],
    targets: [
      { routeId: "R1", station: { stationId: "hub", stationName: "Hub" } },
      { station: { stationName: "Exchange Station" } },
    ],
  };

  it("lists the higher severity of two copies drawn alike, higher severity last", () => {
    const ids = ["degraded-suspension", "severe-delay"];

    const copies = {
      "severe-delay": { ...closed, id: "severe-delay" },
      "degraded-suspension": { ...suspension, id: "degraded-suspension" },
    };

    expect(
      getUniqueServiceAlerts(ids.map((id) => copies[id as keyof typeof copies])).map(
        ({ id }) => id,
      ),
    ).toEqual(["severe-delay"]);
  });

  const severeSuspension = { ...suspension, severity: "severe" as const };

  it("lists the suspension of two equally severe copies, delay first", () => {
    const alerts = [closed, severeSuspension];

    expect(getUniqueServiceAlerts(alerts).map(({ id }) => id)).toEqual(["suspension"]);
  });

  it("does not match a station without a usable name to a nameless target (Station)", () => {
    const targets = [nameOnlyClosure.targets[0]!, { station: { stationName: "Station" } }];

    expect(alertStationRouteImpact({ targets }, "exchange", "Station").matched).toBe(false);
  });

  it("keeps a routed name-only target to its own line at a multi-line station", () => {
    const targets = [
      nameOnlyClosure.targets[0]!,
      { routeId: "R2", station: { stationName: "Exchange" } },
    ];

    expect(
      getStationOverallStatus(
        [{ ...nameOnlyClosure, targets }],
        ["R2", "R3"],
        "exchange",
        "Exchange",
      ).text,
    ).toBe("Service Delay");
  });

  it("reports No Service when all lines of a multi-line hub have severe disruptions", () => {
    expect(
      getStationOverallStatus(
        [
          {
            id: "line-1-severe",
            scope: "line",
            kind: "suspension",
            severity: "severe",
            lifecycle: "active",
            affectedLineIds: ["1"],
            title: "Line 1 service suspended",
            startsAt: 0,
            updatedAt: 0,
          },
          {
            id: "line-2-severe",
            scope: "line",
            kind: "suspension",
            severity: "severe",
            lifecycle: "active",
            affectedLineIds: ["2"],
            title: "Line 2 service suspended",
            startsAt: 0,
            updatedAt: 0,
          },
        ],
        ["1", "2"],
      ),
    ).toMatchObject({ text: "No Service" });
  });
});

describe("station alert row order", () => {
  const row = (
    id: string,
    kind: "delay" | "suspension",
    severity: "normal" | "degraded" | "severe",
    updatedAt: number,
  ) => ({
    id,
    kind,
    severity,
    updatedAt,
    scope: "station" as const,
    lifecycle: "active" as const,
    title: id,
    startsAt: 0,
  });
  const amber = row("amber", "delay", "degraded", 2);
  const severe = row("severe", "delay", "severe", 1);
  const newerRed = row("newer-red", "suspension", "normal", 2);
  const olderDelay = row("older", "delay", "degraded", 1);

  it.each([
    { rule: "the higher severity of two red rows", rows: [severe, newerRed] },
    { rule: "the newer of two alike rows", rows: [amber, olderDelay] },
  ])("puts $rule in either order", ({ rows }) => {
    const order = (alerts: typeof rows) =>
      getStationServiceAlertGroups(alerts).map(({ representative }) => representative.id);

    expect(order(rows)).toEqual(rows.map(({ id }) => id));
    expect(order([...rows].reverse())).toEqual(rows.map(({ id }) => id));
  });
});

describe("station alert filtering", () => {
  it("excludes route-attributed alerts that do not intersect the station's lines", () => {
    const alerts = [
      {
        id: "streetcar-closure",
        scope: "station" as const,
        kind: "suspension" as const,
        severity: "severe" as const,
        lifecycle: "active" as const,
        affectedRouteIds: ["510"],
        affectedStations: [{ stationId: "union", stationName: "Union" }],
        title: "510 Spadina: No service between Queens Quay and Union",
        startsAt: 0,
        updatedAt: 0,
      },
      {
        id: "subway-delay",
        scope: "station" as const,
        kind: "delay" as const,
        severity: "degraded" as const,
        lifecycle: "active" as const,
        affectedLineIds: ["1"],
        affectedStations: [{ stationId: "union", stationName: "Union" }],
        title: "Line 1 delay at Union",
        startsAt: 0,
        updatedAt: 0,
      },
      {
        id: "station-elevator",
        scope: "station" as const,
        kind: "accessibility" as const,
        severity: "normal" as const,
        lifecycle: "active" as const,
        affectedRouteIds: ["510"],
        affectedStations: [{ stationId: "union", stationName: "Union" }],
        title: "Union elevator out of service",
        startsAt: 0,
        updatedAt: 0,
      },
    ];

    const result = filterStationAlerts(alerts, "union", "Union", ["1"]);
    expect(result.map((alert) => alert.id)).toEqual(["subway-delay", "station-elevator"]);
  });

  it("shows a suspension that names the station, though its route is not drawn there", () => {
    const closure: AgencyAlert = {
      id: "closure",
      scope: "route",
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      affectedRouteIds: ["510"],
      title: "Service is suspended at Union Station.",
      startsAt: 0,
      updatedAt: 0,
    };
    // Words may only mention a station, so even its one line's card reads no worse than a delay.
    const union = { id: "union", lines: ["1"] };
    const card = (alerts: readonly AgencyAlert[]) =>
      readStationCard(alerts, union, "Union", stationRoutes(union));
    expect(card([closure]).status.text).toBe("Service Delay");
    // A stop the notice resolved elsewhere outranks its words.
    const elsewhere = [{ stationId: "king", stationName: "King" }];
    expect(card([{ ...closure, affectedStations: elsewhere }]).alerts).toEqual([]);
  });

  it("excludes expired lifecycle from station cards", () => {
    const alert = { lifecycle: "expired" as const, kind: "suspension" as const };

    const alerts = [
      {
        id: "closure",
        scope: "station" as const,
        severity: "severe" as const,
        affectedLineIds: ["1"],
        affectedStations: [{ stationId: "union", stationName: "Union" }],
        title: "Closure at Union",
        startsAt: 0,
        updatedAt: 0,
        ...alert,
      },
    ];

    expect(filterStationAlerts(alerts, "union", "Union", ["1"])).toEqual([]);
  });
});
