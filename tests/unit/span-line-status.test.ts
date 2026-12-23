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

  it("marks each of two lines it runs across, and no line beyond its ends", () => {
    const { alerts: _alerts, ...surfaces } = read(crossing, "West", "Hill");
    expect(surfaces).toEqual({
      marked: ["R1", "R2"],
      segments: ["R1: Sample Quay to Sample Hill", "R2: Sample West to Sample Quay"],
    });
  });

  it("lists the notice on the card of each route it runs along, however the feed names it", () => {
    const { alerts } = read(crossing, "West", "Quay");

    expect(matchAlertsForRoute("R2", alerts)).toHaveLength(1);
    expect(matchAlertsForRoute("2", alerts, undefined, { "2": "R2" })).toHaveLength(1);
    expect(matchAlertsForRoute("R1", alerts, undefined, { "2": "R2" })).toHaveLength(0);
  });
});
