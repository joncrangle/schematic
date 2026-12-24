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
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { toUpcomingClosures, type ServiceAlert } from "~/domain/serviceAlerts";
import { makeTestNetwork, makeTestProvider } from "../helpers/agency-fixtures";
import { makeAgencyAlert } from "../helpers/fixtures";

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

describe("Alerts badge", () => {
  const notice = (id: string, kind: ServiceAlert["kind"]): ServiceAlert => ({
    id,
    scope: "station",
    badges: [{ name: "Central" }],
    title: `Notice ${id}`,
    description: "",
    kind,
    severity: "normal",
    updatedAt: 1,
    updatedAtLabel: "Now",
  });

  it("counts what the list shows, and keeps the rider's filters while the sheet is closed", async () => {
    const [sheet, setSheet] = createSignal<"alerts" | null>(null);
    render(() => (
      <UserPreferencesProvider>
        <button onClick={() => setSheet(sheet() ? null : "alerts")}>Switch sheet</button>
        <BottomPillNav
          agencyId="sample"
          activeSheet={sheet()}
          freshness="live"
          onToggleSheet={() => {}}
          alerts={[
            notice("late", "delay"),
            notice("slow", "slow-service"),
            notice("lift", "accessibility"),
            notice("stairs", "accessibility"),
          ]}
        />
      </UserPreferencesProvider>
    ));
    const pill = (count: number) => screen.getByRole("button", { name: `Alerts ${count}` });
    const switchSheet = () => fireEvent.click(screen.getByRole("button", { name: "Switch sheet" }));
    expect(pill(1)).toBeDefined();

    await switchSheet();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: /^Accessibility/ }));
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(screen.getByRole("tab", { name: "Alerts 3" })).toBeDefined();

    await switchSheet();
    expect(pill(3)).toBeDefined();
    await switchSheet();
    expect(screen.getAllByRole("article")).toHaveLength(3);
  });

  it("shows no number for hidden notices alone, without reading as an all-clear", () => {
    render(() => (
      <UserPreferencesProvider>
        <BottomPillNav
          agencyId="sample"
          activeSheet={null}
          freshness="live"
          onToggleSheet={() => {}}
          alerts={[notice("lift", "accessibility")]}
        />
      </UserPreferencesProvider>
    ));
    const pill = screen.getByRole("button", { name: "Alerts" });
    expect(pill.querySelector(".bg-live")).toBeNull();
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
});
