import { describe, it, expect } from "vitest";
import { deriveMapProjection, buildMapModel, excludeReducedSpeedZones } from "~/core/map";
import type { AgencySnapshot, Schematic } from "~/agencies/types";
import { branchedLineSchematic } from "../helpers/branched-line";

const testSchematic: Schematic = {
  viewBoxWidth: 2400,
  viewBoxHeight: 1600,
  lines: [],
  stations: [],
  viewport: {
    bounds: { minX: 780, maxX: 2060, minY: 500, maxY: 1490 },
    minZoom: 0.5,
    maxZoom: 16,
  },
  geoProjection: {
    refLonWest: -79.5356,
    refLonEast: -79.2637,
    refXWest: 809.28,
    refXEast: 2026.28,
    refLatNorth: 43.7806,
    refLatSouth: 43.6453,
    refYNorth: 556.89,
    refYSouth: 1477.89,
  },
};

const testTopology = buildMapModel(testSchematic);
const testGeometry = testTopology.geometry;
const { computeRouteBoundingBox } = testGeometry;

describe("Route Projection & Polyline Utilities (Seam 1)", () => {
  it("computes map bounding box from points", () => {
    const points = [
      { x: 1000, y: 800 },
      { x: 1400, y: 600 },
      { x: 1200, y: 1100 },
    ];
    const bbox = computeRouteBoundingBox(points);
    expect(bbox.minX).toBe(1000);
    expect(bbox.maxX).toBe(1400);
    expect(bbox.minY).toBe(600);
    expect(bbox.maxY).toBe(1100);
    expect(bbox.width).toBe(400);
    expect(bbox.height).toBe(500);
    expect(bbox.centerX).toBe(1200);
    expect(bbox.centerY).toBe(850);
  });
});

/**
 * A stylised schematic: two horizontal lines that the geographic anchors
 * deliberately place away from. The anchors span lon -79.6..-79.1 over
 * x 0..800 and lat 43.9..43.5 over y 0..600, so
 * x = (lon + 79.6) * 1600 and y = (43.9 - lat) * 1500.
 *
 * Canvas diagonal is 1000. Every station's coordinates project onto y = 300
 * while both its anchor and the "alpha" line running through that anchor are
 * drawn at y = 220, so the schematic displaces its own corridor by 80 units.
 * The cutoff is derived from exactly that displacement: 80 * 1.5 = 120 units,
 * which is what the assertions below are written against. Deriving rather than
 * hardcoding is the point, and the ceiling stays clear of it so the measurement,
 * not the guard, is what sizes the correction.
 */
const SNAP_LON = -79.35;
/** WGS84 that projects onto the requested schematic y at SNAP_LON. */
const latForY = (y: number) => 43.9 - y / 1500;
/** WGS84 that projects onto the requested schematic x. */
const lonForX = (x: number) => -79.6 + x / 1600;

/** Where the stations' own coordinates project, and where the drawing is not. */
const SNAP_AFFINE_Y = 300;
/** y of the drawn "alpha" corridor and the anchors it runs through. */
const SNAP_ALPHA_Y = 220;

const snapStations = [0, 1, 2, 3].map((index) => ({
  id: `alpha-${index}`,
  schematicId: `alpha-${index}`,
  name: `Alpha ${index}`,
  x: 200 + index * 100,
  y: SNAP_ALPHA_Y,
  lat: latForY(SNAP_AFFINE_Y),
  lon: lonForX(200 + index * 100),
  lines: ["alpha"],
  platformIds: [],
}));

const snapSchematic: Schematic = {
  viewBoxWidth: 800,
  viewBoxHeight: 600,
  lines: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#111111",
      points: [
        { x: 100, y: SNAP_ALPHA_Y },
        { x: 700, y: SNAP_ALPHA_Y },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#222222",
      points: [
        { x: 100, y: 80 },
        { x: 700, y: 80 },
      ],
    },
  ],
  stations: snapStations.map((station) => ({
    id: station.schematicId,
    name: station.name,
    x: station.x,
    y: station.y,
    lines: station.lines,
  })),
  stationIndex: snapStations,
  viewport: {
    bounds: { minX: 0, maxX: 800, minY: 0, maxY: 600 },
    minZoom: 0.5,
    maxZoom: 8,
  },
  geoProjection: {
    refLonWest: -79.6,
    refLonEast: -79.1,
    refXWest: 0,
    refXEast: 800,
    refLatNorth: 43.9,
    refLatSouth: 43.5,
    refYNorth: 0,
    refYSouth: 600,
  },
};

/**
 * Nothing opts this schematic in: every schematic gets the corrected engine, so
 * this one only has to be a map whose own corridors are drawn away from its own
 * geography. Its shape is arbitrary; the stylisation is the point.
 */
const snapGeometry = buildMapModel(snapSchematic).geometry;

describe("Projection onto a stylised schematic's drawn line", () => {
  it("rounds a snapped point to the same hundredth the affine projection uses", () => {
    const alpha = snapSchematic.lines[0]!.points;
    // lon chosen so the projected x lands between vertices, on the diagonal
    // foot of a segment: an unrounded correction would expose float noise.
    const lon = -79.6 + 317.331 / 1600;
    const snapped = snapGeometry.projectGeoToMapPoint(latForY(137), lon, { lineId: "alpha" });

    expect(snapped.y).toBe(alpha[0]!.y);
    expect(Number.isInteger(snapped.x * 100)).toBe(true);
  });
  const offLineStops = [
    { lat: latForY(SNAP_ALPHA_Y + 10), lon: -79.475 },
    { lat: latForY(SNAP_ALPHA_Y + 10), lon: SNAP_LON },
    { lat: latForY(SNAP_ALPHA_Y + 10), lon: -79.225 },
  ];

  it("draws the corridor of an ordered stop sequence on its attributed line", () => {
    const shape = undefined;
    const stops = offLineStops;

    const corridor = snapGeometry.extractRouteMapPoints(shape, stops, { lineId: "alpha" });
    const affineCorridor = snapGeometry.extractRouteMapPoints(shape, stops);

    expect(corridor.length).toBe(affineCorridor.length);
    expect(corridor.length).toBeGreaterThan(1);
    for (let index = 0; index < corridor.length; index += 1) {
      // Every vertex moves onto "alpha", and moves off where the affine
      // projection put it, so the corridor is corrected rather than unchanged.
      expect(corridor[index]!.y).toBe(SNAP_ALPHA_Y);
      expect(affineCorridor[index]!.y).toBeCloseTo(SNAP_ALPHA_Y + 10, 1);
    }
  });
});

describe("Placing a vehicle between the stations it is really between", () => {
  const { placeVehicleOnLine } = buildMapModel(branchedLineSchematic).geometry;

  it("draws it at its station, or the same share of the way to the next", () => {
    const at = (latitude: number, longitude: number) =>
      placeVehicleOnLine("fork", { latitude, longitude })?.point;

    expect(at(43.7, -79.5)).toEqual({ x: 100, y: 300 });
    expect(at(43.7, -79.48)).toEqual({ x: 600, y: 300 });
    expect(at(43.7, -79.495)?.x).toBeCloseTo(225, 5);
    // Just off the straight line between stations, as real track is.
    expect(at(43.702, -79.485)?.x).toBeCloseTo(475, 5);
    expect(at(43.8, -79.49)).toBeUndefined();
  });

  it("stays on its branch while the position wobbles, and changes once it is clear", () => {
    const north = placeVehicleOnLine("fork", { latitude: 43.7007, longitude: -79.47 });
    const wobble = { latitude: 43.6995, longitude: -79.465 };

    expect(north!.point.y).toBeLessThan(300);
    expect(placeVehicleOnLine("fork", wobble)!.point.y).toBeGreaterThan(300);
    expect(placeVehicleOnLine("fork", wobble, north)!.point.y).toBeLessThan(300);
    expect(
      placeVehicleOnLine("fork", { ...wobble, stopId: "south-platform" }, north)!.point.y,
    ).toBeGreaterThan(300);
    expect(
      placeVehicleOnLine("fork", { latitude: 43.6974, longitude: -79.41 }, north)!.point.y,
    ).toBeGreaterThan(300);
  });
});

const syntheticSchematic: Schematic = {
  viewBoxWidth: 2400,
  viewBoxHeight: 1600,
  lines: [
    {
      id: "1",
      name: "Line 1",
      color: "#F8B332",
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 100 },
      ],
    },
  ],
  stations: [
    { id: "museum", name: "Museum", x: 100, y: 100, lines: ["1"] },
    { id: "yorkdale", name: "Yorkdale", x: 110, y: 110, lines: ["1"] },
    { id: "lawrence-west", name: "Lawrence West", x: 120, y: 120, lines: ["1"] },
    { id: "eglinton", name: "Eglinton", x: 130, y: 130, lines: ["1"] },
    { id: "finch", name: "Finch", x: 140, y: 140, lines: ["1"] },
    { id: "kennedy", name: "Kennedy", x: 150, y: 150, lines: ["1"] },
    { id: "bloor-yonge", name: "Bloor-Yonge", x: 160, y: 160, lines: ["1"] },
  ],
  viewport: {
    bounds: { minX: 0, maxX: 2400, minY: 0, maxY: 1600 },
    minZoom: 0.5,
    maxZoom: 16,
  },
  geoProjection: {
    refLonWest: -79.6,
    refLonEast: -79.1,
    refXWest: 0,
    refXEast: 2400,
    refLatNorth: 43.9,
    refLatSouth: 43.5,
    refYNorth: 0,
    refYSouth: 1600,
  },
  sequences: {
    "1": ["museum", "yorkdale", "lawrence-west", "eglinton", "finch", "kennedy", "bloor-yonge"],
  },
};

const syntheticTopology = buildMapModel(syntheticSchematic);
const stationRef = (stationId: string, stationName = stationId) => ({ stationId, stationName });

describe("deriveMapProjection — reduced-speed-zone preference gate", () => {
  const rszSnapshot = (): AgencySnapshot => ({
    agencyId: "sample",
    generatedAt: Date.now(),
    freshness: "live",
    alerts: [
      {
        id: "rsz-gate",
        kind: "slow-service",
        severity: "degraded",
        lifecycle: "active",
        scope: "segment",
        affectedLineIds: ["1"],
        fromStation: stationRef("yorkdale", "Yorkdale"),
        toStation: stationRef("lawrence-west", "Lawrence West"),
        affectedStations: [
          stationRef("yorkdale", "Yorkdale"),
          stationRef("lawrence-west", "Lawrence West"),
        ],
        title: "Reduced speed zone",
        description: "Trains moving slower than usual",
        startsAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: "severe-gate",
        kind: "suspension",
        severity: "severe",
        lifecycle: "active",
        scope: "segment",
        affectedLineIds: ["1"],
        fromStation: stationRef("eglinton", "Eglinton"),
        toStation: stationRef("finch", "Finch"),
        title: "No service",
        startsAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  });

  it("excludeReducedSpeedZones drops only rsz segments, keeping severe geometry intact", () => {
    const gated = excludeReducedSpeedZones(deriveMapProjection(rszSnapshot(), syntheticTopology));

    expect(gated.statusOverlaySegments.map((s) => s.id)).toEqual(["severe-gate"]);
    expect(gated.statusOverlaySegments[0]!.kind).toBe("severe");
  });
});
