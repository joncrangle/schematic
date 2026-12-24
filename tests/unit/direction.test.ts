import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDirectionLabels,
  buildDirectionOptions,
  deriveApproachingVehicleEtas,
  enrichRouteDirections,
  getRouteDirections,
  inferRouteHeadsign,
  parseHeadsign,
  resolveDirectionId,
  isTripLabel,
  scheduledHeadsignDestination,
} from "~/domain/surface/direction";
import { inferDestination } from "~/domain/surface/direction/options";
import { encodePolyline } from "~/domain/map/MapGeometry";

describe("getRouteDirections", () => {
  it("does not mark an operator label just because it matches English fallback text", () => {
    const [north] = buildDirectionOptions({
      base: getRouteDirections("bus"),
      directionLabels: {
        0: { label: "Northbound", destination: "Operator Terminal" },
      },
    });

    expect(north).toMatchObject({ label: "Northbound", destination: "Operator Terminal" });
    expect(north).not.toHaveProperty("generatedLabel");
  });
});

describe("parseHeadsign", () => {
  // Separator grammar matrix: dash/em-dash separators, to/towards destination
  // words, and dash-without-destination. Without a separator no label is
  // inferred (behavior freeze) — a bare compass word alone parses to nothing.
  it("parses North — 97 Yonge to Steeles Ave", () => {
    expect(parseHeadsign("North \u2014 97 Yonge to Steeles Ave")).toEqual({
      label: "Northbound",
      destination: "Steeles Ave",
    });
  });
});

describe("enrichRouteDirections", () => {
  const base = [
    { directionId: 0, label: "Northbound", destination: "" },
    { directionId: 1, label: "Southbound", destination: "" },
  ] as const;

  it("returns a fresh copy of base when no (or an empty) direction labels map is given", () => {
    const withoutMap = enrichRouteDirections(base, undefined);
    expect(withoutMap).toEqual([...base]);
    expect(withoutMap).not.toBe(base);

    expect(enrichRouteDirections(base, {})).toEqual([...base]);
  });
});

describe("deriveApproachingVehicleEtas", () => {
  // Corridor fixture shapes mirror real SurfaceStop usage: id + code + lat/lon.
  const corridorStops = [
    { id: "1001", code: "4471", name: "Stop 1", lat: 43.65, lon: -79.38 },
    { id: "1002", code: "4472", name: "Stop 2", lat: 43.66, lon: -79.39 },
    { id: "1003", code: "4473", name: "Stop 3", lat: 43.67, lon: -79.4 },
    { id: "1004", code: "4474", name: "Stop 4", lat: 43.68, lon: -79.41 },
    { id: "1005", code: "4475", name: "Stop 5", lat: 43.69, lon: -79.42 },
  ];

  afterEach(() => {
    vi.useRealTimers();
  });

  it("filters out vehicles travelling in other directions", () => {
    const now = 1_700_000_000_000;
    const etas = deriveApproachingVehicleEtas({
      stops: corridorStops,
      vehicles: [
        { currentStopSequence: 1, directionId: 0, latitude: 43.65, longitude: -79.38 },
        { currentStopSequence: 2, directionId: 1, latitude: 43.66, longitude: -79.39 },
      ],
      riderStop: { id: "1003" },
      directionId: 0,
      now,
    });

    expect(etas).toEqual([now + 240_000]);
  });

  it("excludes vehicles that already passed the rider stop", () => {
    const etas = deriveApproachingVehicleEtas({
      stops: corridorStops,
      vehicles: [{ currentStopSequence: 4, latitude: 43.68, longitude: -79.41 }],
      riderStop: { id: "1002" },
      now: 1_700_000_000_000,
    });

    expect(etas).toEqual([]);
  });

  it("resolves the rider stop by code when ids do not match", () => {
    const now = 1_700_000_000_000;
    const etas = deriveApproachingVehicleEtas({
      stops: corridorStops,
      vehicles: [{ currentStopSequence: 2, latitude: 43.66, longitude: -79.39 }],
      riderStop: { code: "4473" },
      now,
    });

    expect(etas).toEqual([now + 120_000]);
  });
});

/**
 * Single direction grammar: resolveDirectionId owns the 3-tier
 * NextBus tag/compass resolution; no caller keeps its own parser tiers.
 */
describe("resolveDirectionId", () => {
  it("lets a leading compass prefix win over conflicting words deeper in the text", () => {
    expect(resolveDirectionId(undefined, "east or west depending on sign", 1)).toBe(0);
  });
});

describe("inferRouteHeadsign", () => {
  it("falls back to generic terminal text for an unmatched direction id", () => {
    expect(inferRouteHeadsign(2, "streetcar")).toBe("West → West Terminal");
    expect(inferRouteHeadsign(2, "bus")).toBe("South → South Terminal");
  });
});

describe("direction axis (agency directionInference policy)", () => {
  it("returns the rail pair for east-west routes on Eastbound", () => {
    const dirs = getRouteDirections("rail", "east-west");
    expect(dirs.map((direction) => direction.label)).toEqual(["Eastbound", "Westbound"]);
  });

  it("reads the direction of travel from the shape when the headsign states none", () => {
    // A shape runs first point to last point in the direction the vehicle
    // travels, so its endpoint bearing is the operator's own statement of which
    // way the trip goes. These two encoded shapes run east and west respectively
    // (encoded from two points sharing a latitude, with longitude increasing and
    // then decreasing).
    const result = buildDirectionLabels(
      new Map([
        [0, { shape: { headsign: "LW - Aldershot GO", polyline: "_bohG~sijN?_pR" } }],
        [1, { shape: { headsign: "LW - Union Station GO", polyline: "_bohG~bviN?~oR" } }],
      ]),
      "LW",
    );
    expect(result[0].label).toBe("Eastbound");
    expect(result[1].label).toBe("Westbound");
    expect(result[0].generatedLabel).toBe("eastbound");
    expect(result[1].generatedLabel).toBe("westbound");
    // The destination is still the operator's terminal, not a derived guess.
    expect(result[0].destination).toBe("Aldershot GO");
  });

  it.each([
    ["Outbound", "Northbound"],
    ["Ouest", "Westbound"],
    ["Clockwise", "Clockwise"],
  ])("names no destination for a sign that is only %s", (headsign, label) => {
    const result = buildDirectionLabels(
      new Map([
        [
          0,
          {
            shape: {
              headsign,
              polyline: encodePolyline([
                [43.7, -79.4],
                [43.71, -79.4],
              ]),
            },
          },
        ],
      ]),
    );
    expect(result[0]).toMatchObject({ label, destination: "" });
  });
});

describe("isTripLabel", () => {
  it.each([
    "Route 1 Weekday Trip",
    "Route 2/4",
    "Route A - Saturday Regular Outbound Trip",
    "Fairview Route - Saturdays, Regular Trip",
    "SATURDAY_9_2025",
    "9 2025",
    "FAIRVIEW ROUTE   6",
    "Loop to/from Fairview & Market",
  ])("reads %s as naming no place", (sign) => {
    expect(isTripLabel(sign, ["9", "Fairview Route"])).toBe(true);
  });

  it.each([
    "Route 1 Mount Carmel",
    "Route 2 to Downtown",
    "Route Mall",
    "Butler 3",
    "Fairview",
    "OUTBOUND-FAIRVIEW",
    "Route 1 Fairview",
    "Night Market",
    "Inbound",
    "Loop",
    "",
  ])("leaves %j to its reader", (sign) => {
    expect(isTripLabel(sign, ["9", "Fairview Route"])).toBe(false);
  });
});

describe("scheduledHeadsignDestination", () => {
  it("names no place when only the route noun is left after the route's name", () => {
    expect(scheduledHeadsignDestination("Orange Route", "Orange")).toBeUndefined();
  });

  it("reads M1 - Merced West on route M1 as Merced West", () => {
    expect(scheduledHeadsignDestination("M1 - Merced West", "M1")).toBe("Merced West");
  });

  it.each([
    // sign, route ID, route short name, destination
    ["8 Mile", "6", "6", "8 Mile"],
    ["8 Mile", "8", "8", "8 Mile"],
    ["36 ST", "B16", "B16", "36 ST"],
    ["13e Avenue / 24-Juin", "3", "3", "13e Avenue / 24-Juin"],
    ["10 to Fairlane", "10", "10", "Fairlane"],
    ["18A Grand Central", "18", "18", "Grand Central"],
    ["23 TO LIBERTY", "6810", "23", "LIBERTY"],
    ["205 ST. THOMAS AM", "205", "205", "ST. THOMAS AM"],
    ["36 ST SE/ERIN WOODS", "36", "36", "36 ST SE/ERIN WOODS"],
    ["103 EmX WEST 11TH", "103", "EmX", "EmX WEST 11TH"],
  ])("reads %s on route %s (%s) as %s", (sign, routeId, shortName, destination) => {
    expect(scheduledHeadsignDestination(sign, routeId, shortName)).toBe(destination);
  });

  it.each([
    ["8 Mile", "6"],
    ["8 Mile", "8"],
    ["100 Mile House", "1"],
  ])("keeps %s whole in the direction labels of route %s", (sign, shortName) => {
    expect(inferDestination(sign, shortName)).toBe(sign);
  });
});
