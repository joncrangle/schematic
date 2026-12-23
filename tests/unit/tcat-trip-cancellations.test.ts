import { Effect } from "effect";
import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { allProviders } from "~/agencies/registry";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import { normalizeInfoPointPublicMessages } from "~/infrastructure/realtime/infoPointPublicMessages";

const NOW = Date.parse("2026-12-22T20:00:00Z");
const HOLIDAYS =
  "No service Christmas Day or New Year's Day.  Service ends early both eves @6pm.  See specifics: https://tcatbus.com/no-service-christmas-day-or-new-years-day/";
const manifest = allProviders().find(({ manifest: { id } }) => id === "tcat")!.manifest;

it.each([
  ["Route 17 departing TCAT at 6:58 will not be running.", "delay"],
  ["Route 30 departing Green Street at 11:30 is not running.", "delay"],
  ["Following Route 10s are not running from Tioga Street: 7:12, 7:36, 8:00.", "delay"],
  ["Route 17 will not be running.", "suspension"],
  ["Route 17 will not run today. Route 30 at 11:30 is not running.", "suspension"],
  ["No service Christmas Day or New Year's Day.", "suspension"],
])("reads TCAT's %j as %s", (title, kind) => {
  const snapshot = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        { id: "notice", title, startsAt: NOW - 1_000, updatedAt: NOW, effect: "UNKNOWN_EFFECT" },
      ],
    },
    { agencyId: manifest.id, manifest, now: NOW },
  );

  expect(snapshot.alerts.filter(({ id }) => id === "notice").map((alert) => alert.kind)).toEqual([
    kind,
  ]);
});

it.each([
  ["2026-12-24T20:00:00Z", ["degraded"]],
  ["2026-12-25T20:00:00Z", ["degraded", "severe"]],
  ["2026-12-27T20:00:00Z", ["degraded"]],
  ["2027-01-01T20:00:00Z", ["degraded", "severe"]],
])("suspends TCAT only on its closed days, at %s", async (time, severities) => {
  const now = Date.parse(time);
  // The feed cuts its headline off at 100 characters.
  const message = {
    MessageId: 7930,
    Header: HOLIDAYS.slice(0, HOLIDAYS.indexOf("s://")),
    Message: HOLIDAYS,
    Effect: 8,
    Published: true,
    Routes: [],
    MessageTranslations: [],
    DaysOfWeek: 127,
    FromDate: "/Date(1797829200000-0500)/",
    ToDate: "/Date(1798779600000-0500)/",
    FromTime: "/Date(1797829200000-0500)/",
    ToTime: "/Date(1797915599000-0500)/",
  };
  const notices = normalizeInfoPointPublicMessages([message], {
    timeZone: "America/New_York",
    routeIds: new Set(),
  });
  const feed = await Effect.runPromise(
    decodeGenericJsonAlertFeed(notices.alerts, now, { language: "en", sourceScope: "tcat" }),
  );
  const snapshot = interpretSnapshot(feed, { agencyId: manifest.id, manifest, now });

  const active = snapshot.alerts.filter(({ lifecycle }) => lifecycle === "active");
  expect(active.map(({ severity }) => severity).sort()).toEqual(severities);
});
