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

  it("reports provider contract and schematic issues instead of silently passing", () => {
    const provider = getAgencyById("sample");
    expect(provider).toBeDefined();
    expect(provider?.schematic).toBeDefined();

    const broken: AgencyProvider = {
      ...provider!,
      manifest: { ...provider!.manifest, id: "broken-transit" },
      snapshot: undefined,
      schematic: {
        ...provider!.schematic!,
        stations: [
          ...provider!.schematic!.stations,
          {
            ...provider!.schematic!.stations[0]!,
            name: "Broken Station",
            lines: ["missing-line"],
          },
        ],
      },
    };

    const report = checkAgencyProvider(broken);
    const checks = report.issues.map((issue) => issue.check);

    expect(checks).toContain("snapshot-port");
    expect(checks).toContain("schematic-compiles");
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

  it("rejects station stop ids that a board request pattern cannot extract", () => {
    const provider = getAgencyById("sample")!;
    const station = provider.schematic!.stations[0]!;
    const withPattern = (requestStopIdPattern: string): AgencyProvider => ({
      ...provider,
      schematic: {
        ...provider.schematic!,
        stationIndex: [
          {
            id: station.id,
            schematicId: station.id,
            name: station.name,
            lines: station.lines,
            platformIds: ["0:1001"],
            lat: 46.8,
            lon: -71.2,
          },
        ],
      },
      realtime: {
        feeds: [
          ...(provider.realtime?.feeds ?? []),
          {
            kind: "station_departures",
            format: "json",
            url: "https://example.test/board?stop={stopId}",
            requestStopIdPattern,
            pollIntervalSeconds: 60,
            requestsPerMinute: 60,
            responseMapping: {
              routesPath: "$",
              routeIdField: "route",
              departuresField: "calls",
              timeField: "at",
            },
          },
        ],
      },
    });

    const stale = checkAgencyProvider(withPattern("^1-(.+)$"));
    const current = checkAgencyProvider(withPattern("^(?:0:|1-)(.+)$"));

    expect(stale.issues.map((issue) => issue.check)).toContain("request-stop-id-pattern");
    expect(current.issues.map((issue) => issue.check)).not.toContain("request-stop-id-pattern");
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

    it("does not warn for lines that cross or share only a station", () => {
      const provider = providerWith({
        lines: [
          line("1", [
            [0, 100],
            [200, 100],
            [200, 110],
          ]),
          line("2", [
            [200, 110],
            [200, 100],
            [400, 100],
          ]),
          line("3", [
            [100, 0],
            [100, 200],
          ]),
        ],
        stations: [station("hub", 200, 100, ["1", "2"])],
        sequences: {},
      });

      expect(warningsFor(provider, "schematic-overlap")).toEqual([]);
    });

    it.each([
      ["a trunk between two stations both lines serve", [100, 250]],
      ["a trunk with a shared station at one end", [100]],
    ])("does not warn for %s", (_name, sharedAt) => {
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
          ...sharedAt.map((x) => station(`shared-${x}`, x, 100, ["1", "2"])),
          station("c", 250, 200, ["2"]),
        ],
        sequences: {},
      });

      expect(warningsFor(provider, "schematic-overlap")).toEqual([]);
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

    it.each([
      ["a one-based loop", "t1,A,1\nt1,B,2\nt1,A,3\n", {}],
      [
        "a loop whose feed declares stopSequenceZero",
        zeroBasedLoop,
        { stopSequenceZero: "published" },
      ],
      ["a loop whose feed lists every call", zeroBasedLoop, { completeTripUpdates: true }],
      ["an out-and-back trip", "t1,A,0\nt1,B,1\n", {}],
    ])("is quiet for %s", async (_name, stopTimes, extra) => {
      await expect(
        findHiddenLoopOrigins([archive(stopTimes)], feed(extra) as never),
      ).resolves.toBeUndefined();
    });
  });
});
