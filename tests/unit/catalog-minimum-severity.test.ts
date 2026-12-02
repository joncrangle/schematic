import { expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

const NOW = Date.parse("2026-03-03T12:00:00Z");

const EFFECTS = [
  undefined,
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "SIGNIFICANT_DELAYS",
  "DETOUR",
  "ADDITIONAL_SERVICE",
  "MODIFIED_SERVICE",
  "OTHER_EFFECT",
  "UNKNOWN_EFFECT",
  "STOP_MOVED",
  "NO_EFFECT",
  "ACCESSIBILITY_ISSUE",
];

const WORDING = [
  "Trains are not running between Quarry and Orchard",
  "Buses are running between Quarry and Orchard",
  "Neither platform at Orchard is being served",
  "Trains will finish operating at 9 PM",
  "Quarry Line service stops at 10 PM",
  "Trains will turn around at Orchard",
  "Orchard station evacuated",
  "Orchard boarding prohibited",
  "Service has resumed",
  "Boarding moves to another bay",
];

it("rates every wording severe for each module that declares that minimum", () => {
  const below = allProviders()
    .filter(({ manifest }) => manifest.alertInterpretation?.minimumSeverity === "severe")
    .flatMap(({ manifest, schematic }) =>
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: NOW },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: EFFECTS.flatMap((effect, index) =>
            WORDING.map((title, wording) => ({
              id: `notice-${index}-${wording}`,
              title,
              routeIds: [`route-${index}-${wording}`],
              startsAt: NOW - 1_000,
              updatedAt: NOW,
              effect,
            })),
          ),
        },
        {
          agencyId: manifest.id,
          manifest,
          now: NOW,
          schematic,
          stationIndex: schematic?.stationIndex,
        },
      )
        .alerts.filter(({ severity }) => severity !== "severe")
        .map(({ title }) => `${manifest.id}: ${title}`),
    );

  expect(below).toEqual([]);
});
