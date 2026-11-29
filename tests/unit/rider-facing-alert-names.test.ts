import { describe, expect, it } from "vitest";
import { makeTestManifest } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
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

    expect([active?.lineName, upcoming?.lineName]).toEqual([expected, expected]);
    expect(active?.id).toBe(alert.id);
  });

  it("names an undrawn attributed line by its short name", () => {
    const alert = makeAgencyAlert({ affectedLineIds: ["07"], scope: "line" });

    const [active] = toServiceAlerts([alert], undefined, {
      ...presentation,
      line: (name) => `Line ${name}`,
    });

    expect(active?.lineName).toBe("Line 7");
  });
});

describe("rider-facing stop names", () => {
  const upcomingSegment = (stops: { from?: string; to?: string; affected?: string[] }) => {
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: 1_000 },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "notice",
            title: "Stop work",
            startsAt: 2_000,
            updatedAt: 1_000,
            routeIds: ["90001"],
            fromStationId: stops.from,
            toStationId: stops.to,
            affectedStations: stops.affected,
          },
        ],
      },
      {
        agencyId: "sample",
        now: 1_000,
        stationIndex: [
          { id: "feed-elm", name: "Elm", lines: [], platformIds: ["7001"], lat: 43.5, lon: -79.5 },
        ],
      },
    );
    return toUpcomingClosures(snapshot.alerts, undefined, presentation)[0]?.segment;
  };

  it.each([
    ["a span of unmapped digit IDs", { from: "9001", to: "9002" }, "Affected stops"],
    ["a single unmapped digit ID", { affected: ["9001"] }, "Affected stops"],
    ["a single unmapped coded ID", { affected: ["SYN_STOP:12"] }, "Affected stops"],
    ["a lowercase feed slug", { affected: ["place-elm"] }, "Affected stops"],
    ["a platform ID Core can name", { affected: ["7001", "9001"] }, "Elm"],
    ["a published name", { affected: ["Oak & 3rd"] }, "Oak & 3rd"],
    ["a one-word published name", { affected: ["Riverside"] }, "Riverside"],
    ["a published name in an uncased script", { affected: ["中央駅"] }, "中央駅"],
  ])("describes %s", (_label, stops, expected) => {
    expect(upcomingSegment(stops)).toBe(expected);
  });

  it("keeps raw stop IDs out of an active notice without a description", () => {
    const [active] = toServiceAlerts([
      makeAgencyAlert({
        scope: "station",
        title: "Transit Alert",
        description: undefined,
        affectedStations: [{ stationName: "9001" }, { stationName: "Oak" }],
      }),
    ]);

    expect(active?.description).toBe("Oak");
  });
});
