// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { AlertsPanel } from "~/components/AlertsPanel";
import { UpcomingPanel } from "~/components/UpcomingPanel";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { createMemoryPreferencesStorage } from "~/infrastructure/storage/PreferencesStorage";
import { toServiceAlerts, toUpcomingClosures } from "~/domain/serviceAlerts";
import type { AgencyAlert } from "~/agencies/types";
import { makeStationSchematic, makeTestProvider } from "../helpers/agency-fixtures";

afterEach(cleanup);

const schematic = makeStationSchematic(["Hub", "Market"], "1");
const naming = makeTestProvider({
  alertInterpretation: { lineIds: ["1"], routeLineMap: { "501": "1" } },
  routeShortNames: { "70": "70X" },
}).manifest;
const notice = (overrides: Partial<AgencyAlert>): AgencyAlert => ({
  id: "notice",
  kind: "delay",
  severity: "degraded",
  lifecycle: "active",
  scope: "line",
  title: "Detour",
  startsAt: 0,
  updatedAt: 0,
  ...overrides,
});
const covering = {
  affectedLineIds: ["1"],
  affectedRouteIds: ["501", "70", "80", "90"],
};

describe.each([
  {
    card: "an active alert",
    renderCard: (overrides: Partial<AgencyAlert>) =>
      render(() => (
        <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
          <AlertsPanel
            agencyId="sample"
            alerts={toServiceAlerts([notice(overrides)], schematic, { routeNaming: naming })}
          />
        </UserPreferencesProvider>
      )),
  },
  {
    card: "an upcoming closure",
    renderCard: (overrides: Partial<AgencyAlert>) =>
      render(() => (
        <UserPreferencesProvider storage={createMemoryPreferencesStorage()}>
          <UpcomingPanel
            agencyId="sample"
            closures={toUpcomingClosures(
              [notice({ ...overrides, lifecycle: "upcoming", kind: "upcoming" })],
              schematic,
              { routeNaming: naming },
            )}
          />
        </UserPreferencesProvider>
      )),
  },
])("route badges on $card", ({ renderCard }) => {
  it("lists every line and route the notice covers, once each", () => {
    renderCard(covering);

    for (const name of ["Line 1", "70X", "80", "90"]) expect(screen.getByText(name)).toBeDefined();
    // The folded route is already covered by its line's badge.
    expect(screen.queryByText("501")).toBeNull();
    expect(screen.getAllByText("Line 1")).toHaveLength(1);
  });

  it("lists every route of a notice covering no drawn line", () => {
    renderCard({ scope: "route", affectedRouteIds: ["70", "80", "90"] });

    for (const name of ["70X", "80", "90"]) expect(screen.getByText(name)).toBeDefined();
  });
});
