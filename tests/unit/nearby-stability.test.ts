import { describe, expect, it } from "vitest";
import {
  isCoLocatedService,
  routeArrivalEqual,
  sortFavouritesByAgency,
  sortNearbyByRanking,
  stationArrivalEqual,
} from "~/domain/nearbyStability";
import type {
  NearbyDirectionInfo,
  NearbyRouteArrival,
  NearbyStationArrival,
} from "~/domain/surface/types";
import type { AgencyAlert } from "~/agencies/types";

function alertFixture(id: string, updatedAt: number): AgencyAlert {
  return {
    id,
    kind: "delay",
    severity: "normal",
    lifecycle: "active",
    scope: "network",
    title: "Delay on route",
    startsAt: 1_000,
    updatedAt,
  };
}

function routeFixture(): NearbyRouteArrival {
  return {
    id: "21-0-1234",
    routeId: "21",
    routeShortName: "21",
    routeLongName: "Crosstown",
    routeType: "bus",
    agencyId: "sample",
    directionId: 0,
    headsign: "Eastbound",
    stopId: "1234",
    stopName: "Main St at First Ave",
    stopLat: 43.67,
    stopLon: -79.38,
    distanceMeters: 120,
    walkingMinutes: 2,
    arrivals: [1_000, 2_000, 3_000],
    directions: [
      {
        directionId: 0,
        headsign: "Eastbound",
        label: "Eastbound",
        destination: "Northgate",
        stopId: "1234",
        stopName: "Main St at First Ave",
        stopLat: 43.67,
        stopLon: -79.38,
        distanceMeters: 120,
        walkingMinutes: 2,
        arrivals: [1_000, 2_000],
      },
    ],
    alerts: [alertFixture("alert-1", 100)],
  };
}

function stationFixture(): NearbyStationArrival {
  return {
    id: "99999",
    stationName: "Central",
    lineIds: ["1", "2"],
    agencyId: "sample",
    distanceMeters: 320,
    walkingMinutes: 4,
    arrivals: [
      { directionId: 1, label: "Southbound", times: [5_000, 6_000] },
      { directionId: 0, label: "Northbound", times: [7_000] },
    ],
  };
}

describe("routeArrivalEqual", () => {
  it("treats fresh-but-field-identical payloads as equal", () => {
    expect(routeArrivalEqual(routeFixture(), structuredClone(routeFixture()))).toBe(true);
  });

  // One changed value per NearbyRouteArrival key. `satisfies` turns a new
  // interface field into a type error until it is listed here, and the cases
  // below then require the comparator to notice a change to it.
  const routeFieldChanges = {
    id: "other-id",
    routeId: "300",
    routeShortName: "21A",
    routeLongName: "Different long name",
    routeType: "streetcar",
    agencyId: "regional",
    directionId: 1,
    headsign: "Westbound",
    stopId: "9999",
    stopName: "Other Stop",
    stopLat: 43.8,
    stopLon: -79.5,
    distanceMeters: 121,
    walkingMinutes: 3,
    arrivals: [],
    directions: undefined,
    alerts: [],
    arrivalsStale: true,
    routeColor: "#0066cc",
    routeTextColor: "#ffffff",
  } satisfies Record<keyof NearbyRouteArrival, unknown>;

  it.each(Object.entries(routeFieldChanges))(
    "breaks equality when the $0 field changes",
    (field, value) => {
      const base = routeFixture();
      const changed = { ...base, [field]: value } as NearbyRouteArrival;
      expect(routeArrivalEqual(base, changed)).toBe(false);
    },
  );

  it("compares arrival timestamps elementwise, not just by count", () => {
    const retimed = { ...routeFixture(), arrivals: [1_000, 2_000, 3_500] };
    expect(routeArrivalEqual(routeFixture(), retimed)).toBe(false);
  });

  // One changed value per NearbyDirectionInfo key, compared through the route
  // card that holds the direction. See the route table above.
  const directionFieldChanges = {
    directionId: 1,
    headsign: "Westbound",
    label: "Westbound",
    generatedLabel: "westbound",
    destination: "Eastern Terminal",
    directionInferred: true,
    stopId: "9999",
    stopName: "Other Stop",
    stopLat: 43.8,
    stopLon: -79.5,
    distanceMeters: 121,
    walkingMinutes: 3,
    arrivals: [1_000],
  } satisfies Record<keyof NearbyDirectionInfo, unknown>;

  it.each(Object.entries(directionFieldChanges))(
    "breaks equality when a direction's $0 field changes",
    (field, value) => {
      const base = routeFixture();
      const changed = {
        ...base,
        directions: [{ ...base.directions![0]!, [field]: value } as NearbyDirectionInfo],
      };
      expect(routeArrivalEqual(base, changed)).toBe(false);
    },
  );
});

describe("stationArrivalEqual", () => {
  it("treats fresh-but-field-identical payloads as equal", () => {
    expect(stationArrivalEqual(stationFixture(), structuredClone(stationFixture()))).toBe(true);
  });

  // One changed value per NearbyStationArrival key; see the route table above.
  const stationFieldChanges = {
    livePredictionsOnly: true,
    trackingRouteId: "1-tracking",
    id: "99998",
    stationName: "Harbour",
    lineIds: ["1"],
    lineName: "Main Line",
    agencyId: "regional",
    routeType: "subway",
    lat: 43.6,
    lon: -79.3,
    distanceMeters: 340,
    walkingMinutes: 5,
    arrivals: [],
    arrivalsStale: true,
  } satisfies Record<keyof NearbyStationArrival, unknown>;

  it.each(Object.entries(stationFieldChanges))(
    "breaks equality when the $0 field changes",
    (field, value) => {
      const base = stationFixture();
      const changed = { ...base, [field]: value } as NearbyStationArrival;
      expect(stationArrivalEqual(base, changed)).toBe(false);
    },
  );

  it("compares direction groups elementwise", () => {
    const relabelled = {
      ...stationFixture(),
      arrivals: [
        { directionId: 1 as const, label: "Northbound", times: [5_000, 6_000] },
        stationFixture().arrivals[1]!,
      ],
    };
    expect(stationArrivalEqual(stationFixture(), relabelled)).toBe(false);
  });
});

describe("isCoLocatedService", () => {
  const baseStation: NearbyStationArrival = {
    id: "station-1",
    stationName: "Test Station",
    lineIds: ["31"],
    agencyId: "sample",
    routeType: "bus",
    lat: 43.9436,
    lon: -78.8955,
    distanceMeters: 0,
    walkingMinutes: 0,
    arrivals: [],
  };

  const baseRoute: NearbyRouteArrival = {
    id: "31-0-1234",
    routeId: "31",
    routeShortName: "31",
    routeLongName: "Crosstown Express",
    routeType: "bus",
    agencyId: "sample",
    directionId: 0,
    headsign: "Southbound",
    stopId: "1234",
    stopName: "Grand Ave @ Mill Rd",
    stopLat: 43.942,
    stopLon: -78.896,
    distanceMeters: 200,
    walkingMinutes: 2,
    arrivals: [],
    alerts: [],
  };

  it("matches bus stations and routes within 350m for the same line", () => {
    expect(isCoLocatedService(baseStation, baseRoute)).toBe(true);
  });

  it("matches rail services within 150m and rejects beyond 150m", () => {
    const railStation: NearbyStationArrival = {
      ...baseStation,
      agencyId: "regional",
      lineIds: ["EL"],
      routeType: "rail",
      lat: 43.67,
      lon: -79.38,
    };
    const nearRailRoute: NearbyRouteArrival = {
      ...baseRoute,
      agencyId: "regional",
      routeId: "EL",
      routeType: "rail",
      stopLat: 43.67,
      stopLon: -79.38 + 0.0011, // ~88m
    };
    const farRailRoute: NearbyRouteArrival = {
      ...baseRoute,
      agencyId: "regional",
      routeId: "EL",
      routeType: "rail",
      stopLat: 43.67,
      stopLon: -79.38 + 0.002, // ~161m
    };
    expect(isCoLocatedService(railStation, nearRailRoute)).toBe(true);
    expect(isCoLocatedService(railStation, farRailRoute)).toBe(false);
  });
});

function rankingRoute(
  routeId: string,
  agencyId: string,
  meters: number,
  routeType: NearbyRouteArrival["routeType"] = "bus",
): NearbyRouteArrival {
  return {
    id: routeId,
    routeId,
    routeShortName: routeId,
    routeLongName: `Route ${routeId}`,
    routeType,
    agencyId,
    directionId: 0,
    headsign: "Eastbound",
    stopId: `${routeId}-stop`,
    stopName: `${routeId} Stop`,
    stopLat: 43.67,
    stopLon: -79.38,
    distanceMeters: meters,
    walkingMinutes: 1,
    arrivals: [],
    alerts: [],
  };
}

function rankingStation(id: string, agencyId: string, meters: number): NearbyStationArrival {
  return {
    id,
    stationName: `Station ${id}`,
    lineIds: ["1"],
    agencyId,
    distanceMeters: meters,
    walkingMinutes: 1,
    arrivals: [],
  };
}

describe("sortNearbyByRanking", () => {
  it("gives selected agency stations (tier 1) priority over selected surface routes (tier 2) within the same bucket", () => {
    const sampleStation = rankingStation("central", "sample", 30);
    const sampleRoute = rankingRoute("21", "sample", 10);
    const sorted = sortNearbyByRanking([sampleRoute, sampleStation], "sample");
    expect(sorted[0]).toBe(sampleStation);
  });

  it("gives other-agency rail the same tier as other-agency stations (tier 3) ahead of other-agency buses (tier 4)", () => {
    const otherRail = rankingRoute("RL", "regional", 20, "rail");
    const otherBus = rankingRoute("41", "regional", 10, "bus");
    const otherStation = rankingStation("regional-harbour", "regional", 30);
    const sorted = sortNearbyByRanking([otherBus, otherRail, otherStation], "sample");
    expect(
      sorted
        .map((i) =>
          "stationName" in i
            ? (i as NearbyStationArrival).stationName
            : (i as NearbyRouteArrival).routeId,
        )
        .slice(0, 2),
    ).toEqual(expect.arrayContaining(["RL", "Station regional-harbour"]));
    expect((sorted[2] as NearbyRouteArrival).routeId).toBe("41");
    expect(sorted[0]).toEqual(expect.objectContaining({ distanceMeters: 20 }));
  });
});

describe("sortFavouritesByAgency", () => {
  it("lists selected agency favourites first, then nearest within each group", () => {
    const favs = [
      rankingRoute("41", "regional", 200, "bus"),
      rankingRoute("21", "sample", 300),
      rankingRoute("22", "sample", 100),
      rankingRoute("RL", "regional", 50, "rail"),
    ];
    const sorted = sortFavouritesByAgency(favs, "sample");
    expect(sorted.map((r) => (r as NearbyRouteArrival).routeId)).toEqual(["22", "21", "RL", "41"]);
  });
});
