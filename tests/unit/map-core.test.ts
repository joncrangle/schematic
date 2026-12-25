import { describe, expect, it } from "vitest";
import { makeTestNetwork, makeTestProvider, makeTestSchematic } from "../helpers/agency-fixtures";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import { buildSmoothPathD } from "~/domain/map/MapGeometry";
import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

const provider = makeTestProvider(
  { id: "sample", name: "Sample Transit", modes: ["subway"] },
  makeTestNetwork(),
);

describe("Core Map", () => {
  it("keeps camera conversion reversible through the Core Map camera port", () => {
    const model = buildMapModel(provider.schematic!);
    const camera = { ...model.initialCamera, width: 900, height: 600 };
    const mapPoint = { x: 1350, y: 1100 };
    const containerPoint = model.camera.transformMapPointToContainer(mapPoint, camera);

    expect(containerPoint).toBeDefined();
    const roundTrip = model.camera.transformContainerPointToMap(containerPoint!, camera);
    expect(roundTrip!.x).toBeCloseTo(mapPoint.x, 6);
    expect(roundTrip!.y).toBeCloseTo(mapPoint.y, 6);
  });
});

const sampleSchematic = provider.schematic!;
const sampleTopology = buildMapModel(sampleSchematic);
const stations = Object.fromEntries(
  sampleSchematic.stations.map((station) => [station.name, { x: station.x, y: station.y }]),
);
const stationIdFor = (name: string) =>
  sampleSchematic.stations.find((station) => station.name === name)!.id;
const [line1Corner] = sampleSchematic.cornerInsertions ?? [];
const UNION_WEST_CORNER = line1Corner?.before ?? { x: 350, y: 300 };

const snapshotWithAlert = (
  alert: Pick<AgencyAlert, "affectedLineIds" | "fromStation" | "toStation"> &
    Partial<Pick<AgencyAlert, "id" | "title">>,
): AgencySnapshot => {
  const base: AgencyAlert = {
    id: alert.id ?? "parity-alert",
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "segment",
    title: alert.title ?? "No service",
    startsAt: 0,
    updatedAt: 0,
    affectedLineIds: alert.affectedLineIds,
    fromStation: alert.fromStation,
    toStation: alert.toStation,
  };
  return {
    agencyId: "sample",
    generatedAt: 0,
    freshness: "live",
    alerts: [base],
  };
};

const livePathFor = (lineId: string, from: string, to: string): string | undefined =>
  deriveMapProjection(
    snapshotWithAlert({
      affectedLineIds: [lineId],
      fromStation: { stationId: stationIdFor(from), stationName: from },
      toStation: { stationId: stationIdFor(to), stationName: to },
    }),
    sampleTopology,
  ).statusOverlaySegments.find((segment) => segment.lineId === lineId)?.pathD;

describe("live overlay Hub-loop geometry", () => {
  it("draws a west-endpoint Hub span with its corner before the station", () => {
    const livePath = livePathFor("1", "West", "Hub");
    expect(livePath).toBeDefined();
    expect(livePath).toBe(buildSmoothPathD([stations["West"], UNION_WEST_CORNER, stations.Hub]));
  });
});

describe("a notice whose feed pairs each stop with its route", () => {
  const project = (title: string, description: string, stopIds: readonly string[]) => {
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: 1 },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "paired",
            title,
            description,
            effect: "NO_SERVICE",
            routeIds: ["1"],
            targets: stopIds.map((stopId) => ({ routeId: "1", stopId })),
            startsAt: 0,
            updatedAt: 1,
          },
        ],
      },
      {
        agencyId: "sample",
        now: 1_000,
        stationIndex: sampleSchematic.stationIndex,
        manifest: { alertInterpretation: { lineIds: ["1", "2"] } },
        schematic: sampleSchematic,
      },
    );
    const { statusOverlaySegments, stationSeverities } = deriveMapProjection(
      snapshot,
      sampleTopology,
    );
    return {
      lines: statusOverlaySegments.map(({ lineId }) => lineId),
      stations: [...stationSeverities.keys()],
    };
  };
  const closure = "On Route 1, eastbound stop at Hub will be closed due to construction.";

  it("marks a single closed stop and leaves its line alone", () => {
    expect(project("LINE 1 STOP CLOSURE", closure, ["feed-hub"])).toEqual({
      lines: [],
      stations: [stationIdFor("Hub")],
    });
  });

  it.each([
    ["a suspension that lists several stops", "Line 1 suspended downtown", "", ["west", "hub"]],
    [
      "several closed stops",
      "LINE 1 STOP CLOSURE",
      "Stops West and Hub are closed.",
      ["west", "hub"],
    ],
    [
      "a suspension beside the closed stop",
      "LINE 1 STOP CLOSURE",
      `${closure} Line 1 is suspended.`,
      ["hub"],
    ],
    [
      "trains that stop short of it",
      "Hub closed",
      "No trains east of Hub while the station is closed.",
      ["hub"],
    ],
    ["wording that names no closed stop", "No service", "", ["hub"]],
    ["a closed stop the map doesn't draw", "LINE 1 STOP CLOSURE", closure, ["elsewhere"]],
  ])("keeps the line marked for %s", (_, title, description, stops) => {
    expect(
      project(
        title,
        description,
        stops.map((stop) => `feed-${stop}`),
      ).lines,
    ).toEqual(["1"]);
  });
});

/**
 * A line can pass a station twice: once on its own lane and again on a
 * neighbouring lane a few units away. A span between that station and the next
 * one on the declared sequence has to follow the stretch that joins them, not
 * the loop the line draws back to the station. Terrace is drawn 4 units off its
 * lane, so that is the schematic's own station-to-line tolerance.
 */
describe("live overlay span over a revisited station", () => {
  const loopSchematic = (returnLaneY: number) =>
    makeTestSchematic({
      stations: [
        { id: "harbour", name: "Harbour", x: 10, y: 10, lines: ["L1"] },
        { id: "terrace", name: "Terrace", x: 70, y: returnLaneY + 4, lines: ["L1"] },
      ],
      lines: [
        {
          id: "L1",
          name: "Loop",
          color: "#123456",
          points: [
            { x: 10, y: 10 },
            { x: 110, y: 10 },
            { x: 110, y: 110 },
            { x: 10, y: 110 },
            { x: 10, y: returnLaneY },
            { x: 70, y: returnLaneY },
          ],
        },
      ],
      sequences: { L1: ["harbour", "terrace"] },
    });
  const loopSpanPath = (returnLaneY: number, from: string, to: string): string | undefined =>
    deriveMapProjection(
      snapshotWithAlert({
        affectedLineIds: ["L1"],
        fromStation: { stationId: from, stationName: from },
        toStation: { stationId: to, stationName: to },
      }),
      buildMapModel(loopSchematic(returnLaneY)),
    ).statusOverlaySegments.find((segment) => segment.lineId === "L1")?.pathD;

  it("keeps the declared loop when the line returns beyond the station-to-line tolerance", () => {
    expect(loopSpanPath(60, "harbour", "terrace")).toBe(
      buildSmoothPathD([
        { x: 10, y: 10 },
        { x: 110, y: 10 },
        { x: 110, y: 110 },
        { x: 10, y: 110 },
        { x: 10, y: 60 },
        { x: 70, y: 64 },
      ]),
    );
  });
});

describe("live overlay span with a detour inside a longer span", () => {
  // Depot is a long run before the loop, so skipping the loop saves well under
  // half of the whole span, yet it is most of the harbour-to-terrace leg.
  const longerSchematic = makeTestSchematic({
    stations: [
      { id: "depot", name: "Depot", x: -1000, y: 10, lines: ["L1"] },
      { id: "harbour", name: "Harbour", x: 10, y: 10, lines: ["L1"] },
      { id: "terrace", name: "Terrace", x: 70, y: 18, lines: ["L1"] },
    ],
    lines: [
      {
        id: "L1",
        name: "Loop",
        color: "#123456",
        points: [
          { x: -1000, y: 10 },
          { x: 110, y: 10 },
          { x: 110, y: 110 },
          { x: 10, y: 110 },
          { x: 10, y: 14 },
          { x: 70, y: 14 },
        ],
      },
    ],
    sequences: { L1: ["depot", "harbour", "terrace"] },
  });
  const spanPath = (from: string, to: string): string | undefined =>
    deriveMapProjection(
      snapshotWithAlert({
        affectedLineIds: ["L1"],
        fromStation: { stationId: from, stationName: from },
        toStation: { stationId: to, stationName: to },
      }),
      buildMapModel(longerSchematic),
    ).statusOverlaySegments.find((segment) => segment.lineId === "L1")?.pathD;

  it("cuts the loop on the leg that has one and keeps every station on the span", () => {
    expect(spanPath("depot", "terrace")).toBe(
      buildSmoothPathD([
        { x: -1000, y: 10 },
        { x: 10, y: 10 },
        { x: 70, y: 18 },
      ]),
    );
  });
});
