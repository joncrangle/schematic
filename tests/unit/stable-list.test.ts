import { describe, expect, it } from "vitest";
import { stableList } from "~/lib/stableList";

interface Row {
  id: string;
  meters: number;
}

const options = {
  getKey: (r: Row) => r.id,
  isEqual: (a: Row, b: Row) => a.meters === b.meters,
};

describe("stableList (identity-preserving reconciler for <For>)", () => {
  it("keeps the previous object for equal items and adopts the fresh payload for changed ones", () => {
    const tickA: Row[] = [
      { id: "52", meters: 120 },
      { id: "300", meters: 1400 },
    ];
    const first = stableList(tickA, new Map(), options);

    const tickB: Row[] = [
      { id: "52", meters: 120 },
      { id: "300", meters: 1450 },
    ];
    const second = stableList(tickB, first.byKey, options);

    expect(second.items[0]).toBe(first.items[0]);
    expect(second.items[1]).not.toBe(first.items[1]);
    expect(second.items[1]).toBe(tickB[1]);
  });
});
