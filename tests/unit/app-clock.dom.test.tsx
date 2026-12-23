// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { cleanup, render } from "@solidjs/testing-library";
import { useAppClock } from "~/lib/appClock";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useAppClock", () => {
  it("stops ticking while the page is hidden and resyncs when it returns", () => {
    vi.useFakeTimers();
    function Clock() {
      const now = useAppClock();
      return <output data-testid="clock">{String(now())}</output>;
    }
    const view = render(() => <Clock />);
    const visibility = vi.spyOn(document, "visibilityState", "get");

    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const frozen = view.getByTestId("clock").textContent;
    vi.advanceTimersByTime(30_000);
    flush();
    expect(view.getByTestId("clock").textContent).toBe(frozen);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    flush();
    expect(Number(view.getByTestId("clock").textContent)).toBe(Number(frozen) + 30_000);
    vi.advanceTimersByTime(1_000);
    flush();
    expect(Number(view.getByTestId("clock").textContent)).toBe(Number(frozen) + 31_000);

    visibility.mockRestore();
  });
});
