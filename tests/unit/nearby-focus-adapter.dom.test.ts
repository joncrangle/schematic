// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createNearbyFocusAdapter } from "~/components/nearby/nearbyFocus";

const flushFocusHandoff = () => new Promise<void>((resolve) => queueMicrotask(resolve));

afterEach(() => {
  document.body.innerHTML = "";
});

describe("createNearbyFocusAdapter", () => {
  it("returns focus to a visible targeted invoker", async () => {
    const invoker = document.createElement("button");
    document.body.append(invoker);
    const adapter = createNearbyFocusAdapter();

    adapter.captureTargetedInvoker(invoker);
    adapter.restoreFocusAfterTargetedExit("ttc:504");
    await flushFocusHandoff();

    expect(document.activeElement).toBe(invoker);
  });

  it("only uses the first actionable control for the current expanded route", async () => {
    const otherRouteAction = document.createElement("button");
    const closeControl = document.createElement("button");
    document.body.append(otherRouteAction, closeControl);
    const adapter = createNearbyFocusAdapter();

    adapter.registerFirstActionable("ttc:1", otherRouteAction);
    adapter.registerCloseControl(closeControl);
    adapter.restoreFocusAfterTargetedExit("ttc:504");
    await flushFocusHandoff();

    expect(document.activeElement).toBe(closeControl);
  });
});
