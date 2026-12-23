vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return {
    agencyCatalog: testAgencyCatalog.map((entry) => {
      if (entry.manifest.id === "regional") {
        return {
          ...entry,
          manifest: {
            ...entry.manifest,
            attribution: {
              name: "Regional Open Data",
              url: "https://regional.example.test/data",
              license: "Example Regional Licence",
            },
          },
        };
      }
      if (entry.manifest.id === "sample") {
        return {
          ...entry,
          manifest: {
            ...entry.manifest,
            attribution: {
              ...entry.manifest.attribution,
              translations: {
                fr: {
                  name: "Données Exemple",
                  url: "https://example.test/fr-data",
                  license: "Licence Exemple FR",
                },
              },
            },
          },
        };
      }
      return entry;
    }),
  };
});
// @vitest-environment happy-dom
import { describe, expect, it, afterEach, vi } from "vitest";
import { createSignal, flush } from "solid-js";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { BottomPillNav } from "~/components/BottomPillNav";
import { OpenDataAttribution } from "~/components/legal/OpenDataAttribution";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import type { SheetTab } from "~/lib/shellSession";
import { toUpcomingClosures, type ServiceAlert } from "~/domain/serviceAlerts";
import { makeTestNetwork, makeTestProvider } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";
import { firePointerDown } from "../helpers/dom-lifecycle-harness";

afterEach(cleanup);

describe("ServiceSheetModal upcoming notices", () => {
  it("lists the only upcoming notice when the schematic does not draw its route", () => {
    const { light } = makeTestProvider({}, makeTestNetwork());
    const closures = toUpcomingClosures(
      [
        makeAgencyAlert({
          lifecycle: "upcoming",
          kind: "upcoming",
          affectedRouteIds: ["36"],
          title: "Holiday reroute",
        }),
      ],
      light,
      { line: (id) => `Line ${id}` },
    );
    render(() => (
      <UserPreferencesProvider>
        <BottomPillNav
          agencyId="sample"
          activeSheet="upcoming"
          freshness="live"
          onToggleSheet={() => {}}
          upcomingClosures={closures}
        />
      </UserPreferencesProvider>
    ));
    expect(screen.getByRole("tab", { name: "Upcoming 1" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Holiday reroute" })).toBeDefined();
    expect(screen.getByText("36")).toBeDefined();
    expect(screen.queryByText("No upcoming closures")).toBeNull();
    expect(screen.queryByText("Affected section:")).toBeNull();
  });
});

describe("ServiceSheetModal notices hidden by filters", () => {
  const hiddenNotice = (id: string, kind: "slow-service" | "accessibility"): ServiceAlert => ({
    id,
    scope: "line",
    badges: [{ name: "Line A" }],
    title: `Notice ${id}`,
    description: "",
    kind,
    severity: "normal",
    updatedAt: 1,
    updatedAtLabel: "Now",
  });

  function renderAlerts(alerts: () => ServiceAlert[]) {
    render(() => (
      <UserPreferencesProvider>
        <BottomPillNav
          agencyId="sample"
          activeSheet="alerts"
          freshness="live"
          onToggleSheet={() => {}}
          alerts={alerts()}
        />
      </UserPreferencesProvider>
    ));
  }

  it("reveals every hidden bucket holding notices and clears only when none remain", async () => {
    const [alerts, setAlerts] = createSignal([
      hiddenNotice("slow", "slow-service"),
      hiddenNotice("lift", "accessibility"),
    ]);
    renderAlerts(alerts);
    expect(screen.getByText("2 notices hidden by filters")).toBeDefined();

    await fireEvent.click(screen.getByRole("button", { name: "Show hidden notices" }));
    expect(screen.getByRole("heading", { name: "Notice slow" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Notice lift" })).toBeDefined();

    setAlerts([]);
    flush();
    expect(screen.getByText("No alerts in selected filters")).toBeDefined();
    expect(screen.queryByRole("button", { name: /Show hidden notice/ })).toBeNull();
  });
});

describe("ServiceSheetModal Open Lifecycle (no-backdrop regression guards)", () => {
  it("keeps cached accessibility alerts reachable after a live-to-stale transition", async () => {
    const [freshness, setFreshness] = createSignal<"live" | "stale">("live");
    render(() => (
      <UserPreferencesProvider>
        <button onClick={() => setFreshness("stale")}>Lose live source</button>
        <BottomPillNav
          agencyId="sample"
          activeSheet="alerts"
          freshness={freshness()}
          onToggleSheet={() => {}}
          alerts={[
            {
              id: "lift",
              scope: "station",
              badges: [{ name: "Line A" }],
              title: "Central elevator outage",
              description: "Use the other entrance.",
              kind: "accessibility",
              severity: "normal",
              updatedAt: 1,
              updatedAtLabel: "Now",
            },
          ]}
        />
      </UserPreferencesProvider>
    ));
    await fireEvent.click(screen.getByRole("button", { name: "Lose live source" }));
    await fireEvent.click(screen.getByRole("button", { name: /Accessibility/ }));
    expect(screen.getByText("Central elevator outage")).toBeDefined();
  });

  it("warns instead of declaring an empty alerts panel clear when undefined", () => {
    render(() => (
      <UserPreferencesProvider>
        <BottomPillNav
          agencyId="sample"
          activeSheet={"alerts"}
          freshness={undefined}
          onToggleSheet={() => {}}
        />
      </UserPreferencesProvider>
    ));
    expect(screen.getByText("Live alerts unavailable")).toBeDefined();
    expect(screen.queryByText("No alerts in selected filters")).toBeNull();
    expect(screen.queryByText("No upcoming closures")).toBeNull();
  });

  const dialog = () => screen.queryByRole("dialog", { name: "Service information" });

  /**
   * Mirrors the app structure from src/routes/index.tsx: BottomPillNav owns
   * BOTH the sheet panel and the <nav> trigger container, so the harness
   * renders the nav component itself and records every onToggleSheet call.
   */
  function renderNavHarness() {
    const toggleCalls: (SheetTab | null)[] = [];

    const Harness = () => {
      const [activeSheet, setActiveSheet] = createSignal<SheetTab | null>(null);
      return (
        <>
          <header data-testid="app-header">
            <span>Schematic</span>
          </header>
          <main data-testid="app-main">
            <BottomPillNav
              agencyId="sample"
              activeSheet={activeSheet()}
              freshness="live"
              onToggleSheet={(tab) => {
                toggleCalls.push(tab);
                setActiveSheet(tab);
              }}
            />
          </main>
        </>
      );
    };

    // Mirrors the root layout: the provider wraps the outlet in
    // src/routes/__root.tsx, and AlertsPanel (inside the sheet) requires it.
    const { container } = render(() => (
      <UserPreferencesProvider>
        <Harness />
      </UserPreferencesProvider>
    ));
    return { container, toggleCalls };
  }

  async function openAlertsSheet() {
    await fireEvent.click(screen.getByRole("button", { name: "Alerts" }));
    // Solid 2 stages writes until the microtask queue drains: commit the open
    // (and the dialog's onSettled listener attach) before interacting.
    flush();
  }

  it("closes synchronously on outside pointerdown via onToggleSheet(null)", async () => {
    const { container, toggleCalls } = renderNavHarness();

    await openAlertsSheet();
    expect(dialog()).not.toBeNull();
    expect(toggleCalls).toEqual(["alerts"]);

    // Outside: an element that is neither the dialog panel nor a nav trigger.
    const outsideArea = document.createElement("div");
    outsideArea.setAttribute("data-testid", "outside-area");
    container.appendChild(outsideArea);
    firePointerDown(outsideArea);
    // The close write is staged: drain before asserting the dialog unmounted.
    flush();
    expect(dialog()).toBeNull();
    expect(toggleCalls).toEqual(["alerts", null]);
  });

  it("closes on Escape key press when open", async () => {
    const { toggleCalls } = renderNavHarness();

    await openAlertsSheet();
    expect(dialog()).not.toBeNull();
    expect(toggleCalls).toEqual(["alerts"]);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    // The close write is staged: drain before asserting the dialog unmounted.
    flush();
    expect(dialog()).toBeNull();
    expect(toggleCalls).toEqual(["alerts", null]);
  });
});

describe("OpenDataAttribution", () => {
  it("credits the manifest attribution source by name on the card variant", () => {
    const { container } = render(() => <OpenDataAttribution variant="card" />);

    expect(container.textContent).toContain("Sample Open Data");
  });
});
