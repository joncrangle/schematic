import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { agencyCatalog } from "~/agencies/agencyCatalog";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { decodeCurrentAdvisoryAccordion } from "~/infrastructure/realtime/currentAdvisoryAccordionParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { concatBuffers, encodeFeed, encodeMessage, encodeString } from "../helpers/gtfs-rt-binary";

// The parser rates nothing itself, so each source's manifest must.
const sources = agencyCatalog.flatMap(({ manifest }) =>
  (manifest.alerts ?? []).flatMap((source) =>
    source.type === "web" && source.parser === "current-advisory-accordion"
      ? [{ manifest, source }]
      : [],
  ),
);
const feedSources = sources.flatMap(({ manifest }) =>
  (manifest.alerts ?? []).flatMap((source) =>
    source.type === "gtfs-rt" ? [{ manifest, source }] : [],
  ),
);
const now = Date.UTC(2026, 10, 29);

const pageAlerts = (title: string) =>
  sources.flatMap(({ manifest, source }) => {
    const html = `<html><body><div class="accordion"><h2 class="widget-title">Sample Advisories</h2><div class="card"><div class="card-header"><button> </button></div><div class="card-body"><h3>${title}</h3></div></div></div></body></html>`;
    const feed = decodeCurrentAdvisoryAccordion(html, source.url, now);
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

// A FeedMessage holding one alert that states a header and no effect field.
const effectlessFeed = (title: string) => {
  const header = encodeMessage(10, encodeMessage(1, encodeString(1, title)));
  return encodeFeed(now / 1000, [
    encodeMessage(2, concatBuffers(encodeString(1, "sample"), encodeMessage(5, header))),
  ]);
};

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
    "Buses aren't running",
    "Buses aren’t running",
    "The 5 pm bus isn't operating",
    "The 5 pm bus isn’t operating",
    "The 5 pm bus didn't run",
    "The 5 pm bus didn’t run",
    "Route 5 is not in operation",
    "Buses will not be stopping at Pier Street",
    "Buses won't be serving Pier Street",
    "Buses won’t be serving Pier Street",
    "Buses can't serve Pier Street",
    "Buses can’t serve Pier Street",
    "Buses are not able to serve Pier Street",
    "Buses are unable to service Pier Street",
    "We are unable to operate the 5 pm trip",
    "The bus no longer stops at Pier Street",
    "Two trips have been removed",
    "The 5 pm trip has been dropped",
    "The Pier Street stop has been removed",
    "The Pier Street stop has been eliminated",
    "The Pier Street stop is unavailable",
    "Service unavailable on Pier Street",
    "The Pier Street bay is out of use",
    "Trips not covered today",
    "Service interrupted on Pier Street",
    "Service paused on Pier Street",
    "The line is shut down",
    "The 5 pm trip terminates early",
    "Service ending early today",
    "The 5 pm bus won't depart",
    "The 5 pm bus won’t depart",
    "The 5 pm bus did not depart",
    "We are discontinuing the 5 pm trip",
    "Notice of trip cancelation",
    "Buses aren't serving Pier Street",
    "Buses aren’t serving Pier Street",
    "Buses aren't stopping Pier Street",
    "Buses aren’t stopping Pier Street",
    "The 5 pm bus isn't serving Pier Street",
    "The 5 pm bus isn’t serving Pier Street",
    "The 5 pm bus isn't stopping Pier Street",
    "The 5 pm bus isn’t stopping Pier Street",
    "Buses do not stop at Pier Street",
    "The bus does not stop at Pier Street",
    "The bus doesn't stop at Pier Street",
    "Buses don't serve Pier Street",
    "The bus doesn't serve Pier Street",
    "Buses can't stop at Pier Street",
    "The 5 pm trip didn't operate",
    "The 5 pm trip wasn't operated",
    "The bus doesn’t stop at Pier Street",
    "Buses don’t serve Pier Street",
    "The bus doesn’t serve Pier Street",
    "Buses can’t stop at Pier Street",
    "The 5 pm trip didn’t operate",
    "The 5 pm trip wasn’t operated",
    "No stopping at Pier Street",
    "Buses cannot stop at Pier Street",
    "Buses are unable to stop at Pier Street",
    "We are not able to operate the 5 pm trip",
    "The 5 pm trip has been removed",
    "Two trips were removed",
    "Two trips will be removed",
    "Two trips are being dropped",
    "Pier Street stop temporarily removed",
    "Pier Street stop temporarily eliminated",
    "Pier Street stop temporarily unavailable",
    "The line shuts down at 5 pm",
    "The line is shutting down",
    "Notice of service shutdown",
    "Route eliminated",
    "Buses are no longer running on Pier Street",
    "Buses cannot be serving Pier Street",
    "The bus hasn’t stopped at Pier Street",
    "Buses are unable to run on Pier Street",
  ])("rates feed service loss severe: %s", (title) => {
    const alerts = [
      ...feedAlerts(title, "UNKNOWN_EFFECT"),
      ...feedAlerts(title, "OTHER_EFFECT"),
      ...feedAlerts(title, "REDUCED_SERVICE"),
      ...feedAlerts(title, "NO_EFFECT"),
    ];
    expect(alerts.map((alert) => alert.severity)).toEqual(alerts.map(() => "severe"));
    expect(alerts).toHaveLength(sources.length * 4);
  });

  it.each(["Pier Street bus stop moved", "New shelter at the Pier Street bus stop"])(
    "does not read a bus stop as lost service: %s",
    (title) => {
      const alerts = feedAlerts(title, "UNKNOWN_EFFECT");
      expect(alerts.map((alert) => alert.severity)).toEqual(sources.map(() => "degraded"));
    },
  );

  it.each([
    "Route 101 stop temporarily relocated",
    "Stops on Route 999 are closed",
    "Buses will travel via Oak Street instead",
    "Jan. 10, 2020 detour has ended and service has resumed",
    "Effective May 3, 2031: Pier Street notice",
  ])("rates every page notice severe, systemwide and active: %s", (title) => {
    expect(
      pageAlerts(title).map(({ scope, severity, lifecycle }) => ({ scope, severity, lifecycle })),
    ).toEqual(sources.map(() => ({ scope: "network", severity: "severe", lifecycle: "active" })));
  });

  it.each(["UNKNOWN_EFFECT", "NO_EFFECT"])("reads a bland %s alert at least degraded", (effect) => {
    const alerts = feedAlerts("Pier Street notice", effect);
    expect(alerts.map((alert) => alert.severity)).toEqual(sources.map(() => "degraded"));
  });

  it.each([
    { title: "Buses aren't running", severity: "severe" },
    { title: "Pier Street notice", severity: "degraded" },
  ])("rates a feed alert with no effect $severity: $title", async ({ title, severity }) => {
    const snapshots = await Promise.all(
      feedSources.map(({ manifest, source }) =>
        Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: "sample",
            manifest,
            sources: [source],
            timeZone: manifest.timezone,
            fetch: (async () =>
              new Response(Uint8Array.from(effectlessFeed(title)))) as typeof fetch,
            now: () => now,
          }),
        ),
      ),
    );
    expect(snapshots.flatMap(({ alerts }) => alerts.map((alert) => alert.severity))).toEqual(
      feedSources.map(() => severity),
    );
  });
});
