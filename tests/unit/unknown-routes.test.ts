import { describe, expect, it } from "vitest";
import { knownRouteTest, unknownRoutes } from "~/infrastructure/realtime/unknownRoutes";

const isKnown = knownRouteTest(
  [
    {
      id: "hub",
      name: "Hub",
      lat: 0,
      lon: 0,
      lines: ["1"],
      platformIds: ["p"],
      departureRouteIds: ["2"],
    },
  ],
  { "17639": "1" },
);
const calls = (...routeIds: string[]) =>
  routeIds.map((routeId, index) => ({ tripId: `t${index}`, routeId }));

describe("unknown live routes", () => {
  it("names them when most trips at the agency's stops run on them", () => {
    expect(unknownRoutes(calls("391", "392", "1"), isKnown)).toEqual(["391", "392"]);
  });

  it("accepts routes the station index or route map names", () => {
    expect(unknownRoutes(calls("1", "2", "17639", "391"), isKnown)).toBeUndefined();
  });

  it("counts trips rather than calls, and waits for enough of them", () => {
    const repeated = [...calls("391", "392"), ...calls("391", "392")];

    expect(unknownRoutes(repeated, isKnown)).toBeUndefined();
  });
});
