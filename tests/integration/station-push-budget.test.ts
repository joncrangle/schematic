import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert, SchematicStationId } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { incidentKeyForAlert } from "~/services/notifications/AlertEvaluatorService";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

const BASE = Date.parse("2026-10-14T12:00:00Z");
const schematic = makeStationSchematic(["Elm Street"], "1");

const suspension = makeSuspension("closure");
/** Closes the Elm Street card for riders who follow only the station, not the line. */
const lift = makeSuspension("lift", {
  title: "Elm Street elevator closed",
  copyStationScopes: [
    {
      station: { stationId: "elm-street" as SchematicStationId, stationName: "Elm Street" },
      routeIds: ["1"],
      equipmentTitle: true,
    },
  ],
});

const stationRiders = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    makeRider(`station-${String(index).padStart(2, "0")}`, {
      favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
    }),
  );
// The line notice names no station and the elevator notice is on the line, so a line rider
// is matched the usual way.
const lineRider = makeRider("zz-line", { favouriteLines: [{ agencyId: "beta", lineId: "1" }] });

describe("station-title pushes within a Workers query budget", () => {
  /** Runs scheduled ticks over fixed reads and returns every push each tick sent. */
  async function run(
    reads: (tick: number) => Readonly<Record<string, readonly AgencyAlert[]>>,
    subscribers: readonly PushSubscriptionRecord[],
    ticks: number,
    /** Station pushes already accepted, each owing an all-clear. */
    delivered: readonly string[] = [],
  ) {
    let tick = 0;
    let sent: string[] = [];
    const { repository } = await openScheduler({
      agencies: ["alpha", "beta"],
      network: schematic,
      read: (agencyId) => ({ alerts: reads(tick)[agencyId] ?? [] }),
      send: (subscription, payload) =>
        void sent.push(`${subscription.id} ${payload.data!.alertId}`),
      riders: subscribers,
    });
    for (const subscriptionId of delivered)
      await Effect.runPromise(
        repository.recordDelivery({
          id: `seed-${subscriptionId}`,
          agencyId: "alpha",
          alertId: "title:lift",
          incidentKey: `${incidentKeyForAlert("alpha", lift)}-title`,
          subscriptionId,
          lineId: "1",
          status: "active_sent",
          deliveredAt: BASE,
        }),
      );
    vi.spyOn(Date, "now").mockImplementation(() => BASE + tick * 60_000);
    const sends: string[][] = [];
    for (; tick < ticks; tick += 1) {
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
      });
      sends.push(sent.splice(0).sort());
    }
    return sends;
  }

  const lineSends = (sends: readonly string[][]) =>
    sends.map((tick) => tick.filter((push) => push.startsWith(lineRider.id)));

  it("pushes a later agency's suspension while an earlier one has station pushes pending", async () => {
    const sends = await run(
      () => ({ alpha: [lift], beta: [suspension] }),
      [...stationRiders(20), lineRider],
      6,
    );

    expect(lineSends(sends)[0]).toEqual(["zz-line closure"]);
    expect(new Set(sends.flat().filter((push) => push.endsWith(" lift"))).size).toBe(20);
  });

  it("pushes it while an earlier agency has station all-clears pending", async () => {
    const riders = stationRiders(20);

    const sends = await run(
      () => ({ alpha: [], beta: [suspension] }),
      [...riders, lineRider],
      6,
      riders.map(({ id }) => id),
    );

    expect(lineSends(sends)[0]).toEqual(["zz-line closure"]);
    expect(new Set(sends.flat().filter((push) => push.endsWith(" lift"))).size).toBe(20);
  });
});
