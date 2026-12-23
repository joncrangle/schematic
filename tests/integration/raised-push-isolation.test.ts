import { makeRider, makeSuspension, openScheduler } from "../helpers/scheduler-harness";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert, SchematicStationId } from "~/agencies/types";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  FAST_ALERT_SOURCE_TYPES,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";

// Not at a quarter hour, where the slow cron shares the tick and no deferred send starts.
const BASE = Date.parse("2026-10-14T12:01:00Z");
const schematic = makeStationSchematic(["Elm Street"], "1");

const notice = (id: string, scope: AgencyAlert["scope"], lineId: string) =>
  makeSuspension(id, { scope, affectedLineIds: [lineId] });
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

describe("a rule-raised row, a trip row, a debt and a station row in one run", () => {
  /** Runs scheduled ticks over successive reads; returns each tick's pushes and ledger rows. */
  async function run(reads: readonly (readonly AgencyAlert[])[]) {
    let tick = 0;
    let sent: string[] = [];
    const { repository } = await openScheduler({
      agencies: ["alpha"],
      network: schematic,
      read: () => ({ alerts: reads[tick] ?? [] }),
      send: (subscription, payload) => {
        const kind = payload.title.startsWith("🚨") ? "push" : "clear";
        sent.push(`${subscription.id} ${kind} line ${payload.data!.lineId ?? "-"}`);
      },
      riders: [
        // Not line 1, where the station notice sits, so no usual push brings this rider that.
        makeRider("lines", {
          favouriteLines: ["2", "3", "4", "5"].map((lineId) => ({ agencyId: "alpha", lineId })),
        }),
        // Only a station push reaches this rider.
        makeRider("station", {
          favouriteStations: [{ agencyId: "alpha", stationName: "Elm Street" }],
        }),
      ],
    });
    vi.spyOn(Date, "now").mockImplementation(() => BASE + tick * 60_000);
    const sends: string[][] = [];
    const ledger: string[][] = [];
    for (; tick < reads.length; tick += 1) {
      await runEvaluationCycle({
        presenceTypes: FAST_ALERT_SOURCE_TYPES,
        onAggregate: "swallow+debug",
        scheduledTime: BASE + tick * 60_000,
      });
      sends.push(sent.splice(0));
      const rows = await Effect.runPromise(
        repository.getDeliveriesForSubscriptions("alpha", ["lines", "station"]),
      );
      ledger.push(
        rows
          .filter(({ status }) => status === "active_sent")
          .map(
            ({ subscriptionId, alertId, lineId }) =>
              `${subscriptionId} ${alertId.replace("\u001f", "~")} line ${lineId ?? "-"}`,
          )
          .sort(),
      );
    }
    return { sends, ledger };
  }

  const trips = (id: string, lineId: string) => notice(id, "trip", lineId);
  /** Severe only because a rule raised it. */
  const raised = (id: string, lineId: string): AgencyAlert => ({
    ...notice(id, "line", lineId),
    raisedFrom: "degraded",
  });

  it("sends and clears each kind apart, the rule-raised one last", async () => {
    // The closure moves from line 3 to line 4, which leaves line 3's all-clear owed as a debt.
    const { sends } = await run([
      [notice("closure", "line", "3"), trips("trips", "2"), raised("raise", "5"), lift],
      [notice("closure", "line", "4"), trips("trips", "2"), raised("raise", "5"), lift],
      [],
      [],
    ]);

    expect(sends[0]).toEqual([
      "lines push line 3",
      "lines push line 2",
      "lines push line 5",
      "station push line 1",
    ]);
    expect(sends[1]).toEqual(["lines push line 4"]);
    expect([...sends[2]!].sort()).toEqual([
      "lines clear line 2",
      "lines clear line 3",
      "lines clear line 4",
      "lines clear line 5",
      "station clear line 1",
    ]);
    // Ordinary row, then the debt, then the trip-only and rule-raised rows, in that order.
    const at = (push: string) => sends[2]!.indexOf(push);
    expect(at("lines clear line 4")).toBeLessThan(at("lines clear line 3"));
    expect(at("lines clear line 2")).toBeLessThan(at("lines clear line 5"));
    expect(at("lines clear line 3")).toBeLessThan(at("lines clear line 5"));
    expect(sends[3]).toEqual([]);
  });

  it("lets a trips-only notice end while a rule-raised one stays, and then it", async () => {
    const { sends } = await run([
      [trips("trips", "2"), raised("raise", "2")],
      [raised("raise", "2")],
      [],
      [],
    ]);

    expect(sends[1]).toEqual(["lines clear line 2"]);
    expect(sends[2]).toEqual(["lines clear line 2"]);
    expect(sends[3]).toEqual([]);
  });

  it("lets a rule-raised notice end while a trips-only one stays, and then it", async () => {
    // The trips-only row still stands, which neither holds the all-clear nor takes its turn.
    const { sends } = await run([
      [trips("trips", "2"), raised("raise", "2")],
      [trips("trips", "2")],
      [],
      [],
    ]);

    expect(sends[1]).toEqual(["lines clear line 2"]);
    expect(sends[2]).toEqual(["lines clear line 2"]);
    expect(sends[3]).toEqual([]);
  });

  it("neither pays, carries nor holds the others' rows on its own target", async () => {
    // Line 2 holds an ordinary closure that moves to line 3 and leaves a debt, a trips-only
    // row and a rule-raised row. Each ends alone, and each says so once.
    const { sends } = await run([
      [notice("closure", "line", "2"), trips("trips", "2"), raised("raise", "2")],
      [notice("closure", "line", "3"), trips("trips", "2"), raised("raise", "2")],
      [],
      [],
    ]);

    // One all-clear for each of the debt, the trip-only row and the rule-raised row.
    expect(sends[2]!.filter((push) => push === "lines clear line 2")).toHaveLength(3);
    expect(sends[2]!.filter((push) => push === "lines clear line 3")).toHaveLength(1);
    expect(sends[3]).toEqual([]);
  });

  it("creates no debt when a push replaces a rule-raised or trips-only row's notice ID", async () => {
    const { ledger } = await run([
      [raised("edit", "2"), trips("trip", "4")],
      // The same upstream IDs, now ordinary notices of lines 3 and 5.
      [notice("edit", "line", "3"), raised("edit", "2"), notice("trip", "line", "5")],
      [raised("edit", "2")],
      [],
    ]);

    expect(ledger).toEqual([
      ["lines raised:edit line 2", "lines trip line 4"],
      ["lines edit line 3", "lines raised:edit line 2", "lines trip line 5"],
      // The same upstream notice is still listed, so line 3 waits with it.
      ["lines edit line 3", "lines raised:edit line 2"],
      [],
    ]);
  });
});
