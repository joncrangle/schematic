vi.mock("../../src/agencies/agencyCatalog", async () => {
  const { makeTestManifest, makeTestSchematic } = await import("../helpers/agency-fixtures");
  const drawn = makeTestSchematic();
  const stationIndex = drawn.stations.map(({ id, name, lines }) => ({
    id: `feed-${id}`,
    schematicId: id,
    name,
    lines,
    platformIds: [`platform-${id}`],
    lat: 44,
    lon: -80,
  }));
  const schematic = { ...drawn, stationIndex };
  return { agencyCatalog: [{ manifest: makeTestManifest(), schematic }] };
});
import { describe, expect, it, vi } from "vitest";
import { getAgencyById } from "../../src/agencies/registry";
import { gtfsZip } from "../helpers/gtfsArchive";
import { findHiddenLoopOrigins } from "../../scripts/lib/agency-warnings";
import type { AgencyProvider } from "../../src/agencies/types";
import {
  checkAgencyProvider,
  checkRegisteredAgencies,
  parseAgencyCheckArgs,
} from "../../scripts/check-agency";

describe("agency:check", () => {
  it("parses explicit ids, comma-separated ids, and the all-agencies default", () => {
    expect(parseAgencyCheckArgs(["--agency=REGIONAL,sample", "sample"])).toEqual({
      agencyIds: ["regional", "sample"],
      isHelp: false,
    });
    expect(parseAgencyCheckArgs(["--all"])).toEqual({ agencyIds: [], isHelp: false });
    expect(parseAgencyCheckArgs([])).toEqual({ agencyIds: [], isHelp: false });
  });

  it("checks one registered agency without contacting feeds or storage", () => {
    const result = checkRegisteredAgencies(["sample"]);

    expect(result.registryIssues).toEqual([]);
    expect(result.unknownAgencyIds).toEqual([]);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]).toMatchObject({
      agencyId: "sample",
      bindingName: "DB_TRANSIT",
      sqlitePath: "transit.db",
      issues: [],
    });
  });

  it("rejects malformed or repeated stated closures and warns once all are past", () => {
    const check = (...dates: string[]) => {
      const provider = getAgencyById("sample")!;
      const closure = { text: "No service.", url: "https://example.com/news" };
      const statedClosures = dates.map((date) => ({ ...closure, date }));
      const { issues, warnings } = checkAgencyProvider({
        ...provider,
        manifest: { ...provider.manifest, alertInterpretation: { statedClosures } },
      });
      return [...issues, ...warnings].map((found) => found.check);
    };
    expect(check("2026-02-30")).toContain("contract-validation");
    expect(check("9998-12-25", "9998-12-25")).toContain("contract-validation");
    expect(check("2020-12-25")).toEqual(["stated-closures"]);
    expect(check("2020-12-25", "9998-12-25")).toEqual([]);
  });

  it("rejects non-feed secret names in realtime and alert declarations", () => {
    const provider = getAgencyById("sample");
    expect(provider).toBeDefined();
    const invalid: AgencyProvider = {
      ...provider!,
      realtime: {
        feeds: (provider!.realtime?.feeds ?? []).map((feed) =>
          feed.kind === "trip_updates"
            ? {
                ...feed,
                auth: {
                  type: "header",
                  headerName: "X-API-Key",
                  secretName: "VAPID_PRIVATE_KEY",
                },
              }
            : feed,
        ),
      },
      alerts: [
        {
          type: "gtfs-rt",
          url: "https://example.test/alerts",
          baseUrlSecretName: "VAPID_PRIVATE_KEY",
        },
      ],
    };

    const report = checkAgencyProvider(invalid);

    expect(report.issues).toContainEqual(
      expect.objectContaining({
        check: "feed-secret-name",
        detail: expect.stringContaining("realtime.feeds[1].auth.secretName"),
      }),
    );
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        check: "feed-secret-name",
        detail: expect.stringContaining("alerts[0].baseUrlSecretName"),
      }),
    );
  });

  it("rejects a drawn schematic whose station index was never seeded", () => {
    const provider = getAgencyById("sample")!;
    const unseeded: AgencyProvider = {
      ...provider,
      schematic: { ...provider.schematic!, stationIndex: [] },
    };

    const checks = (candidate: AgencyProvider) =>
      checkAgencyProvider(candidate).issues.map((issue) => issue.check);

    expect(checks(unseeded)).toContain("station-index");
    expect(checks(provider)).not.toContain("station-index");
  });

  it("reports an unknown agency id", () => {
    const result = checkRegisteredAgencies(["not-registered"]);

    expect(result.unknownAgencyIds).toEqual(["not-registered"]);
    expect(result.reports).toEqual([]);
  });

  describe("warnings", () => {
    const station = (id: string, x: number, y: number, lines: string[]) => ({
      id,
      name: id,
      x,
      y,
      lines,
    });
    const line = (id: string, points: [number, number][]) => ({
      id,
      name: `Line ${id}`,
      color: "#123456",
      points: points.map(([x, y]) => ({ x, y })),
    });
    const providerWith = (schematic: Partial<NonNullable<AgencyProvider["schematic"]>>) => {
      const provider = getAgencyById("sample")!;
      return { ...provider, schematic: { ...provider.schematic!, ...schematic } };
    };
    const warningsFor = (provider: AgencyProvider, check: string) =>
      checkAgencyProvider(provider).warnings.filter((warning) => warning.check === check);

    it("warns when two lines are drawn on top of each other between stations", () => {
      const provider = providerWith({
        lines: [
          line("1", [
            [0, 100],
            [300, 100],
          ]),
          line("2", [
            [100, 100],
            [250, 100],
            [250, 200],
          ]),
        ],
        stations: [
          station("a", 0, 100, ["1"]),
          station("b", 300, 100, ["1"]),
          station("c", 250, 200, ["2"]),
        ],
        sequences: {},
      });

      expect(warningsFor(provider, "schematic-overlap")).toEqual([
        expect.objectContaining({ detail: expect.stringContaining('"1" and "2"') }),
      ]);
      expect(checkAgencyProvider(provider).issues.map((issue) => issue.check)).not.toContain(
        "schematic-overlap",
      );
    });

    it("does not warn for a short run where two lines join", () => {
      const provider = providerWith({
        lines: [
          line("1", [
            [0, 100],
            [40, 100],
          ]),
          line("2", [
            [20, 100],
            [60, 100],
          ]),
        ],
        stations: [station("a", 0, 100, ["1"]), station("b", 60, 100, ["2"])],
        sequences: {},
      });

      expect(warningsFor(provider, "schematic-overlap")).toEqual([]);
    });
  });

  describe("hidden loop origins", () => {
    const archive = (stopTimes: string) =>
      gtfsZip({
        "routes.txt": "route_id,route_type\nloop,3\nline,3\n",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nA,A,44,-78\nB,B,44,-78.1\n",
        "trips.txt": "route_id,service_id,trip_id\nloop,s,t1\nline,s,t2\n",
        "stop_times.txt": `trip_id,stop_id,stop_sequence\n${stopTimes}`,
      });
    const feed = (extra: Record<string, unknown> = {}) => ({
      realtime: {
        feeds: [{ ...getAgencyById("sample")!.realtime!.feeds[0], kind: "trip_updates", ...extra }],
      },
    });
    const zeroBasedLoop = "t1,A,0\nt1,B,1\nt1,A,2\nt2,A,0\nt2,B,1\n";

    it("names the routes of zero-based trips that start and end at one stop", async () => {
      await expect(
        findHiddenLoopOrigins([archive(zeroBasedLoop)], feed() as never),
      ).resolves.toEqual({ feedIndexes: [0], tripCount: 1, routeIds: ["loop"] });
    });
  });
});
