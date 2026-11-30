import { describe, expect, it } from "vitest";
import { agencyCatalog } from "~/agencies/agencyCatalog";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";

// The parser publishes no effect of its own, so each source's manifest must rate its wording.
const sources = agencyCatalog.flatMap(({ manifest }) =>
  (manifest.alerts ?? []).flatMap((source) =>
    source.type === "web" && source.parser === "current-advisory-accordion"
      ? [{ manifest, source }]
      : [],
  ),
);
const now = Date.UTC(2026, 10, 29);

const pageAlerts = (title: string) =>
  sources.flatMap(({ manifest, source }) => {
    const html = `<html><body><div class="accordion"><h2 class="widget-title">Sample Advisories</h2><div class="card"><div class="card-header"><button> </button></div><div class="card-body"><h3>${title}</h3></div></div></div></body></html>`;
    const feed = decodeCurrentAdvisoryAccordion(
      html,
      source.url,
      now,
      manifest.timezone,
      source.maxAgeMinutes,
      source.routeNames,
    );
    return interpretSnapshot(feed, { agencyId: "sample", manifest, now }).alerts;
  });

const feedAlerts = (title: string, effect: string) =>
  sources.flatMap(
    ({ manifest }) =>
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [{ id: "sample", title, effect, startsAt: 0, updatedAt: now }],
        },
        { agencyId: "sample", manifest, now },
      ).alerts,
  );

describe.skipIf(!sources.length)("advisory accordion source rating", () => {
  it.each([
    "Stop closure at Pier Street",
    "Bay closures this week",
    "We close the Pier Street stop",
    "The Pier Street stop closes Monday",
    "Closing the Pier Street stop",
    "Buses skip Pier Street",
    "The bus skips Pier Street",
    "The 5 pm trip will be skipped",
    "Skipping Pier Street today",
    "You may miss this trip",
    "The bus misses Pier Street",
    "The 5 pm trip was missed",
    "The 5 pm trip is missing",
    "Buses will not be servicing Pier Street",
    "Pier Street will not be serviced",
    "Buses are unable to serve Pier Street",
    "Buses cannot serve Pier Street",
    "No longer serving Pier Street",
    "Buses are not stopping at Pier Street",
    "Buses will not stop at Pier Street",
    "The 5 pm trip was not operated",
    "The 5 pm trip will not be completed",
    "5 pm trip dropped",
    "5 pm trip removed",
    "Pier Street stop removed",
    "Pier Street stop eliminated",
    "Pier Street stop unavailable",
    "The 5 pm bus won't be running",
    "The 5 pm bus isn’t running",
    "Service halted on Pier Street",
    "Service stopped on Pier Street",
    "The 5 pm trip ends early",
    "The 5 pm trip terminated early",
    "The 5 pm trip will not depart",
  ])("rates service loss severe on both paths: %s", (title) => {
    const alerts = [
      ...pageAlerts(title),
      ...feedAlerts(title, "UNKNOWN_EFFECT"),
      ...feedAlerts(title, "OTHER_EFFECT"),
      ...feedAlerts(title, "REDUCED_SERVICE"),
    ];
    expect(alerts.map((alert) => alert.severity)).toEqual(alerts.map(() => "severe"));
    expect(alerts).toHaveLength(sources.length * 4);
  });

  it.each([
    "Route 101 stop temporarily relocated",
    "The 5 pm trip will be skipped",
    "Buses are unable to serve Pier Street",
    "Buses will travel via Oak Street instead",
    "Pier Street notice",
  ])("never reads a page notice as normal: %s", (title) => {
    const alerts = pageAlerts(title);
    expect(alerts.filter((alert) => alert.severity === "normal")).toEqual([]);
    expect(alerts).toHaveLength(sources.length);
  });

  it("widens a closure naming a road outside the route catalog", () => {
    const alerts = pageAlerts("Stops on Route 999 are closed");
    expect(alerts.map(({ scope, severity }) => ({ scope, severity }))).toEqual(
      sources.map(() => ({ scope: "network", severity: "severe" })),
    );
  });
});
