import { describe, expect, it } from "vitest";
import { normalizeOpenTripPlannerSubwayAlerts } from "~/infrastructure/realtime/openTripPlannerAlerts";
import contract from "../fixtures/opentripplanner-alerts/contract.json";

describe("OpenTripPlanner subway alerts", () => {
  it("matches the contract shared with the daemon", () => {
    expect(normalizeOpenTripPlannerSubwayAlerts(contract.input)).toEqual(contract.output);
  });

  it("fails rather than reading a quiet board from a failed query", () => {
    expect(() =>
      normalizeOpenTripPlannerSubwayAlerts({ errors: [{}], data: { alerts: [] } }),
    ).toThrow();
    expect(() => normalizeOpenTripPlannerSubwayAlerts({ data: {} })).toThrow();
  });
});
