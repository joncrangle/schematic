// @vitest-environment happy-dom
// Session transitions need Solid's client runtime; SSR does not execute flush callbacks.
import { describe, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { createShellSession } from "~/lib/shellSession";

describe("createShellSession", () => {
  it("keeps shell overlays mutually exclusive", () => {
    const session = createShellSession();

    session.openSheet("alerts");
    flush();
    expect(session.activeSheet()).toBe("alerts");
    expect(session.isSettingsOpen()).toBe(false);

    session.openSettings();
    flush();
    expect(session.activeSheet()).toBeNull();
    expect(session.isSettingsOpen()).toBe(true);
    session.closeSettings();
    flush();
    expect(session.isSettingsOpen()).toBe(false);

    session.openSettings();
    session.setNearbyOpen(true);
    flush();
    expect(session.isSettingsOpen()).toBe(false);
    expect(session.nearbyOpen()).toBe(true);

    session.openAgencyPicker();
    flush();
    expect(session.nearbyOpen()).toBe(false);
    expect(session.isAgencyPickerOpen()).toBe(true);
    session.closeAgencyPicker();
    flush();
    expect(session.isAgencyPickerOpen()).toBe(false);

    session.openSheet("upcoming");
    session.closeSheet();
    flush();
    expect(session.activeSheet()).toBeNull();
  });

  it("refreshes the nearest anchor only when the targeted route changes", () => {
    let anchor = { latitude: 1, longitude: 2, timestamp: 1 };
    const readAnchor = vi.fn(() => anchor);
    const session = createShellSession({ getNearestAnchorCoords: readAnchor });

    session.enterTargetedRoute({ agencyId: "ttc", routeId: "504", directionId: 0 });
    flush();
    anchor = { latitude: 3, longitude: 4, timestamp: 2 };
    session.enterTargetedRoute({ agencyId: "ttc", routeId: "1", directionId: 0 });
    flush();

    expect(session.targetedRoute()?.nearestAnchorCoords).toEqual(anchor);
    expect(readAnchor).toHaveBeenCalledTimes(2);
  });
});
