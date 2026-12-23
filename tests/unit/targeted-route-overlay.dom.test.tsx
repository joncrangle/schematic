// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@solidjs/testing-library";
import { buildMapModel } from "~/core/map";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import { type RouteTrackingData, type SurfaceStop } from "~/domain/surface/types";
import type { StationInfo } from "~/core/map";
import { TargetedRouteOverlay } from "~/components/map/TargetedRouteOverlay";

const authored = makeStationSchematic(["North", "Middle", "South"], "8");
const sampleSchematic = {
  ...authored,
  lines: authored.lines.map((line) => ({
    ...line,
    points: [
      { x: 0, y: 10 },
      { x: 90, y: 40 },
    ],
  })),
  stationIndex: authored.stationIndex!.map((entry) => ({ ...entry, lon: entry.lon - 0.08 })),
};
const geometry = buildMapModel(sampleSchematic).geometry;

// The authored map displaces its feed corridor so attributed and affine
// positions differ visibly. This exercises correction through the real engine.
const WEBER_LINE_ID = "8";
const weberStops: SurfaceStop[] = (sampleSchematic.stationIndex ?? [])
  .filter((entry) =>
    sampleSchematic.stations
      .find((station) => station.id === entry.schematicId)
      ?.lines.includes(WEBER_LINE_ID),
  )
  .sort((first, second) => second.lat - first.lat)
  .map((entry) => ({
    id: entry.id,
    name: entry.name,
    lat: entry.lat,
    lon: entry.lon,
    wheelchair: 1 as const,
    routes: [WEBER_LINE_ID],
  }));

const [, secondStop] = weberStops;

afterEach(cleanup);

/**
 * Pulls the numeric pair out of both coordinate forms the overlay emits:
 * SVG attribute `translate(x, y)` (stop nodes) and CSS style
 * `translate(Xpx, Ypx)` (vehicle markers).
 */
function translatePair(transform: string): [number, number] {
  const match = transform.match(/translate\((-?[\d.]+)(?:px)?,\s*(-?[\d.]+)(?:px)?\)/);
  expect(match).not.toBeNull();
  return [Number(match![1]), Number(match![2])];
}

/**
 * The stop node `g` for this stop name. Resolved from the title's own nearest
 * `g` rather than by scanning groups: the overlay layer group also contains the
 * title in its subtree, so a substring-free scan would match the outermost
 * ancestor first and hand back a node with no transform of its own.
 */
function stopGroupFor(root: ParentNode, name: string): SVGGElement {
  const title = Array.from(root.querySelectorAll("circle > title")).find(
    (candidate) => candidate.textContent === name,
  );
  expect(title, `no stop node titled "${name}"`).toBeDefined();
  const group = title!.closest("g");
  expect(group).not.toBeNull();
  return group as SVGGElement;
}

describe("Targeted Route Overlay Layer (Seam 4)", () => {
  const sampleTrackingData: RouteTrackingData = {
    route: {
      id: WEBER_LINE_ID,
      shortName: WEBER_LINE_ID,
      longName: "Weber",
      routeType: "rail",
      color: "#0B6E4F",
      textColor: "#FFFFFF",
    },
    shape: {
      id: "8_0",
      routeId: WEBER_LINE_ID,
      directionId: 0,
      headsign: "8 Weber to Conestoga",
      polyline: "",
      minLat: 43.42,
      maxLat: 43.48,
      minLon: -80.53,
      maxLon: -80.44,
      pointCount: 0,
    },
    stops: weberStops,
    vehicles: [
      {
        vehicleId: "37d290f9-1542-4ab1-850c-e30e6484c",
        routeId: WEBER_LINE_ID,
        directionId: 0,
        latitude: secondStop!.lat,
        longitude: secondStop!.lon,
        bearing: 270,
        speed: 5.5,
        timestamp: Date.now(),
      },
    ],
    alerts: [],
  };

  it("follows the drawn line with the corridor and vehicles of a tracked streetcar route", () => {
    const data: RouteTrackingData = {
      ...sampleTrackingData,
      route: { ...sampleTrackingData.route, routeType: "streetcar" },
    };
    const { container } = render(() => (
      <TargetedRouteOverlay geometry={geometry} activeLineId={WEBER_LINE_ID} trackingData={data} />
    ));
    const path = Array.from(container.querySelectorAll("path")).find(
      (candidate) => candidate.getAttribute("stroke") === data.route.color,
    );
    for (const { x, y } of geometry.drawnLineMapPoints(WEBER_LINE_ID)!) {
      expect(path?.getAttribute("d")).toContain(`${x},${y}`);
    }
    const snapped = geometry.projectGeoToMapPoint(
      data.vehicles[0]!.latitude,
      data.vehicles[0]!.longitude,
      { lineId: WEBER_LINE_ID },
    );
    const marker = container.querySelector<SVGGElement>(".vehicle-marker-node");
    const [x, y] = translatePair(marker!.style.transform);
    expect(x).toBeCloseTo(snapped.x, 6);
    expect(y).toBeCloseTo(snapped.y, 6);
  });

  it("keeps an enlarged bus corridor and its stops in geographic space without vehicles", () => {
    const data: RouteTrackingData = {
      ...sampleTrackingData,
      route: { ...sampleTrackingData.route, routeType: "bus" },
      vehicles: [],
    };
    const { container } = render(() => (
      <TargetedRouteOverlay geometry={geometry} activeLineId={WEBER_LINE_ID} trackingData={data} />
    ));
    const path = Array.from(container.querySelectorAll("path")).find(
      (candidate) => candidate.getAttribute("stroke") === data.route.color,
    );
    expect(path).toBeDefined();
    for (const stop of data.stops) {
      const point = geometry.projectGeoToMapPoint(stop.lat, stop.lon);
      const [x, y] = translatePair(
        stopGroupFor(container, stop.name).getAttribute("transform") ?? "",
      );
      expect(x).toBeCloseTo(point.x, 6);
      expect(y).toBeCloseTo(point.y, 6);
      expect(path!.getAttribute("d")).toContain(`${point.x},${point.y}`);
    }
  });

  describe("connecting interchange resolution through schematic station ids", () => {
    const makeInterchange = (id: string, name: string): StationInfo => ({
      id,
      name,
      x: 1000,
      y: 1000,
      lines: [WEBER_LINE_ID],
      accessible: true,
      isInterchange: true,
      isTerminal: false,
      labelX: 1012,
      labelY: 1004,
      labelRotation: 0,
      labelAnchor: "start",
    });

    const renderOverlay = (
      parentStations: readonly { readonly id: string; readonly name: string }[],
      interchanges: readonly StationInfo[],
    ) =>
      render(() => (
        <TargetedRouteOverlay
          geometry={geometry}
          trackingData={{
            ...sampleTrackingData,
            stops: sampleTrackingData.stops.map((stop, i) => ({
              ...stop,
              parentStation: parentStations[i]?.name,
              parentStationId: parentStations[i]?.id,
            })),
          }}
          interchangeStations={interchanges}
        />
      ));

    it("does not highlight when no interchange connects to the route", () => {
      const { container } = renderOverlay(
        [{ id: "central", name: "Central" }],
        [makeInterchange("fairway", "Fairway")],
      );
      expect(container.querySelectorAll(".connecting-interchange-highlight").length).toBe(0);
    });
  });
});
