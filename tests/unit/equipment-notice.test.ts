import { describe, expect, it } from "vitest";
import type { AlertInterpretationConfig, GenericAlert } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

const NOW = Date.parse("2026-12-23T17:00:00Z");
/** An agency that rates any wording it doesn't know as lost service. */
const severeByDefault: AlertInterpretationConfig = {
  rules: [
    {
      priority: 1,
      match: { textPatterns: ["."] },
      result: { kind: "suspension", severity: "severe" },
    },
  ],
};

function rate(notice: Partial<GenericAlert>, interpretation = severeByDefault) {
  const { alerts } = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [{ id: "a", title: "", startsAt: NOW - 1_000, updatedAt: NOW, ...notice }],
    },
    { agencyId: "metro", now: NOW, interpretation },
  );
  return alerts.map(({ kind, severity }) => `${kind}/${severity}`);
}

const OUTAGE = "Elevator out of service at Elm Station";

describe("a notice only about an elevator or escalator", () => {
  it.each([
    [OUTAGE, undefined],
    [
      "Elm Station East Elevators unavailable.",
      "Bus shuttles are available to replace bridge access to the station.",
    ],
    [
      "Elevator at Red Line Elm Station from street level is temporarily out of service",
      "Customers requiring elevator access must proceed to Oak.",
    ],
    [
      "Starting July 21, 2026, the elevator serving Elm Station will be closed for replacement.",
      "Take the 5 bus one block south.",
    ],
    [
      "We’ll be replacing the aging escalator at Elm Station",
      "Riders can continue to use the staircase.",
    ],
    [OUTAGE, "This is the only elevator to the platform. There is no elevator access to trains."],
    [
      OUTAGE,
      "Riders who need an elevator can exit at Oak Station instead. The Oak elevators in both directions have resumed operation.",
    ],
    ["The elevator at SR 520 & Elm Rd (WB) is out of service until further notice.", undefined],
    ["The lift at Elm is out of order", undefined],
    ["Ascenseur hors service à la station Elm", "Il n’y a pas d’accès par ascenseur au quai."],
  ])("is an accessibility notice whatever the agency's rules say: %s", (title, description) => {
    expect(rate({ title, description })).toEqual(["accessibility/normal"]);
  });

  it("reads the body of a notice published without a title", () => {
    expect(rate({ title: "Transit Alert", description: `${OUTAGE}.` })).toEqual([
      "accessibility/normal",
    ]);
  });

  it("keeps the severity of an agency's own accessibility rule", () => {
    const own = {
      rules: [
        {
          match: { textIncludes: ["elevator"] },
          result: { kind: "accessibility", severity: "degraded" },
        },
      ],
    } as const;
    expect(rate({ title: OUTAGE }, own)).toEqual(["accessibility/degraded"]);
  });
});

describe("a notice that also touches service keeps its own rating", () => {
  it.each([
    [OUTAGE, "Trains are skipping Elm."],
    [OUTAGE, "The station is closed."],
    [OUTAGE, "Platform 2 is closed. Use platform 1."],
    [OUTAGE, "Northbound trains board from the southbound platform."],
    [OUTAGE, "Shuttle buses are running between Elm and Oak."],
    [OUTAGE, "Riders who need an elevator can board at Oak instead. Use Oak while Elm is closed."],
    [OUTAGE, "Expect delays of 10 minutes."],
    [OUTAGE, "The Elm stop has been relocated."],
    [OUTAGE, "Use the accessible shuttle. No service on the Blue Line."],
    [OUTAGE, "Service begins at 9 am today."],
    ["Elm Station closed due to elevator repairs", undefined],
    ["Elevator and station closed at Elm", undefined],
    ["Elevator at Elm & station closed", undefined],
    ["Elevator at Elm and the station closed", undefined],
    ["Elm Station: due to a broken elevator at Elm Station is closed", undefined],
    ["Elm Station elevators have resumed operation", undefined],
    ["Lift bridge out of service", undefined],
    ["Ascenseur hors service à la station Elm", "La station est fermée."],
  ])("%s: %s", (title, description) => {
    expect(rate({ title, description })).toEqual(["suspension/severe"]);
  });

  it("when its effect states an impact", () => {
    expect(rate({ title: OUTAGE, effect: "NO_SERVICE" })).toEqual(["suspension/severe"]);
  });

  it("when another language can't be read", () => {
    const sourceTranslations = [
      { field: "description" as const, language: "es", text: "La estación está cerrada." },
    ];
    expect(rate({ title: OUTAGE, sourceTranslations })).toEqual(["suspension/severe"]);
  });
});
