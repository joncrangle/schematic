import { expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

const NOW = Date.parse("2026-03-03T12:00:00Z");
/** Long enough that a pattern which can split one phrase two ways takes minutes. */
const REPEATS = 30;
/** CPU time, so a busy machine can't fail it. Matching linear text takes milliseconds. */
const BUDGET_MS = 2_000;
/** The whole catalog takes minutes on a busy machine; the per-agency budget is the check. */
const CATALOG_TIMEOUT_MS = 480_000;

const ADVERSARIAL = [
  ["fixed route", "fixed rte.", "fixed routes", "route", "rte", "bus", "trip", "service"].map(
    (phrase) => `no ${`${phrase} `.repeat(REPEATS)}!`,
  ),
  ["no", "route", "service", "cancelled", "not running"].map(
    (word) => `${`${word} `.repeat(500)}!`,
  ),
].flat();

it(
  "reads long repetitive notices in bounded time under every declared text pattern",
  () => {
    const slowest = allProviders().flatMap(({ manifest, schematic }) => {
      const started = process.threadCpuUsage();
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: NOW },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: ADVERSARIAL.map((title, index) => ({
            id: `notice-${index}`,
            title,
            description: title,
            routeIds: ["route-1"],
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          })),
        },
        {
          agencyId: manifest.id,
          manifest,
          now: NOW,
          schematic,
          stationIndex: schematic?.stationIndex,
        },
      );
      const { user, system } = process.threadCpuUsage(started);
      const elapsed = (user + system) / 1_000;
      return elapsed > BUDGET_MS ? [`${manifest.id}: ${Math.round(elapsed)}ms`] : [];
    });

    expect(slowest).toEqual([]);
  },
  CATALOG_TIMEOUT_MS,
);
