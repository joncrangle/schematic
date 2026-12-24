import { describe, expect, it } from "vitest";
import { withSeededRouteIds } from "~/domain/surface/seededRouteIds";
import { createAgencyProvider } from "~/agencies/createAgencyProvider";
import { translateRawRouteId } from "~/domain/surface/routeIds";
import manifest from "~/agencies/ca/on/burlington/manifest.json";
import { mergeRouteIdClaims } from "../../scripts/lib/route-id-claims";

const december = mergeRouteIdClaims({}, [["371", "1"]], "2027-01-09", "2026-12-01");
const january = mergeRouteIdClaims(december, [["391", "1"]], "2027-03-06", "2026-12-23");

describe("raw route IDs across a timetable changeover", () => {
  it("keeps the old timetable's IDs until it has ended", () => {
    expect(withSeededRouteIds(january, { routeNames: ["1"] })).toEqual({ "371": "1", "391": "1" });

    const later = mergeRouteIdClaims(january, [["391", "1"]], "2027-03-06", "2027-01-10");

    expect(withSeededRouteIds(later, { routeNames: ["1"] })).toEqual({ "391": "1" });
  });

  it("drops an ID two running timetables give to different routes", () => {
    const reused = mergeRouteIdClaims(december, [["371", "5"]], "2027-03-06", "2026-12-23");

    expect(withSeededRouteIds(reused, { routeNames: ["1", "5"] })).toBeUndefined();

    const ended = mergeRouteIdClaims(reused, [["371", "5"]], "2027-03-06", "2027-01-10");

    expect(withSeededRouteIds(ended, { routeNames: ["1", "5"] })).toEqual({ "371": "5" });
  });

  it("never remaps a route's own name, and lets the manifest win", () => {
    const claims = { "2": { "5": "2027-01-09" }, "90": { "2": "2027-01-09" } };

    expect(
      withSeededRouteIds(claims, { routeLineMap: { "90": "7" }, routeNames: ["2", "5"] }),
    ).toEqual({ "90": "7" });
  });

  it("gives a provider the seeded IDs through its route map", () => {
    const provider = createAgencyProvider({ manifest, routeIdClaims: { "991": { "1": "x" } } });

    expect(translateRawRouteId("991", provider.manifest.alertInterpretation?.routeLineMap)).toBe(
      "1",
    );
  });
});
