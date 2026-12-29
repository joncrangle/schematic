import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

const now = Date.parse("2026-12-30T17:00:00Z");
const interpret = (description: string, effect = "UNKNOWN_EFFECT") => {
  const { alerts } = interpretSnapshot(
    {
      header: { version: "test", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        // The feed cuts its title short of the text below it.
        {
          id: "a",
          title: description.slice(0, 100),
          description,
          effect,
          routeIds: ["340"],
          startsAt: 0,
          updatedAt: now,
        },
      ],
    },
    {
      agencyId: "fictional",
      now,
      manifest: {
        name: "Elm Transit",
        timezone: "America/Denver",
        alertInterpretation: {
          rules: [
            {
              priority: 200,
              raisesOnly: true,
              match: { textPatterns: ["\\b(?:suspended|cancell?ed|not run)\\b"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      schematic: { stations: [], lines: [] },
    },
  );
  return alerts.map(({ severity, kind, affectedRouteIds }) =>
    [severity, kind, affectedRouteIds].join(" "),
  );
};

describe("a loss of the trips a notice names", () => {
  it.each([
    "340 Elm line Green trips 2N & 2S has been suspended. Route will resume at 8:45am 4N trip at 8:45am.",
    "Trips 1N,1S on the 340 Elm route have been cancelled due to a bus switch.  The 2N,2S will run on-time.",
    "340 Elm AM trips 1W, 2W, 1E, 2E are temporarily suspended on Wed. Dec. 30. Elm PM will run as scheduled. Call for more information.",
  ])("is no stop of its route: %s", (notice) => {
    expect(interpret(notice)).toEqual(["degraded delay 340"]);
  });

  it.each([
    "340 Elm trips 1W, 2W, 1E, 2E are suspended.",
    "340 Elm trips 1W, 2W, 1E, 2E are suspended. Route 341 will run as scheduled.",
    "340 Elm line and trips 2N & 2S have been suspended.",
    "340 Elm trips 2N & 2S are suspended. Route will resume Monday.",
    "340 Elm trips 2N & 2S are suspended. No service after 6 PM.",
    "340 Elm trips 2N & 2S are suspended, as is Route 341.",
    "340 Elm trips are suspended.",
  ])("stays severe where more may be lost: %s", (notice) => {
    expect(interpret(notice)).toEqual(["severe suspension 340"]);
  });

  it("stays severe where the feed's own effect says service has stopped", () => {
    expect(interpret("340 Elm trips 2N & 2S are suspended.", "NO_SERVICE")).toEqual([
      "severe suspension 340",
    ]);
  });
});
