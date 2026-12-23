// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { flush } from "solid-js";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { StationServiceAlertsSummary } from "~/components/map/StationServiceAlertsSummary";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { DEFAULT_PREFERENCES } from "~/domain/preferences/UserPreferences";
import { I18nProvider } from "~/i18n/I18nContext";
import { en } from "~/i18n/en";

afterEach(cleanup);

const alerts = [
  {
    id: "south-1",
    kind: "slow-service" as const,
    severity: "degraded" as const,
    lifecycle: "active" as const,
    scope: "station" as const,
    affectedLineIds: ["1"],
    affectedStations: [{ stationId: "college", stationName: "College" }],
    title: "Line 1 Yonge-University: slower southbound from Wellesley to College",
    startsAt: 0,
    updatedAt: 10,
  },
  {
    id: "south-2",
    kind: "slow-service" as const,
    severity: "degraded" as const,
    lifecycle: "active" as const,
    scope: "station" as const,
    affectedLineIds: ["1"],
    affectedStations: [{ stationId: "college", stationName: "College" }],
    title: "Line 1 Yonge-University: slower southbound from College to TMU",
    startsAt: 0,
    updatedAt: 20,
  },
  {
    id: "north-1",
    kind: "slow-service" as const,
    severity: "degraded" as const,
    lifecycle: "active" as const,
    scope: "station" as const,
    affectedLineIds: ["1"],
    affectedStations: [{ stationId: "college", stationName: "College" }],
    title: "Line 1 Yonge-University: slower northbound from TMU to College",
    startsAt: 0,
    updatedAt: 30,
  },
];

describe("StationServiceAlertsSummary", () => {
  it("uses the catalog only for an operator-authored prefix", async () => {
    const grouped = alerts.slice(0, 2).map((alert, index) => ({
      ...alert,
      title: `${"Service: "}Advisory ${index + 1}`,
      description: "Service: Track work.",
    }));
    render(() => (
      <UserPreferencesProvider
        storage={{ load: async () => DEFAULT_PREFERENCES, save: async () => {} }}
      >
        <I18nProvider loadDictionary={async () => ({ ...en, Service: "Dienst" })}>
          <StationServiceAlertsSummary alerts={grouped} />
        </I18nProvider>
      </UserPreferencesProvider>
    ));

    expect(await screen.findByText("Service")).toBeDefined();
    screen.getByRole("button").click();
    flush();
    const detailTitles = ["Service: Advisory 1", "Service: Advisory 2"];
    for (const title of detailTitles) expect(screen.getByText(title)).toBeDefined();
    expect(screen.getAllByText("Service: Track work.")).toHaveLength(2);
  });

  it("collapses related station advisories and reveals their details on demand", () => {
    render(() => <StationServiceAlertsSummary alerts={alerts} />);

    expect(screen.getByText("Line 1 Yonge-University")).toBeDefined();
    expect(screen.getByText("3 advisories")).toBeDefined();
    expect(screen.getByText("[Both Directions]")).toBeDefined();
    expect(screen.queryByText(alerts[0]!.title)).toBeNull();

    screen.getByRole("button").click();
    flush();

    expect(screen.getByText("slower from Wellesley to College")).toBeDefined();
    expect(screen.getByText("slower from College to TMU")).toBeDefined();
    expect(screen.getByText("slower from TMU to College")).toBeDefined();
    expect(screen.queryByText(alerts[0]!.title)).toBeNull();
  });
});
