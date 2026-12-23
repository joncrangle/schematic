// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import type { LiveVehiclePosition, RouteTrackingData, SurfaceStop } from "~/domain/surface/types";
import { LinearStopStrip } from "~/components/route/LinearStopStrip";
import {
  formatOccupancyStatus,
  formatVehicleSpeed,
  formatStopsAwayText,
  getSurfaceModeMeta,
} from "~/components/route/routeTrackingHelpers";

const stops: readonly SurfaceStop[] = [
  { id: "north", name: "North Station", lat: 43.7, lon: -79.4, wheelchair: 1, routes: ["1"] },
  { id: "south", name: "South Station", lat: 43.6, lon: -79.4, wheelchair: 1, routes: ["1"] },
];

const vehicle: LiveVehiclePosition = {
  vehicleId: "subway-1",
  routeId: "1",
  directionId: 0,
  latitude: 43.7,
  longitude: -79.4,
  timestamp: Date.now(),
};

const tracking: RouteTrackingData = {
  route: {
    id: "1",
    shortName: "1",
    longName: "Test Route",
    routeType: "bus",
    color: "#000000",
    textColor: "#ffffff",
  },
  shape: {
    id: "1-0",
    routeId: "1",
    directionId: 0,
    headsign: "North - Test Route to Terminal",
    polyline: "[]",
    minLat: 43.6,
    maxLat: 43.7,
    minLon: -79.4,
    maxLon: -79.4,
    pointCount: 2,
  },
  stops,
  vehicles: [vehicle, { ...vehicle, vehicleId: "bus-2", latitude: 43.6, directionId: 0 }],
  alerts: [],
  directionLabels: {
    0: { label: "Northbound", destination: "Terminal" },
    1: { label: "Southbound", destination: "Downtown" },
  },
};

afterEach(cleanup);

describe("LinearStopStrip subway presentation", () => {
  it("draws every bus at the same stop", () => {
    render(() => (
      <LinearStopStrip
        tracking={{ ...tracking, vehicles: [vehicle, { ...vehicle, vehicleId: "bus-2" }] }}
        riderStop={{ id: "south" }}
      />
    ));

    expect(screen.getAllByRole("button", { name: "Bus 1" })).toHaveLength(2);
  });
});

describe("Live Vehicle Tracking Calculations & Formatting", () => {
  it("formats human-readable occupancy statuses", () => {
    expect(formatOccupancyStatus("EMPTY")).toBe("Empty");
    expect(formatOccupancyStatus("MANY_SEATS_AVAILABLE")).toBe("Many seats available");
    expect(formatOccupancyStatus("FEW_SEATS_AVAILABLE")).toBe("Few seats available");
    expect(formatOccupancyStatus("STANDING_ROOM_ONLY")).toBe("Standing room only");
    expect(formatOccupancyStatus("FULL")).toBe("Full");
    expect(formatOccupancyStatus(undefined)).toBeNull();
  });

  it("formats vehicle speed in km/h", () => {
    expect(formatVehicleSpeed(6.5)).toBe("23 km/h");
    expect(formatVehicleSpeed(0)).toBe("Stopped");
    expect(formatVehicleSpeed(undefined)).toBeNull();
  });

  it("formats stops-away banner text for various modes", () => {
    expect(formatStopsAwayText("8412", 2, 3, "bus")).toBe("Bus 8412 · 2 stops away · 3 min");
    expect(formatStopsAwayText("4412", 1, 1, "streetcar")).toBe(
      "Streetcar 4412 · 1 stop away · Due",
    );
    expect(formatStopsAwayText("4401", 0, undefined, "streetcar")).toBe(
      "Streetcar 4401 · Arriving now",
    );
  });
});

describe("getSurfaceModeMeta", () => {
  it("rail vehicles use the semantic mode label Rail", () => {
    expect(getSurfaceModeMeta("rail").name).toBe("Rail");
  });
});
