import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { allProviders } from "~/agencies/registry";

const NOW = Date.parse("2026-12-22T20:00:00Z");

it.each([
  ["Route 17 departing TCAT at 6:58 will not be running.", "delay"],
  ["Route 30 departing Green Street at 11:30 is not running.", "delay"],
  ["Following Route 10s are not running from Tioga Street: 7:12, 7:36, 8:00.", "delay"],
  ["Route 17 will not be running.", "suspension"],
  ["Route 17 will not run today. Route 30 at 11:30 is not running.", "suspension"],
  ["No service Christmas Day or New Year's Day.", "suspension"],
])("reads TCAT's %j as %s", (title, kind) => {
  const manifest = allProviders().find(({ manifest: { id } }) => id === "tcat")!.manifest;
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

  expect(snapshot.alerts.map((alert) => alert.kind)).toEqual([kind]);
});
