import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  AlertInterpretationRuleSchema,
  type AlertInterpretationRule,
  type GenericAlert,
  type TransitMode,
} from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { makeTestProvider } from "../helpers/agency-fixtures";

// 9 am on December 28 in the agency's zone.
const NOW = Date.parse("2026-12-28T17:00:00Z");
const DAY = 86_400_000;

const LOSS = String.raw`(?:suspended|not running)`;
const harbor: AlertInterpretationRule = {
  priority: 20,
  raisesOnly: true,
  match: { textPatterns: [String.raw`\bharbor\b.*\b${LOSS}\b`] },
  result: { kind: "suspension", severity: "severe", routeIds: ["7"] },
};
const rules: readonly AlertInterpretationRule[] = [
  {
    priority: 40,
    match: { textIncludes: ["emergency shutdown"] },
    result: { kind: "suspension", severity: "severe" },
  },
  harbor,
  {
    priority: 10,
    match: { effects: ["NO_SERVICE"] },
    result: { kind: "delay", severity: "degraded" },
  },
];
const { manifest } = makeTestProvider({ alertInterpretation: { lineIds: ["7"], rules } });

const read = (
  alerts: readonly Partial<GenericAlert>[],
  now = NOW,
  modes: readonly TransitMode[] = ["rail", "bus"],
) =>
  interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: alerts.map((alert) => ({
        id: "notice",
        title: "Harbor Line suspended",
        effect: "NO_SERVICE",
        startsAt: NOW - 3_600_000,
        updatedAt: NOW,
        ...alert,
      })),
    },
    {
      agencyId: "metro",
      now,
      knownRouteIds: new Set(["7", "12"]),
      manifest: {
        ...manifest,
        timezone: "America/Los_Angeles",
        modes,
        routeInterpretation: { routeTypeRules: [{ routeType: "rail", routeIds: ["7"] }] },
      },
    },
  ).alerts;

describe("an alert rule's own routes", () => {
  it("place a notice that selects nothing on those routes alone", () => {
    expect(read([{}])).toMatchObject([
      { severity: "severe", scope: "line", affectedRouteIds: ["7"], affectedLineIds: ["7"] },
    ]);
  });

  it("place a stop dated later only once its day comes", () => {
    const dated = [{ title: "Harbor Line will be suspended on Monday, January 4" }];
    const on = (now: number) => read(dated, now).filter(({ lifecycle }) => lifecycle === "active");

    expect(on(NOW)).toMatchObject([{ severity: "degraded", scope: "network" }]);
    expect(on(NOW + 7 * DAY)).toMatchObject([{ severity: "severe", affectedRouteIds: ["7"] }]);
  });

  it("join the routes of another mode the notice stops", () => {
    const [found] = read([
      { title: "Harbor suspended", description: "Bus service is suspended today." },
    ]);

    expect(found).toMatchObject({ severity: "severe", affectedRouteIds: ["7", "12"] });
  });

  it.each<[string, Partial<GenericAlert>, object]>([
    ["its own route", { routeIds: ["12"] }, { affectedRouteIds: ["12"] }],
    ["its own trips", { tripIds: ["t1"] }, { scope: "network" }],
    [
      "its own stops",
      { affectedStations: ["Elm"], stopScoped: false },
      { affectedStations: [{ stationName: "Elm" }] },
    ],
    [
      "its own stretch",
      { fromStationId: "Elm", toStationId: "Oak" },
      { scope: "segment", affectedRouteIds: undefined },
    ],
    [
      "a stop of every mode",
      { title: "Harbor suspended", description: "No bus or train service today." },
      { scope: "network", severity: "severe" },
    ],
    [
      "a higher-priority rule's network",
      { description: "Emergency shutdown in effect." },
      { scope: "network", severity: "severe" },
    ],
    [
      "a stop of all service",
      {
        startsAt: NOW - 2 * DAY,
        updatedAt: NOW - 2 * DAY,
        title: "All service is suspended",
        description: "The Harbor Line is not running.",
      },
      { scope: "network", severity: "severe" },
    ],
  ])("never replace %s", (_, alert, expected) => {
    const [found] = read([alert]);

    expect(found).toMatchObject(expected);
    expect(found!.affectedRouteIds ?? []).not.toContain("7");
  });

  it("never replace a stop of an agency's only mode", () => {
    const notice = { title: "Harbor suspended", description: "No train service today." };

    expect(read([notice], NOW, ["rail"])).toMatchObject([{ scope: "network", severity: "severe" }]);
  });

  it("never narrow a merged copy the rule doesn't match", () => {
    const shown = {
      id: "notice",
      title: "Harbor Line suspended",
      effect: "NO_SERVICE",
      startsAt: NOW - 3_600_000,
      updatedAt: NOW,
    };
    const sourceCopies = [shown, { ...shown, title: "Downtown delays" }];

    expect(read([Object.assign({}, shown, { sourceCopies })])).toMatchObject([
      { scope: "network", severity: "severe" },
    ]);
  });

  it("leave a notice the rule doesn't match network-wide", () => {
    expect(read([{ title: "Harbor Line delays" }])).toMatchObject([
      { severity: "degraded", scope: "network" },
    ]);
  });

  it("must list at least one", () => {
    const isValid = (routeIds: readonly string[]) =>
      Schema.is(AlertInterpretationRuleSchema)({
        ...harbor,
        result: { ...harbor.result, routeIds },
      });

    expect([isValid(["7"]), isValid([])]).toEqual([true, false]);
  });
});
