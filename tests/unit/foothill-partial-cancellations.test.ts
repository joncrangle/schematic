import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { allProviders } from "~/agencies/registry";

const NOW = Date.parse("2026-12-22T20:00:00Z");

it.each([
  ["Expect delays as some scheduled trips for Lines 194 and 281 will not run today.", "delay"],
  ["Some trips on Lines 194, 281, and 480 will not operate.", "delay"],
  ["Line 194 will not run.", "suspension"],
  ["Some trips on Line 194 will not run. Line 281 will not run today.", "suspension"],
  ["Some trips for Line 194 will run late and Line 281 will not operate.", "suspension"],
  ["Some trips for Line 194 will not run and all Line 281 service is suspended.", "suspension"],
])("reads Foothill's %j as %s", (description, kind) => {
  const manifest = allProviders().find(
    ({ manifest: { id } }) => id === "foothill-transit",
  )!.manifest;
  const snapshot = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "notice",
          title: "12/22 - Service Delays",
          description,
          routeIds: ["194", "281"],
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
