import { describe, expect, it } from "vitest";
import { makeTestManifest } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { GenericAlertTarget } from "~/agencies/types";
import { toServiceAlerts, toUpcomingClosures } from "~/domain/serviceAlerts";

const routeNaming = makeTestManifest({
  routeShortNames: { "07": "7" },
  alertInterpretation: {
    routeLineMap: { "90001": "07", "90002": "36" },
    routeIdNormalization: { stripPrefix: "SYN:" },
  },
});
const seeded = new Map([
  ["36", "36X"],
  ["55501", "12"],
]);
const presentation = { routeNaming, seededShortName: (id: string) => seeded.get(id) };

describe("rider-facing route names", () => {
  it.each([
    ["a mapped feed ID with a declared short name", "90001", "7"],
    ["a mapped feed ID with a seeded short name", "90002", "36X"],
    ["a catalog ID with a seeded short name", "55501", "12"],
    ["a prefixed feed ID", "SYN:90001", "7"],
    ["an ID nothing maps", "88888", "88888"],
  ])("labels %s on both tabs", (_label, routeId, expected) => {
    const alert = makeAgencyAlert({ affectedRouteIds: [routeId], scope: "route" });

    const [active] = toServiceAlerts([alert], undefined, presentation);
    const [upcoming] = toUpcomingClosures(
      [{ ...alert, lifecycle: "upcoming" }],
      undefined,
      presentation,
    );

    expect([active?.badges[0]?.name, upcoming?.badges[0]?.name]).toEqual([expected, expected]);
    expect(active?.id).toBe(alert.id);
  });

  it("prefers the drawn line name on a mapped route-only notice", () => {
    const alert = makeAgencyAlert({ affectedRouteIds: ["90001"], scope: "route" });

    const [active] = toServiceAlerts(
      [alert],
      { lines: [{ id: "07", name: "Harbour Line", color: "#123456" }] },
      presentation,
    );

    expect(active?.badges[0]?.name).toBe("Harbour Line");
  });

  it("lets the route map win over a seeded name that repeats the ID", () => {
    const alert = makeAgencyAlert({ affectedRouteIds: ["90001"], scope: "route" });

    const [active] = toServiceAlerts([alert], undefined, {
      routeNaming,
      seededShortName: (id) => id,
    });

    expect(active?.badges[0]?.name).toBe("7");
  });

  it("names an undrawn attributed line by its short name", () => {
    const alert = makeAgencyAlert({ affectedLineIds: ["07"], scope: "line" });

    const [active] = toServiceAlerts([alert], undefined, {
      ...presentation,
      line: (name) => `Line ${name}`,
    });

    expect(active?.badges[0]?.name).toBe("Line 7");
  });
});

describe("rider-facing stop names", () => {
  const interpret = (stops: {
    from?: string;
    to?: string;
    affected?: string[];
    targets?: GenericAlertTarget[];
    title?: string;
  }) =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: 1_000 },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "notice",
            title: stops.title ?? "Stop work",
            startsAt: 2_000,
            updatedAt: 1_000,
            routeIds: ["90001"],
            fromStationId: stops.from,
            toStationId: stops.to,
            affectedStations: stops.affected,
            targets: stops.targets,
          },
        ],
      },
      {
        agencyId: "sample",
        now: 1_000,
        stationIndex: [
          { id: "feed-elm", name: "Elm", lines: [], platformIds: ["7001"], lat: 43.5, lon: -79.5 },
        ],
        equipmentKeywords: { elevator: ["elevator"] },
      },
    ).alerts;
  const upcomingSegment = (stops: Parameters<typeof interpret>[0]) =>
    toUpcomingClosures(interpret(stops), undefined, presentation)[0]?.segment;
  const informed = (...ids: string[]) => ({
    affected: ids,
    targets: ids.map((stopId) => ({ stopId })),
  });

  it.each([
    ["a span of unmapped numbers", { from: "9001", to: "9002" }, "Affected stops"],
    ["an all-capitals feed stop code", informed("HALLCOMM"), "Affected stops"],
    ["a coded feed stop ID", informed("SYN_STOP:12"), "Affected stops"],
    ["a platform ID Core can name", informed("7001", "9001"), "Elm"],
    ["a published name", { affected: ["Oak & 3rd"] }, "Oak & 3rd"],
    ["an all-capitals published name", { affected: ["RIVERSIDE"] }, "RIVERSIDE"],
  ])("describes %s", (_label, stops, expected) => {
    expect(upcomingSegment(stops)).toBe(expected);
  });

  it.each([
    ["keeps a labelled stop's name", "Pine Junction Station", true, "Pine Junction Station"],
    ["hides an unflagged feed stop ID", "PINEJCT", undefined, "Affected stops"],
    ["hides an unmapped number even when flagged", "90210", true, "Affected stops"],
  ] as const)("%s", (_label, stopId, publishedStopLabel, expected) => {
    expect(upcomingSegment({ affected: [stopId], targets: [{ stopId, publishedStopLabel }] })).toBe(
      expected,
    );
  });

  it("keeps the feed stop ID as station identity", () => {
    const [alert] = interpret(informed("HALLCOMM"));

    expect(alert?.affectedStations?.[0]?.stationName).toBe("HALLCOMM");
  });

  it("keeps a raw stop ID out of an equipment outage location", () => {
    const [alert] = interpret({ ...informed("HALLCOMM"), title: "Elevator out of service" });

    expect(alert?.equipmentOutages?.[0]?.location).not.toContain("HALLCOMM");
  });

  it("keeps raw stop IDs out of an active notice without a description", () => {
    const [active] = toServiceAlerts([
      makeAgencyAlert({
        scope: "station",
        title: "Transit Alert",
        description: undefined,
        affectedStations: [{ stationName: "9001", unresolvedStopId: true }, { stationName: "Oak" }],
      }),
    ]);

    expect(active?.description).toBe("Oak");
  });
});
