import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { allProviders } from "~/agencies/registry";

const NOW = Date.parse("2026-12-22T20:00:00Z");

it.each([
  ["The following 440 trips are currently not running due to service modifications.", "delay"],
  ["Route 440 is currently not running.", "suspension"],
  ["The following 440 trips are currently not running. Route 440 will not operate.", "suspension"],
])("reads MVTA's %j as %s", (description, kind) => {
  const manifest = allProviders().find(({ manifest: { id } }) => id === "mvta")!.manifest;
  const snapshot = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "notice",
          title: "440 Riders",
          description,
          routeIds: ["440"],
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "UNKNOWN_EFFECT",
        },
      ],
    },
    { agencyId: manifest.id, manifest, now: NOW },
  );

  expect(snapshot.alerts.map((alert) => alert.kind)).toEqual([kind]);
});
