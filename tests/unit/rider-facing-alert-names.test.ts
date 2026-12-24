import { describe, expect, it } from "vitest";
import { makeTestManifest } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";
import { stationBadgeName } from "~/domain/riderNames";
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
  it("prefers the drawn line name on a mapped route-only notice", () => {
    const alert = makeAgencyAlert({ affectedRouteIds: ["90001"], scope: "route" });

    const [active] = toServiceAlerts(
      [alert],
      { lines: [{ id: "07", name: "Harbour Line", color: "#123456" }] },
      presentation,
    );

    expect(active?.badges[0]?.name).toBe("Harbour Line");
  });

  it("names an affected line the map doesn't draw by its seeded short name", () => {
    const alert = makeAgencyAlert({ affectedLineIds: ["55501"], scope: "route" });

    const [active] = toServiceAlerts([alert], { lines: [] }, presentation);

    expect(active?.badges[0]?.name).toBe("12");
  });

  it("gives a drawn line the map's badge unless another route already goes by it", () => {
    const sbs = new Map([
      ["B44+", "B44-SBS"],
      ["B44", "B44"],
      ["764", "Green"],
    ]);
    const name = (lineId: string, badge: string) =>
      stationBadgeName(lineId, {}, (id) => sbs.get(id), { name: "Local", badge });

    expect([name("764", "Grn"), name("B44+", "B44")]).toEqual(["Grn", "B44-SBS"]);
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
    ["a coded feed stop ID", informed("SYN_STOP:12"), "Affected stops"],
  ])("describes %s", (_label, stops, expected) => {
    expect(upcomingSegment(stops)).toBe(expected);
  });

  it("keeps a raw stop ID out of an equipment outage location", () => {
    const [alert] = interpret({ ...informed("HALLCOMM"), title: "Elevator out of service" });

    expect(alert?.equipmentOutages?.[0]?.location).not.toContain("HALLCOMM");
  });
});
