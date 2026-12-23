import { describe, expect, it } from "vitest";
import { decodeMappedStationDepartures } from "~/infrastructure/realtime/mappedStationDepartures";
import type { StationDeparturesResponseMapping } from "~/agencies/types";

const now = Date.parse("2026-01-10T12:00:00Z");
const mapping: StationDeparturesResponseMapping = {
  networkStations: {
    path: "stations",
    idField: "code",
    groupsField: "groups",
    stopCodes: { platformA: "CENTRAL", platformB: "CENTRAL", other: "OTHER" },
  },
  routesPath: "$",
  routeIdField: "color",
  departuresField: "calls",
  timeField: "seconds",
  timeFormat: "countdown-seconds",
  updatedAtField: "observed",
  maxAgeSeconds: 120,
  routeAliases: { blue: "R", "blue,orange": "V" },
  directionField: "bound",
  directionAliases: { outward: 0, inward: 1 },
  headsignField: "destination",
};
const body = {
  stations: [
    {
      code: "CENTRAL",
      groups: [
        {
          bound: "outward",
          calls: [
            {
              color: "blue",
              seconds: "90",
              observed: "2026-01-10T12:00:00Z",
              destination: "Airport",
            },
          ],
        },
      ],
    },
    { code: "OTHER", groups: [] },
  ],
};
describe("network station countdowns", () => {
  it("joins declared platforms and preserves source timing, route and direction", () => {
    const result = decodeMappedStationDepartures(body, "platformA", mapping, undefined, now);
    expect(result).toMatchObject([
      {
        stopId: "platformA",
        routeId: "R",
        directionId: 0,
        directionAuthoritative: true,
        predictedTime: now + 90_000,
        isRealtime: true,
        headsign: "Airport",
      },
    ]);
    expect(
      decodeMappedStationDepartures(body, "platformB", mapping, undefined, now)[0]?.tripId,
    ).toBe(result[0]?.tripId);
  });
  it("rejects invalid countdown ", () => {
    const invalid = structuredClone(body);
    invalid.stations[0].groups[0].calls[0].seconds = "";
    expect(() =>
      decodeMappedStationDepartures(invalid, "platformA", mapping, undefined, now),
    ).toThrow();
  });

  it("accepts a recognized empty station and rejects missing identities", () => {
    expect(decodeMappedStationDepartures(body, "other", mapping, undefined, now)).toEqual([]);
    expect(() => decodeMappedStationDepartures(body, "absent", mapping, undefined, now)).toThrow();
    expect(() =>
      decodeMappedStationDepartures({ stations: [] }, "platformA", mapping, undefined, now),
    ).toThrow();
  });
});
