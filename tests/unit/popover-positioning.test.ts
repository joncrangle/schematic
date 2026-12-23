import { describe, expect, it } from "vitest";
import { calculatePopoverPosition } from "../../src/components/map/popovers/popoverPosition";

describe("Popover Positioning & Screen Bounding Box Clamping", () => {
  const defaultPopoverSize = { width: 280, height: 200 };
  const padding = 12;

  it("should handle unmeasured container dimensions gracefully with fallback", () => {
    const zeroContainer = { width: 0, height: 0 };
    const anchor = { x: 100, y: 150 };
    const pos = calculatePopoverPosition(anchor, defaultPopoverSize, zeroContainer, {
      topOffset: 8,
      padding,
    });

    expect(pos.x).toBe(anchor.x - defaultPopoverSize.width / 2);
    expect(pos.y).toBe(anchor.y - 8 - defaultPopoverSize.height);
    expect(pos.placement).toBe("top");
  });
});
