import { expect, it } from "vitest";
import { collapsedDirectionLabel } from "~/components/nearby/RouteArrivalCard";

it("never points an arrow at a sign that is only a direction", () => {
  const signed = { label: "", destination: "", headsign: "Rt 4 Outbound" };
  expect(collapsedDirectionLabel(signed)).toBe("Outbound");
});
