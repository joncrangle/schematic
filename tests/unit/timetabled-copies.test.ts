import { describe, expect, it } from "vitest";
import { timetabledCopies } from "~/infrastructure/realtime/timetabledCopies";
import type { ArrivalPrediction } from "~/domain/surface/types";

type Call = readonly [stopId: string, minute: number, kind: "live" | "dashed", late?: number];

/** The minutes left on the station card, from a board that names no trip unless `tripId` is given. */
const listed = (calls: readonly Call[], tripId?: string) => {
  const rows = calls.map(([stopId, minute, kind, late = 0], index): ArrivalPrediction => {
    const rowId = `station-${stopId}-0-${index}`;
    return {
      tripId: tripId ?? rowId,
      rawEntityId: `${rowId}|1`,
      routeId: "800",
      directionId: 1,
      headsign: "Terminus",
      stopId,
      stopSequence: 0,
      predictedTime: minute * 60_000,
      delaySeconds: late * 60,
      scheduleRelationship: "SCHEDULED",
      isRealtime: kind === "live",
      ...(kind === "dashed" ? { isTimetabled: true } : {}),
    };
  });
  const copies = timetabledCopies(rows);
  return rows
    .filter((row) => !copies.has(row))
    .map((row) => [row.stopId, row.predictedTime / 60_000]);
};

describe("a trip one kerb lists live and another from the timetable", () => {
  it("stays live alone where the board names no trip", () => {
    expect(
      listed([
        ["a", 10, "live"],
        ["b", 11, "dashed"],
        ["a", 24, "live"],
        ["b", 25, "dashed"],
      ]),
    ).toEqual([
      ["a", 10],
      ["a", 24],
    ]);
  });

  it("stays live alone when it runs late, even if its dashed copy is due first", () => {
    expect(
      listed([
        ["b", 3, "dashed"],
        ["a", 10, "live"],
        ["b", 13, "dashed"],
        ["a", 12, "dashed"],
      ]),
    ).toEqual([
      ["a", 10],
      ["a", 12],
    ]);
  });

  it("keeps a bus that has passed the first kerb and is untracked at the second", () => {
    expect(
      listed([
        ["b", 1, "dashed"],
        ["a", 9, "live"],
        ["b", 10, "live"],
      ]),
    ).toEqual([
      ["b", 1],
      ["a", 9],
      ["b", 10],
    ]);
  });

  it("is told from a later pass by its scheduled time where the board names the trip", () => {
    expect(
      listed(
        [
          ["b", 3, "dashed"],
          ["a", 14, "live", 12],
          ["a", 40, "dashed"],
        ],
        "trip",
      ),
    ).toEqual([
      ["a", 14],
      ["a", 40],
    ]);
  });
});

it("lists a trip that no kerb tracks once, at its first", () => {
  expect(
    listed([
      ["a", 65, "dashed"],
      ["b", 66, "dashed"],
      ["c", 67, "dashed"],
      ["a", 69, "dashed"],
    ]),
  ).toEqual([
    ["a", 65],
    ["a", 69],
  ]);
});

it("drops the dashed copy of a late trip that a rider board files under its own ID", () => {
  const row = (fields: Partial<ArrivalPrediction>): ArrivalPrediction => ({
    tripId: "41",
    routeId: "1S",
    directionId: 0,
    stopSequence: 1,
    predictedTime: 10 * 60_000,
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: false,
    ...fields,
  });
  const dashed = row({ isTimetabled: true });
  const live = row({
    tripId: "etaspot:12:1S:41",
    staticTripId: "41",
    predictedTime: 14 * 60_000,
    delaySeconds: 4 * 60,
    isRealtime: true,
  });

  expect([...timetabledCopies([dashed, live])]).toEqual([dashed]);
});
