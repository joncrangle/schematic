import { expect, it } from "vitest";
import { readBoardCard } from "~/domain/boardAlerts";
import { makeAgencyAlert } from "../helpers/fixtures";

it("never counts a linked board as read while its agency's map is missing", () => {
  const card = readBoardCard(
    { stationName: "Loop", stationIds: [], feedStopIds: ["loop-1"] },
    { alerts: [], schematic: undefined, boardRouteIds: ["70"] },
  );

  expect(card.isComplete).toBe(false);
});

it("gives no all-clear when an unread stop could be on a disrupted route", () => {
  const read = (boardIncomplete: boolean) =>
    readBoardCard(
      { stationName: "Loop", stationIds: [], feedStopIds: ["loop-1", "loop-2"] },
      {
        alerts: [makeAgencyAlert({ severity: "severe", affectedRouteIds: ["80"] })],
        schematic: { stations: [] },
        boardRouteIds: ["70"],
        boardIncomplete,
      },
    ).isComplete;

  expect([read(false), read(true)]).toEqual([true, false]);
});
