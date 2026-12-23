// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import { createKeyHandler, useEscapeKey } from "~/lib/keyboard";

describe("Keyboard Utilities (src/lib/keyboard.ts)", () => {
  describe("createKeyHandler", () => {
    it("calls onEscape callback on Escape key", () => {
      const onEnter = vi.fn();
      const onEscape = vi.fn();
      const handler = createKeyHandler({ onEnter, onEscape });

      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      handler(event);

      expect(onEscape).toHaveBeenCalledWith(event);
      expect(onEnter).not.toHaveBeenCalled();
    });

    it("ignores unrelated keys", () => {
      const onEnter = vi.fn();
      const onEscape = vi.fn();
      const handler = createKeyHandler({ onEnter, onEscape });

      const event = new KeyboardEvent("keydown", { key: "Tab" });
      handler(event);

      expect(onEnter).not.toHaveBeenCalled();
      expect(onEscape).not.toHaveBeenCalled();
    });
  });

  describe("useEscapeKey", () => {
    it("invokes callback when Escape is pressed while active", () => {
      const onEscape = vi.fn();

      createRoot((dispose) => {
        useEscapeKey(onEscape, true);

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        expect(onEscape).toHaveBeenCalledTimes(1);

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
        expect(onEscape).toHaveBeenCalledTimes(1);

        dispose();

        // After dispose, listener should be removed
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        expect(onEscape).toHaveBeenCalledTimes(1);
      });
    });
  });
});
