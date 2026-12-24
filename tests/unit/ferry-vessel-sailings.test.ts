import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  decodeCancellations,
  resolveSailings,
  type Vessel,
} from "~/infrastructure/realtime/ferrySailings/vesselSailingsDecoder";
import { createVesselSailingsStationsSource } from "~/infrastructure/realtime/ferrySailings/vesselSailingsSource";

const timeZone = "America/Los_Angeles";
const at = (clock: string) => Date.parse(`2026-12-24T${clock}:00-08:00`);
const wire = (epoch: number) => `/Date(${epoch}-0800)/`;
const sailing = { from: "7", to: "3", time: at("10:00"), vesselId: 1 };
const boat = (fields: Partial<Vessel>): Vessel => ({
  id: 1,
  inService: true,
  atDock: false,
  latitude: 47.6,
  longitude: -122.4,
  routes: [],
  timestamp: at("10:05"),
  ...fields,
});
const loading = { from: "7", to: "3", scheduledDeparture: at("10:00") };
const inbound = {
  from: "3",
  to: "7",
  scheduledDeparture: at("09:10"),
  leftDock: at("09:25"),
};
const state = (vessels: readonly Vessel[], now = at("10:05")) =>
  resolveSailings([sailing], [], vessels, now).map((row) => ({
    state: row.state,
    notBefore: row.notBefore,
  }));

describe("ferry vessel sailings", () => {
  it("drops a sailing once its boat has left, however early", () => {
    expect(state([boat({ ...loading, leftDock: at("09:59") })], at("09:59"))).toEqual([]);
  });

  it("keeps a boat still loading after its time", () => {
    expect(state([boat({ ...loading, atDock: true })])).toEqual([{ state: "at-dock" }]);
  });

  it("uses the inbound boat's estimate only when it lands after the scheduled time", () => {
    expect(state([boat({ ...inbound, eta: at("10:08") })])).toEqual([
      { state: "boat-late", notBefore: at("10:08") },
    ]);
    expect(
      state([boat({ ...inbound, eta: at("09:50"), timestamp: at("09:40") })], at("09:40")),
    ).toEqual([{}]);
  });

  it("never lets a sailing vanish at its time when no boat accounts for it", () => {
    expect(state([])).toEqual([{ state: "unconfirmed" }]);
    expect(state([boat({ ...loading, atDock: true, timestamp: at("09:30") })])).toEqual([
      { state: "unconfirmed" },
    ]);
  });

  it("reads cancelled departures from the time adjustments, on their own day only", () => {
    const adjustment = (fields: object) => ({
      JourneyID: 5,
      TerminalID: 7,
      // The publisher puts the clock time on a placeholder date.
      TimeToAdj: wire(Date.parse("1899-12-30T10:00:00-08:00")),
      AdjDateFrom: wire(at("00:00")),
      AdjDateThru: wire(at("00:00")),
      AdjType: 2,
      DepArrIndicator: 1,
      ...fields,
    });
    const body = [adjustment({}), adjustment({ AdjType: 1, TerminalID: 3 })];
    const cancelled = decodeCancellations(body, "2026-12-24", timeZone, ["7", "3"]);
    expect(cancelled).toEqual([{ from: "7", to: "3", time: at("10:00") }]);
    expect(decodeCancellations(body, "2026-12-25", timeZone, ["7", "3"])).toEqual([]);
    expect(resolveSailings([], cancelled, [], at("09:00"))).toEqual([
      { from: "7", to: "3", time: at("10:00"), state: "cancelled" },
    ]);
    // Added back at the same time on another boat.
    expect(resolveSailings([sailing], cancelled, [], at("09:00"))).toEqual([
      { from: "7", to: "3", time: at("10:00") },
    ]);
  });

  it("keeps the access code out of a failed read", async () => {
    const source = createVesselSailingsStationsSource({
      agencyId: "fixture-vessel-sailings",
      feed: {
        kind: "ferry_vessel_sailings",
        url: "https://example.test/{document}",
        format: "json",
        auth: { type: "query_param", parameterName: "code", secretName: "FERRY_CODE" },
        timeZone,
        terminals: { "7": "7", "3": "3" },
        terminalNames: {},
        legs: {},
        routes: [{ id: "5", name: "Crossing", terminals: ["7", "3"], vesselRoutes: [] }],
      },
      stations: [{ id: "s", name: "S", lat: 47.6, lon: -122.3, lines: ["l"], platformIds: ["7"] }],
      getSecret: () => "sample-code",
      now: () => at("10:00"),
      fetch: async (input) => {
        throw new TypeError(`Unable to connect to ${String(input)}`);
      },
    });
    const error = await Effect.runPromise(Effect.flip(source.fetchByIds({ stationIds: ["s"] })));
    expect(`${error.message} ${String(error.cause)}`).toContain("failed");
    expect(`${error.message} ${String(error.cause)}`).not.toContain("sample-code");
  });
});
