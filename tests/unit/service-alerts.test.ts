import { describe, expect, it } from "vitest";
import { makeAgencyAlert } from "../helpers/fixtures";
import {
  compareByFavouriteLine,
  toServiceAlerts,
  toUpcomingClosures,
} from "~/domain/serviceAlerts";
import type { AgencyAlert, Schematic } from "~/agencies/types";

const defaultSchematic = {
  viewBoxWidth: 100,
  viewBoxHeight: 100,
  lines: [
    { id: "1", name: "Alpha Line", color: "#aa0000", points: [] },
    { id: "2", name: "Bravo Line", color: "#bb1111", points: [] },
    { id: "4", name: "Delta Line", color: "#cc2222", points: [] },
    { id: "5", name: "Echo Line", color: "#dd3333", points: [] },
    { id: "6", name: "Foxtrot Line", color: "#ee4444", points: [] },
  ],
  stations: [
    { id: "woodbine", name: "Woodbine", x: 10, y: 10, lines: ["6"] },
    { id: "broadview", name: "Broadview", x: 30, y: 10, lines: ["2"] },
    { id: "st-george", name: "St. George", x: 50, y: 10, lines: ["1", "2", "4"] },
  ],
  viewport: { bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 }, minZoom: 0.5, maxZoom: 4 },
  geoProjection: {
    refLonWest: -80,
    refLonEast: -79,
    refXWest: 0,
    refXEast: 100,
    refLatNorth: 44,
    refLatSouth: 43,
    refYNorth: 0,
    refYSouth: 100,
  },
} satisfies Schematic;

const formatAlerts = (alerts: readonly AgencyAlert[], schematic: Schematic = defaultSchematic) =>
  toServiceAlerts(alerts, schematic);
const formatClosures = (alerts: readonly AgencyAlert[], schematic: Schematic = defaultSchematic) =>
  toUpcomingClosures(alerts, schematic, { locale: "en-US" });

describe("toServiceAlerts", () => {
  it("keeps distinct stop-only placeholder incidents visible", () => {
    const alerts = formatAlerts(
      ["Elm", "Oak"].map((name) =>
        makeAgencyAlert({
          id: name,
          title: "Transit Alert",
          description: undefined,
          scope: "station",
          kind: "suspension",
          affectedStations: [{ stationName: name }],
        }),
      ),
    );
    expect(alerts).toMatchObject([
      { scope: "station", description: "Elm" },
      { scope: "station", description: "Oak" },
    ]);
  });
  it("names the stops of a textless placeholder notice widened to the network", () => {
    const [alert] = formatAlerts([
      makeAgencyAlert({
        scope: "network",
        title: "Transit Alert",
        description: undefined,
        affectedStations: [{ stationName: "Elm" }],
      }),
    ]);

    expect(alert).toMatchObject({ title: "Service alert", description: "Elm" });
  });
  it("keeps only active, non-upcoming alerts", () => {
    const alerts: AgencyAlert[] = [
      makeAgencyAlert({ id: "active", title: "Signal problem at Bloor" }),
      makeAgencyAlert({ id: "upcoming-lifecycle", lifecycle: "upcoming", title: "Planned work" }),
      makeAgencyAlert({ id: "upcoming-kind", kind: "upcoming", title: "Future night closure" }),
      makeAgencyAlert({ id: "expired", lifecycle: "expired", title: "Old news" }),
    ];

    expect(formatAlerts(alerts).map((a) => a.id)).toEqual(["active"]);
  });

  it.each([
    ["attributed surface route", { affectedRouteIds: ["506"] }, "506"],
    [
      "line-attributed accessibility",
      { affectedLineIds: ["2"], kind: "accessibility" },
      "Accessibility",
    ],
    [
      "unattributed systemwide",
      { scope: "network", affectedLineIds: undefined, kind: "delay" },
      "Systemwide",
    ],
  ] as const)("%s alert renders line name %s", (_label, overrides, expectedLineName) => {
    const [formatted] = formatAlerts([makeAgencyAlert({ title: "Advisory", ...overrides })]);
    expect(formatted?.badges[0]?.name).toBe(expectedLineName);
  });

  it("falls back to the title when no description ships", () => {
    const [withDescription, withoutDescription] = formatAlerts([
      makeAgencyAlert({ id: "a", title: "Delay at Bay", description: "Signal issue" }),
      makeAgencyAlert({ id: "b", title: "Delay at Yonge", description: undefined }),
    ]);

    expect(withDescription?.description).toBe("Signal issue");
    expect(withoutDescription?.description).toBe("Delay at Yonge");
  });

  it("de-duplicates route-only slow-service notices by content and route set", () => {
    const alerts = formatAlerts(
      [
        { id: "first", affectedRouteIds: ["36", "40"] },
        { id: "republished", affectedRouteIds: ["36", "40"] },
        { id: "other-routes", affectedRouteIds: ["36", "50"] },
      ].map((overrides) => makeAgencyAlert({ kind: "slow-service", ...overrides })),
    );

    expect(alerts.map((alert) => alert.id)).toEqual(["first", "other-routes"]);
  });
});

describe("toUpcomingClosures", () => {
  it("selects upcoming alerts by lifecycle or kind and ignores active disruptions", () => {
    const alerts: AgencyAlert[] = [
      makeAgencyAlert({ id: "planned", lifecycle: "upcoming", title: "Nightly track work" }),
      makeAgencyAlert({ id: "future-closure", kind: "upcoming", title: "Weekend closure" }),
      makeAgencyAlert({ id: "active-delay", title: "Live signal problem" }),
      makeAgencyAlert({ id: "expired-plan", lifecycle: "expired", title: "Past work" }),
    ];

    expect(formatClosures(alerts).map((c) => c.id)).toEqual(["planned", "future-closure"]);
  });

  it("orders upcoming closures by soonest disruption first (ascending startsAt)", () => {
    const alerts: AgencyAlert[] = [
      makeAgencyAlert({ id: "later", lifecycle: "upcoming", startsAt: 2000 }),
      makeAgencyAlert({ id: "soonest", lifecycle: "upcoming", startsAt: 1000 }),
      makeAgencyAlert({ id: "unspecified", lifecycle: "upcoming", startsAt: 0 }),
    ];

    expect(formatClosures(alerts).map((c) => c.id)).toEqual(["soonest", "later", "unspecified"]);
  });

  it.each([
    ["has no endpoints", { scope: "network" }, "Transit Network"],
    ["names no known route", { scope: "route" }, "Certain routes"],
    ["names only trips on no known route", { scope: "trip" }, "Certain trips"],
  ] as const)("%s -> segment '%s'", (_label, overrides, expectedSegment) => {
    const [closure] = formatClosures([
      makeAgencyAlert({ lifecycle: "upcoming", title: "Track work", ...overrides }),
    ]);

    expect(closure?.segment).toBe(expectedSegment);
  });

  it("formats the actual effective time range for upcoming closures", () => {
    // 2026-08-29 14:00 UTC to 18:00 UTC
    const tStart = 1788012000000;
    const tEndSameDay = tStart + 4 * 3600_000;
    const tEndNextDay = tStart + 30 * 3600_000;

    const [sameDay, multiDay, startOnly, unspecific] = formatClosures([
      makeAgencyAlert({
        id: "same",
        lifecycle: "upcoming",
        startsAt: tStart,
        endsAt: tEndSameDay,
      }),
      makeAgencyAlert({
        id: "multi",
        lifecycle: "upcoming",
        startsAt: tStart,
        endsAt: tEndNextDay,
      }),
      makeAgencyAlert({
        id: "startOnly",
        lifecycle: "upcoming",
        startsAt: tStart,
        endsAt: undefined,
      }),
      makeAgencyAlert({
        id: "none",
        lifecycle: "upcoming",
        startsAt: 0,
      }),
    ]);

    expect(sameDay?.dateRange).toMatch(/\w+ \d+, \d{1,2}:\d{2} [AP]M – \d{1,2}:\d{2} [AP]M/);
    expect(multiDay?.dateRange).toMatch(
      /\w+ \d+, \d{1,2}:\d{2} [AP]M – \w+ \d+, \d{1,2}:\d{2} [AP]M/,
    );
    expect(startOnly?.dateRange).toMatch(/^Starts \w+ \d+, \d{1,2}:\d{2} [AP]M$/);
    expect(unspecific?.dateRange).toBe("Planned Service Adjustment");
  });

  it("describes the section of a notice with an unnamed stop", () => {
    const overrides = { scope: "station" } as const;

    const [closure] = formatClosures([
      makeAgencyAlert({ lifecycle: "upcoming", affectedRouteIds: ["36"], ...overrides }),
    ]);

    expect(closure?.segment).toBe("Affected stops");
  });
});

describe("compareByFavouriteLine", () => {
  // Sign-class assertions only: a valid comparator may return any negative or
  // positive magnitude, Array.sort only consumes the sign.
  const byFavourite = compareByFavouriteLine([{ agencyId: "ttc", lineId: "2" }], "ttc");

  it("favourited line outranks an unfavourited line", () => {
    const a = { lineId: "2" } as const;
    const b = { lineId: "4" } as const;
    const expectedRank = -1;

    expect(Math.sign(byFavourite(a, b))).toBe(expectedRank);
  });
});
