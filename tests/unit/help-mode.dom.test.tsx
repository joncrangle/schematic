// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { HelpMode } from "~/components/HelpMode";

vi.mock("~/agencies/agencyCatalog", async () => ({
  agencyCatalog: (await import("../helpers/agency-fixtures")).testAgencyCatalog,
}));

describe("help mode", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each(["button", "escape"])(
    "clears inert before restoring focus after %s dismissal",
    async (dismissal) => {
      render(() => (
        <main>
          <HelpMode ready={true} />
        </main>
      ));
      const done = await screen.findByRole("button", { name: "Got it" });
      const main = document.querySelector("main")!;
      const help = screen.getByRole("button", { name: "Help" });
      expect(main.inert).toBe(true);
      expect(document.activeElement).toBe(done);
      const focusStates: boolean[] = [];
      const focus = help.focus.bind(help);
      vi.spyOn(help, "focus").mockImplementation(() => {
        focusStates.push(main.inert);
        focus();
      });
      if (dismissal === "button") fireEvent.click(done);
      else fireEvent.keyDown(done, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(focusStates).toEqual([false]);
      expect(document.activeElement).toBe(help);
      const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
    },
  );

  it("points the network arrow at the dropdown at 393 px", async () => {
    const width = 178;
    const targetCenter = 240;

    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 393 });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.helpCard === "network" ? width : 0;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.demoTarget === "network") return new DOMRect(targetCenter - 40, 16, 80, 34);
      if (this.dataset.helpCard === "settings") return new DOMRect(205, 76, width, 100);
      if (this.dataset.helpCard === "network")
        return new DOMRect(parseFloat(this.style.left) || 12, 76, width, 100);
      return new DOMRect();
    });
    try {
      render(() => <HelpMode ready={true} />);
      await waitFor(() => {
        const card = document.querySelector<HTMLElement>('[data-help-card="network"]')!;
        const path = card.querySelector("svg path")!;
        const tip = Number(path.getAttribute("d")?.match(/L ([\d.]+) 0/)?.[1]);
        const arrowTip = 12 + tip;
        expect(arrowTip).toBeGreaterThan(targetCenter - 40);
        expect(arrowTip).toBeLessThan(targetCenter + 40);
        expect(card.style.left).toBe("");
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});
