import { describe, expect, it } from "vitest";
import type { Schematic, SchematicStationId } from "~/agencies/types";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { deriveLineStatuses, interpretSnapshot } from "~/domain/interpretSnapshot";
import { matchAlertsForRoute } from "~/domain/surface/surfaceAlerts";
import { makeTestSchematic } from "../helpers/agency-fixtures";

const NOW = Date.UTC(2026, 11, 7, 12);
const MINUTE = 60_000;

const at = (id: string, x: number, y: number, ...lines: string[]) => ({
  id: id as SchematicStationId,
  name: `Sample ${id[0]!.toUpperCase()}${id.slice(1)}`,
  x,
  y,
  lines,
});
const lineThrough = (id: string, stations: readonly ReturnType<typeof at>[]) => ({
  id,
  name: `Line ${id}`,
  color: "#123456",
  points: stations.map(({ x, y }) => ({ x, y })),
});

/** Interprets a notice naming two ends and no route, then reads both surfaces from it. */
function read(schematic: Schematic, from: string, to: string, effect = "NO_SERVICE") {
  const snapshot = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "span",
          title: "No service",
          effect,
          startsAt: NOW - MINUTE,
          updatedAt: NOW,
          fromStationId: `Sample ${from}`,
          toStationId: `Sample ${to}`,
        },
      ],
    },
    {
      agencyId: "sample",
      now: NOW,
      lineIds: schematic.lines.map(({ id }) => id),
      schematic,
    },
  );
  const statuses = deriveLineStatuses(
    snapshot.alerts,
    schematic.lines.map(({ id }) => id),
  );
  const projection = deriveMapProjection(snapshot, buildMapModel(schematic));
  return {
    alerts: snapshot.alerts,
    marked: Object.values(statuses)
      .filter(({ severity }) => severity !== "normal")
      .map(({ lineId }) => lineId)
      .sort(),
    segments: projection.statusOverlaySegments
      .map(({ lineId, fromStation, toStation }) => `${lineId}: ${fromStation} to ${toStation}`)
      .sort(),
  };
}

describe("a segment notice naming no route", () => {
  const west = at("west", 100, 100, "R2");
  const quay = at("quay", 200, 100, "R2", "R1");
  const hill = at("hill", 300, 100, "R1");
  const mall = at("mall", 400, 100, "R1");
  const crossing = makeTestSchematic({
    stations: [west, quay, hill, mall],
    lines: [lineThrough("R2", [west, quay]), lineThrough("R1", [quay, hill, mall])],
    sequences: { R2: ["west", "quay"], R1: ["quay", "hill", "mall"] },
  });

  it("marks the line it runs along on the line card and the map", () => {
    const along = makeTestSchematic({
      stations: [west, at("quay", 200, 100, "R2"), at("park", 300, 100, "R2")],
      lines: [lineThrough("R2", [west, at("quay", 200, 100), at("park", 300, 100)])],
      sequences: { R2: ["west", "quay", "park"] },
    });

    const { alerts: _alerts, ...surfaces } = read(along, "West", "Park");
    expect(surfaces).toEqual({
      marked: ["R2"],
      segments: ["R2: Sample West to Sample Park"],
    });
  });

  it("marks each of two lines it runs across, and no line beyond its ends", () => {
    const { alerts: _alerts, ...surfaces } = read(crossing, "West", "Hill");
    expect(surfaces).toEqual({
      marked: ["R1", "R2"],
      segments: ["R1: Sample Quay to Sample Hill", "R2: Sample West to Sample Quay"],
    });
  });

  it("marks every way between its ends", () => {
    const [a, b, c, d] = [
      at("west", 100, 100, "R1", "R3"),
      at("mall", 200, 50, "R1", "R2"),
      at("quay", 200, 150, "R3", "R4"),
      at("park", 300, 100, "R2", "R4"),
    ];
    const loop = makeTestSchematic({
      stations: [a, b, c, d],
      lines: [
        lineThrough("R1", [a, b]),
        lineThrough("R2", [b, d]),
        lineThrough("R3", [a, c]),
        lineThrough("R4", [c, d]),
      ],
      sequences: {
        R1: ["west", "mall"],
        R2: ["mall", "park"],
        R3: ["west", "quay"],
        R4: ["quay", "park"],
      },
    });

    expect(read(loop, "West", "Park").marked).toEqual(["R1", "R2", "R3", "R4"]);
  });

  it("marks every parallel path of one line", () => {
    const [west, mall, quay, park] = [
      at("west", 100, 100, "R2"),
      at("mall", 200, 50, "R2"),
      at("quay", 200, 150, "R2"),
      at("park", 300, 100, "R2"),
    ] as const;
    const parallel = makeTestSchematic({
      stations: [west, mall, quay, park],
      lines: [lineThrough("R2", [west, mall, park, quay, west])],
      sequences: { R2: ["west", "mall", "park"] },
      branchSequences: { R2: [["west", "quay", "park"]] },
    });

    const { marked, segments } = read(parallel, "West", "Park");

    expect(marked).toEqual(["R2"]);
    expect(segments).toEqual(["R2: Sample West to Sample Park", "R2: Sample West to Sample Park"]);
  });

  it("marks each run of a branched line separately", () => {
    const [west, quay, hill, mall] = [
      at("west", 100, 100, "R2"),
      at("quay", 200, 100, "R2"),
      at("hill", 300, 50, "R2"),
      at("mall", 300, 150, "R2"),
    ] as const;
    const branched = makeTestSchematic({
      stations: [west, quay, hill, mall],
      lines: [lineThrough("R2", [west, quay, hill])],
      sequences: { R2: ["west", "quay", "hill"] },
      branchSequences: { R2: [["quay", "mall"]] },
    });

    expect(read(branched, "West", "Mall").segments).toEqual([
      "R2: Sample Quay to Sample Mall",
      "R2: Sample West to Sample Quay",
    ]);
  });

  it("lists the notice on the card of each route it runs along, however the feed names it", () => {
    const { alerts } = read(crossing, "West", "Quay");

    expect(matchAlertsForRoute("R2", alerts)).toHaveLength(1);
    expect(matchAlertsForRoute("2", alerts, undefined, { "2": "R2" })).toHaveLength(1);
    expect(matchAlertsForRoute("R1", alerts, undefined, { "2": "R2" })).toHaveLength(0);
  });

  it("shows a degraded notice as degraded and leaves other lines normal", () => {
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: NOW },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "span",
            title: "Delays",
            effect: "SIGNIFICANT_DELAYS",
            startsAt: NOW - MINUTE,
            updatedAt: NOW,
            fromStationId: "Sample West",
            toStationId: "Sample Quay",
          },
        ],
      },
      { agencyId: "sample", now: NOW, lineIds: ["R1", "R2"], schematic: crossing },
    );

    const statuses = deriveLineStatuses(snapshot.alerts, ["R1", "R2"]);

    expect(Object.values(statuses).map(({ lineId, severity }) => [lineId, severity])).toEqual([
      ["R1", "normal"],
      ["R2", "degraded"],
    ]);
  });
});
