import { expect, it } from "vitest";
import { readBoardCard } from "~/domain/boardAlerts";

it("never counts a linked board as read while its agency's map is missing", () => {
  const card = readBoardCard(
    { stationName: "Loop", stationIds: [], feedStopIds: ["loop-1"] },
    { alerts: [], schematic: undefined, boardRouteIds: ["70"] },
  );

  expect(card.isComplete).toBe(false);
});
