import { describe, expect, it } from "vitest";
import {
  makeTestNetwork,
  makeTestProvider,
  makeStationSchematic,
  makeTestSchematic,
} from "../helpers/agency-fixtures";
import { buildMapModel, deriveMapProjection, placeInterchangeBadges } from "~/core/map";
import { buildSmoothPathD } from "~/domain/map/MapGeometry";
import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";
import { createTopologyCache } from "~/services/schematic/TopologyCache";
import { formatSegmentTooltip, formatStationAriaLabel } from "~/components/map/tooltips";
import { fr } from "~/i18n/fr";
import { translateFromDictionary } from "~/i18n/translate";

const frenchText = (
  key: Parameters<typeof translateFromDictionary>[0],
  params?: Readonly<Record<string, string | number>>,
) => translateFromDictionary(key, fr, params);

const provider = makeTestProvider(
  { id: "sample", name: "Sample Transit", modes: ["subway"] },
  makeTestNetwork(),
);
const rail = makeTestProvider(
  {
    id: "regional",
    name: "Regional Transit",
    shortName: "R",
    modes: ["rail"],
    stationService: { routeType: "rail" },
  },
  makeTestNetwork(),
);
const metro = makeTestProvider(
  { id: "metro", name: "Metro Transit", modes: ["bus"], stationService: { routeType: "bus" } },
  makeTestNetwork(),
);
const busProvider = makeTestProvider(
  { id: "local" },
  makeStationSchematic(["Bus Terminal", "Market"], "2"),
);
const allProviders = () => [provider, rail, metro, busProvider];
const getAgencyById = (id: string) => allProviders().find((p) => p.manifest.id === id);
describe("Core Map", () => {
  it("retains topology identity and warming order in the app-shell cache", () => {
    const cache = createTopologyCache({ allProviders, maxEntries: 3 });
    const go = getAgencyById("regional")!;
    const model = cache.topologyFor(go);

    expect(cache.topologyFor(go)).toBe(model);
    expect(cache.warmProviderIds("sample", ["metro"])).toEqual(["sample", "metro", "regional"]);
  });

  it("centers a single badge at the offset station anchor", () => {
    const model = buildMapModel(provider.schematic!);
    const [badge] = placeInterchangeBadges(
      model,
      [
        {
          hubId: "mini-hub",
          activeStationId: "hub",
          activeStationName: "Hub",
          targetAgencyId: "peer",
          targetAgencyName: "Peer Transit",
          targetStationId: "peer-alpha",
          targetStationName: "Peer Alpha",
          agencyLabel: "PEER",
          color: "#123456",
          offset: { dx: 12, dy: -8 },
        },
      ],
      "full",
    );

    expect(badge).toMatchObject({
      x: 412,
      y: 292,
      width: 50,
      height: 18,
      rectY: -9,
      cornerRadius: 9,
      transformOrigin: "25px 0px",
      rowTotalWidth: 50,
      xOffsetFromCenter: -25,
      textX: 25,
      hasIcon: false,
      isCompact: false,
    });
  });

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

  it("returns null for zero-sized camera framing", () => {
    const model = buildMapModel(provider.schematic!);
    const bounds = model.geometry.computeRouteBoundingBox([]);

    expect(model.camera.computeFitTransform(0, 0)).toBeNull();
    expect(model.camera.computeTargetViewport(bounds, { width: 0, height: 0 })).toBeNull();
  });
});

describe("buildSmoothPathD (engine)", () => {
  it("keeps collinear interior vertices as straight segments", () => {
    const d = buildSmoothPathD([
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 0 },
    ]);
    expect(d).toBe("M 0,0 L 50,0 L 100,0");
  });

  it("clamps the corner radius to half the shorter adjacent segment", () => {
    const d = buildSmoothPathD([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 1 },
    ]);
    expect(d).toBe("M 0,0 L 99.5,0 Q 100,0 100,0.5 L 100,1");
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

/** A status span follows an authored bend even without corner insertions. */
describe("live overlay span geometry without declared corners", () => {
  it("builds station accessibility copy from locale-neutral facts", () => {
    expect(
      formatStationAriaLabel({ name: "Delta South", lines: ["1", "2"], accessible: true }),
    ).toBe("Delta South station, lines 1, 2, wheelchair accessible");
    expect(
      formatStationAriaLabel(
        { name: "Delta South", lines: ["1"], accessible: undefined },
        frenchText,
      ),
    ).toBe("Station Delta South, ligne 1, information sur l’accessibilité indisponible");
  });

  describe("formatSegmentTooltip", () => {
    it("labels a route-wide advisory without inventing a station span", () => {
      expect(
        formatSegmentTooltip({
          lineName: "River Loop",
          fromStation: "River Loop",
          toStation: "River Loop",
          kind: "delay",
        }),
      ).toBe("River Loop: Route advisory — General Delay");
    });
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
