import { describe, expect, it } from "vitest";
import { stationLabelLeaderStart } from "~/core/map/interchange-geometry";

describe("station label leaders", () => {
  it("starts at the visible marker edge for 100,140", () => {
    const { x, y, ...station } = {
      isInterchange: true,
      lines: ["a", "b"],
      labelX: 100,
      labelY: 140,
      x: 100,
      y: 110.7,
    };

    const start = stationLabelLeaderStart({ ...station, x: 100, y: 100 });
    expect(start?.x).toBeCloseTo(x, 4);
    expect(start?.y).toBeCloseTo(y, 4);
  });
});
