import { expect, it } from "vitest";
import { sequenceBetween } from "~/domain/map/stationSequence";
import { polylineSpanPoints } from "~/domain/map/MapGeometry";

it("finds the station path through a junction without visiting a different terminus", () => {
  expect(
    sequenceBetween(
      [
        ["central", "junction", "south"],
        ["junction", "east", "airport"],
      ],
      "central",
      "airport",
    ),
  ).toEqual(["central", "junction", "east", "airport"]);
});

it("does not visit the other terminus when a span starts before the branch junction", () => {
  const origin = { x: -100, y: 0 };
  const junction = { x: 0, y: 0 };
  const otherTerminus = { x: 0, y: 100 };
  const branchTerminus = { x: 100, y: 0 };
  expect(
    polylineSpanPoints(
      [origin, junction, otherTerminus, junction, branchTerminus],
      [origin, junction, branchTerminus],
      true,
    ),
  ).toEqual([origin, junction, branchTerminus]);
});
