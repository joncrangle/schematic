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
import type { AgencyProvider } from "../../src/agencies/types";
import {
  checkAgencyProvider,
  checkRegisteredAgencies,
  parseAgencyCheckArgs,
  unknownManifestFields,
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

  it("names a manifest field the app would ignore", () => {
    const { manifest } = getAgencyById("sample")!;
    expect(unknownManifestFields({ ...manifest, alertInterpretation: {} })).not.toContain("excess");
    expect(
      unknownManifestFields({ ...manifest, alertInterpretation: { notAField: true } }),
    ).toContain("notAField");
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

  it("rejects a drawn station the station index leaves out", () => {
    const provider = getAgencyById("sample")!;
    const partial: AgencyProvider = {
      ...provider,
      schematic: {
        ...provider.schematic!,
        stationIndex: provider.schematic!.stationIndex!.slice(1),
      },
    };

    expect(checkAgencyProvider(partial).issues.map(({ check }) => check)).toContain(
      "station-index",
    );
  });

  it("reports an unknown agency id", () => {
    const result = checkRegisteredAgencies(["not-registered"]);

    expect(result.unknownAgencyIds).toEqual(["not-registered"]);
    expect(result.reports).toEqual([]);
  });
});
