// @vitest-environment happy-dom
import { cleanup, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import { TargetedRouteOverlay } from "~/components/map/TargetedRouteOverlay";
import { buildMapModel } from "~/core/map";
import type { RouteTrackingData, SurfaceRouteType } from "~/domain/surface/types";
import { branchedLineSchematic } from "../helpers/branched-line";

afterEach(cleanup);

const { geometry } = buildMapModel(branchedLineSchematic);

const tracking = (
  routeType: SurfaceRouteType,
  positions: readonly (readonly [number, number])[],
): RouteTrackingData => ({
  route: { id: "fork", shortName: "Fork", longName: "", routeType, color: "", textColor: "" },
  shape: {
    id: "",
    routeId: "fork",
    directionId: 0,
    headsign: "",
    polyline: "",
    minLat: 0,
    maxLat: 0,
    minLon: 0,
    maxLon: 0,
    pointCount: 0,
  },
  stops: [],
  alerts: [],
  vehicles: positions.map(([latitude, longitude], index) => ({
    vehicleId: `v${index}`,
    routeId: "fork",
    directionId: 0,
    latitude,
    longitude,
    timestamp: 0,
  })),
});

function mount(initial: RouteTrackingData) {
  const [data, setData] = createSignal(initial);
  const ui = render(() => (
    <svg>
      <TargetedRouteOverlay geometry={geometry} activeLineId="fork" trackingData={data()} />
    </svg>
  ));
  return {
    update: (next: RouteTrackingData) => {
      setData(() => next);
      flush();
    },
    points: () =>
      [...ui.container.querySelectorAll<SVGGElement>(".vehicle-marker-node")].map((node) =>
        [...node.style.transform.matchAll(/-?[\d.]+(?=px)/g)].map(Number),
      ),
  };
}

it("draws a train at its station, keeps its branch, and never drops one off the line", () => {
  const map = mount(
    tracking("rail", [
      [43.7, -79.48],
      [43.7007, -79.47],
      [43.85, -79.3],
    ]),
  );
  const far = geometry.projectGeoToMapPoint(43.85, -79.3, { lineId: "fork" });
  expect(map.points()[0]).toEqual([600, 300]);
  expect(map.points()[1]![1]).toBeLessThan(300);
  expect(map.points()[2]).toEqual([far.x, far.y]);

  map.update(
    tracking("rail", [
      [43.7, -79.5],
      [43.6995, -79.465],
    ]),
  );
  expect(map.points()[0]).toEqual([100, 300]);
  expect(map.points()[1]![1]).toBeLessThan(300);
});

it("leaves a bus at its geographic position, in line with its own stops", () => {
  const projected = geometry.projectGeoToMapPoint(43.7, -79.48);
  expect(mount(tracking("bus", [[43.7, -79.48]])).points()).toEqual([[projected.x, projected.y]]);
});

it("draws a bus whose direction number nothing explains, but not one running the other way", () => {
  const data = tracking("bus", [
    [43.7, -79.48],
    [43.71, -79.47],
  ]);
  const [coded, opposite] = data.vehicles;
  const shown = {
    ...data,
    vehicles: [
      { ...coded!, directionId: 14 },
      { ...opposite!, directionId: 1 },
    ],
  };
  const projected = geometry.projectGeoToMapPoint(43.7, -79.48);

  expect(mount(shown).points()).toEqual([[projected.x, projected.y]]);
});
