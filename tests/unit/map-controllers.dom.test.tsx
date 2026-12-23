// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, cleanup } from "@solidjs/testing-library";
import { flush } from "solid-js";
import { createSelectionController } from "~/components/map/controllers/SelectionController";
import type { Point } from "~/core/map";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function run<T>(body: () => T): T {
  let out: T;
  render(() => {
    out = body();
    return null;
  });
  return out!;
}

describe("SelectionController", () => {
  const controllerInput = (options?: { dragged?: boolean; mapPoint?: Point | null }) => ({
    hasMovedDistance: () => options?.dragged ?? false,
    camera: () => ({ width: 1200, height: 800, zoom: 1, pan: { x: 0, y: 0 } }),
    transformContainerPointToMap: () => options?.mapPoint ?? null,
    containerRect: () => ({ left: 0, top: 0 }),
  });

  it("toggleStation selects a station and moves focus to the popover", async () => {
    await run(async () => {
      const selection = createSelectionController(controllerInput());
      const popover = document.createElement("div");
      const focusPopover = vi.spyOn(popover, "focus");
      selection.setPopoverElement(popover);

      selection.toggleStation("museum");
      // Solid 2 stages writes: commit before asserting accessors, and before
      // the queued focus microtask reads the committed popover element.
      flush();

      expect(selection.selectedStationId()).toBe("museum");
      await Promise.resolve();
      expect(focusPopover).toHaveBeenCalled();
      expect(selection.selectedSegmentId()).toBeNull();
    });
  });

  it("station and segment selection are mutually exclusive", () => {
    run(() => {
      const selection = createSelectionController(controllerInput({ mapPoint: { x: 3, y: 4 } }));

      selection.toggleSegment("seg-1", { clientX: 3, clientY: 4 });
      flush();
      expect(selection.selectedSegmentId()).toBe("seg-1");
      expect(selection.segmentClickMapPoint()).toEqual({ x: 3, y: 4 });

      selection.toggleStation("museum");
      flush();
      expect(selection.selectedStationId()).toBe("museum");
      expect(selection.selectedSegmentId()).toBeNull();
      expect(selection.segmentClickMapPoint()).toBeNull();
    });
  });
});
