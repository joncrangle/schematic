import { Schema } from "effect";
import { describe, it, expect } from "vitest";
import {
  AgencyManifestConfigSchema,
  AgencySnapshotSchema,
  AlertInterpretationRuleSchema,
  AlertSourceSchema,
  RealtimeFeedConfigSchema,
  SchematicSchema,
} from "../../src/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { makeMinimalSchematic } from "../helpers/fixtures";

import { makeTestManifest } from "../helpers/agency-fixtures";
const subwayManifestConfig = makeTestManifest();
const railManifestConfig = makeTestManifest({
  id: "regional",
  modes: ["rail"],
  stationService: { routeType: "rail" },
});
const busManifestConfig = makeTestManifest({
  id: "local",
  modes: ["bus"],
  stationService: { routeType: "bus" },
});
const secondBusManifestConfig = makeTestManifest({
  id: "metro",
  modes: ["bus"],
  stationService: { routeType: "bus" },
});

describe("agency contract schemas", () => {
  it.each([subwayManifestConfig, railManifestConfig, busManifestConfig, secondBusManifestConfig])(
    "decodes manifest.json for $id through AgencyManifestConfigSchema",
    (json) => {
      expect(Schema.decodeUnknownSync(AgencyManifestConfigSchema)(json)).toBeDefined();
    },
  );

  it("rejects malformed manifest.json config not-a-url", () => {
    const badJson = {
      ...subwayManifestConfig,
      attribution: { ...subwayManifestConfig.attribution, url: "not-a-url" },
    };

    expect(() => Schema.decodeUnknownSync(AgencyManifestConfigSchema)(badJson)).toThrow();
  });

  const noticeBlocksPage = {
    type: "web" as const,
    parser: "notice-blocks" as const,
    url: "https://sample.test/notices",
    coverage: "partial" as const,
    noticeBlocks: {
      block: '[aria-label^="Row for"]',
      routes: ".routes",
      body: "[data-body] > p",
      emptyTexts: ["No notices."],
    },
    routeNames: { "4": ["Route 4"] },
    publisherRouteIds: ["4"],
    timeZone: "America/Los_Angeles",
  };

  it("rejects fixed publisher routes on a source that claims complete coverage", () => {
    const {
      noticeBlocks: _blocks,
      routeNames: _names,
      timeZone: _zone,
      ...page
    } = noticeBlocksPage;
    const source = { ...page, parser: "drupal-alert-list" as const };
    expect(() => Schema.decodeUnknownSync(AlertSourceSchema)(source)).not.toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AlertSourceSchema)({ ...source, coverage: undefined }),
    ).toThrow();
    const feed = { type: "gtfs-rt", url: "https://sample.test/alerts", publisherRouteIds: ["4"] };
    expect(() =>
      Schema.decodeUnknownSync(AlertSourceSchema)({ ...feed, coverage: "partial" }),
    ).not.toThrow();
    expect(() => Schema.decodeUnknownSync(AlertSourceSchema)(feed)).toThrow();
  });

  it.each([
    { option: "no selectors", change: { noticeBlocks: undefined } },
    { option: "an unknown time zone", change: { timeZone: "Coast/Elm" } },
  ])("rejects a notice block source declaring $option", ({ change }) => {
    expect(() =>
      Schema.decodeUnknownSync(AlertSourceSchema)({ ...noticeBlocksPage, ...change }),
    ).toThrow();
  });

  describe("an authoritative alert source", () => {
    const board = {
      type: "json" as const,
      parser: "generic-alert-feed" as const,
      url: "https://sample.test/board",
      authoritative: true as const,
    };

    it.each([
      { why: "partial coverage", source: { ...board, coverage: "partial" as const } },
      {
        why: "partial coverage on an rss source",
        source: {
          type: "rss" as const,
          url: board.url,
          expiryPolicy: "feed-presence" as const,
          authoritative: true,
          coverage: "partial" as const,
        },
      },
      {
        why: "an empty-is-stale feed",
        source: {
          type: "gtfs-rt" as const,
          url: board.url,
          authoritative: true,
          emptyIsStale: true,
        },
      },
    ])("rejects a source declaring $why", ({ source }) => {
      expect(() => Schema.decodeUnknownSync(AlertSourceSchema)(source)).toThrow();
    });
  });

  it("requires per-stop JSON feeds to declare a stopId URL placeholder", () => {
    const feed = {
      kind: "station_departures" as const,
      url: "https://example.test/next-train/{stopId}",
      format: "json" as const,
      lineIds: ["5", "6"],
    };
    expect(Schema.decodeUnknownSync(RealtimeFeedConfigSchema)(feed)).toEqual(feed);
    expect(() =>
      Schema.decodeUnknownSync(RealtimeFeedConfigSchema)({
        ...feed,
        url: "https://example.test/next-train",
      }),
    ).toThrow();
  });

  describe("AnyRide profile headers and duplicate fixes", () => {
    const tmixFeed = {
      kind: "tmix_anyride" as const,
      url: "https://anyride.example.test/api",
      format: "json" as const,
      operatorPrefix: "70",
    };

    it("rejects a profile value that is not a header-safe token", () => {
      const overrides = { profile: { data: "a b" } };

      expect(() =>
        Schema.decodeUnknownSync(RealtimeFeedConfigSchema)({ ...tmixFeed, ...overrides }),
      ).toThrow();
    });
  });

  describe("anyride-messages alert sources", () => {
    const source = {
      type: "anyride-messages" as const,
      url: "https://anyride.example.test/api",
      operatorPrefix: "70",
      stops: [{ stopId: "S1", routeIds: ["A"] }],
    };

    it("rejects a polled source without stops", () => {
      const overrides = { stops: undefined };

      expect(() =>
        Schema.decodeUnknownSync(AlertSourceSchema)({ ...source, ...overrides }),
      ).toThrow();
    });
  });

  it("rejects alert interpretation rule with empty matcher", () => {
    const rule = { match: {}, result: { kind: "delay", severity: "degraded" } } as const;

    expect(() => Schema.decodeUnknownSync(AlertInterpretationRuleSchema)(rule)).toThrow();
  });

  it("round-trips an interpreted feed through AgencySnapshotSchema unchanged", () => {
    const now = 1_700_000_000_000;
    const snapshot = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: now - 10_000 },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "alert-1",
            lineId: "1",
            fromStationId: "st-geo",
            toStationId: "union",
            equipmentOutages: [
              {
                id: "eq-1",
                type: "escalator",
                equipment: "Escalator 1",
                location: "Concourse",
                rawText: "Escalator 1 between mezzanine and concourse is out of service",
              },
            ],
            title: "No service between St George and Union",
            startsAt: now - 60_000,
            updatedAt: now,
            effect: "NO_SERVICE",
          },
        ],
      },
      { agencyId: "sample", now, lineIds: ["1", "2", "4", "5", "6"] },
    );

    expect(Schema.decodeUnknownSync(AgencySnapshotSchema)(snapshot)).toEqual(snapshot);
  });

  it("rejects semantically invalid manifest config: reversed geographic bounds", () => {
    const value = {
      ...subwayManifestConfig,
      bounds: [{ minLat: 44, maxLat: 43, minLon: -80, maxLon: -79 }],
    };

    expect(() => Schema.decodeUnknownSync(AgencyManifestConfigSchema)(value)).toThrow();
  });
});

describe("agency contract schemas", () => {
  it.each([
    [
      "viewport outside viewBox",
      (schematic: ReturnType<typeof makeMinimalSchematic>) => ({
        ...schematic,
        viewport: { ...schematic.viewport, bounds: { ...schematic.viewport.bounds, minX: -1 } },
      }),
    ],
    [
      "reversed zoom range",
      (schematic: ReturnType<typeof makeMinimalSchematic>) => ({
        ...schematic,
        viewport: { ...schematic.viewport, minZoom: 4, maxZoom: 1 },
      }),
    ],
    [
      "departure stop alias for an undeclared station",
      (schematic: ReturnType<typeof makeMinimalSchematic>) => ({
        ...schematic,
        departureStopAliases: { "code:10": "missing" },
      }),
    ],
    [
      "degenerate geographic projection",
      (schematic: ReturnType<typeof makeMinimalSchematic>) => ({
        ...schematic,
        geoProjection: { ...schematic.geoProjection, refLonWest: -79 },
      }),
    ],
  ])("rejects semantically invalid schematic data: %s", (_case, makeCandidate) => {
    expect(() =>
      Schema.decodeUnknownSync(SchematicSchema)(makeCandidate(makeMinimalSchematic())),
    ).toThrow();
  });
});
