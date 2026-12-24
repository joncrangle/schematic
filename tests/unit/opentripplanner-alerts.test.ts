import { describe, expect, it } from "vitest";
import { normalizeOpenTripPlannerAlerts } from "~/infrastructure/realtime/openTripPlannerAlerts";
import contract from "../fixtures/opentripplanner-alerts/contract.json";

describe("OpenTripPlanner alerts", () => {
  it("matches the contract shared with the daemon", () => {
    expect(normalizeOpenTripPlannerAlerts(contract.input, "subway")).toEqual(contract.output);
    expect(normalizeOpenTripPlannerAlerts(contract.input, "bus")).toEqual(contract.busOutput);
  });

  it("fails rather than reading a quiet board from a failed query", () => {
    expect(() =>
      normalizeOpenTripPlannerAlerts({ errors: [{}], data: { alerts: [] } }, "subway"),
    ).toThrow();
    expect(() => normalizeOpenTripPlannerAlerts({ data: {} }, "subway")).toThrow();
  });
});
