import { describe, expect, it } from "vitest";
import type { AgencyManifest, AlertInterpretationConfig } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

const at = (iso: string) => Date.parse(iso);
const interpretation: AlertInterpretationConfig = {
  datedSentencesTimezone: "America/New_York",
  lineIds: ["1", "2", "9"],
  // Two feed routes share a line, and one has no line of its own.
  routeLineMap: { "101": "1", "102": "1", "900": "9" },
  rules: [
    {
      priority: 300,
      match: { sourceField: "closedDaysRead", sourceValue: true },
      result: { kind: "information", severity: "normal" },
    },
    {
      // Whatever wasn't read whole keeps this.
      priority: 10,
      match: { effects: ["UNKNOWN_EFFECT"] },
      result: { kind: "delay", severity: "degraded" },
    },
  ],
};
const agency = {
  name: "Fictional Area Transit",
  shortName: "FAT",
  modes: ["bus"],
  jurisdiction: { country: "us" },
  alertInterpretation: interpretation,
} satisfies Partial<AgencyManifest>;

/** The active notices at an instant, each with its severity and the lines it reaches. */
function activeAt(
  now: string,
  notice: Partial<GenericAlert>,
  manifest: Partial<AgencyManifest> = agency,
) {
  const clock = at(now);
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: clock },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "notice",
          title: "Notice",
          effect: "UNKNOWN_EFFECT",
          stopScoped: false,
          startsAt: 0,
          updatedAt: clock,
          ...notice,
        },
      ],
    },
    { agencyId: "fictional", now: clock, interpretation: manifest.alertInterpretation, manifest },
  ).alerts.filter(({ lifecycle }) => lifecycle === "active");
}
const closuresAt = (...args: Parameters<typeof activeAt>) =>
  activeAt(...args).filter(({ id }) => id.includes("#date-"));

/** The days in the holiday season with a closure, each with the lines it reaches. */
const seasonClosures = (
  title: string,
  description: string,
  manifest: Partial<AgencyManifest> = agency,
) =>
  ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01", "2027-01-02"].flatMap(
    (day) =>
      closuresAt(`${day}T17:00:00Z`, { title, description }, manifest).map(
        ({ severity, affectedRouteIds }) => [day, severity, affectedRouteIds ?? "network"],
      ),
  );

describe("a holiday that closes some of the operator's areas", () => {
  const NOTICE = [
    "Friday December 25, 2026, Christmas Day",
    "ROUTE:",
    "Entire service area",
    "Fictional Area Transit will operate as follows:",
    "LAKE Service: Operating Hours 6:00AM \u2013 9:48PM runs Hourly",
    "(Lake Route 5 does not run on holidays)",
    "HILL Service: No Service",
    "(Hill Route 6 and Route 4 do not run on holidays)",
  ].join("\n");
  const manifest = {
    ...agency,
    alertInterpretation: {
      ...interpretation,
      lineIds: ["2", "4", "5", "6", "Red"],
      routeLineMap: {},
      serviceAreas: { Hill: ["2", "4", "6"], Lake: ["5", "Red"] },
    },
  };
  const closed = (text: string) => seasonClosures("2026 CHRISTMAS DAY", text, manifest);

  it("closes the area's lines and the routes named, on the day alone", () => {
    expect(closed(NOTICE)).toEqual([["2026-12-25", "severe", ["2", "4", "6", "5"]]]);
  });
});

describe("a notice that stops one route on a day the rest run", () => {
  it("is severe for that route alone, titled with what stops", () => {
    const { datedSentencesTimezone: _, ...undated } = interpretation;
    const manifest = { ...agency, timezone: "America/New_York", alertInterpretation: undated };
    const notice = {
      title: "Modified Service",
      description:
        "Friday, December 25, 2026, buses will operate on Sunday Service Schedule (routes 1-2), and there is no service for route 9.",
    };
    const clock = "2026-12-25T17:00:00Z";
    const [whole, stopped, ...rest] = activeAt(clock, notice, manifest);

    expect(rest).toEqual([]);
    expect(whole).toMatchObject({ severity: "degraded" });
    expect(stopped).toMatchObject({
      title: "Friday, December 25, 2026: there is no service for route 9.",
      severity: "severe",
      scope: "line",
      affectedLineIds: ["9"],
    });
  });
});

describe("holidays that leave one route running", () => {
  const EXCEPT = "Christmas Day (Fri Dec 25) and New Year's Day (Fri Jan 1): no service except 9.";

  const seasonal = (sentence: string) => ({
    title: "Winter break service Dec 19 – Jan 18",
    description: `FAT Christmas Break service: br br Weekdays Dec 21 Jan 15: Loop 1 only, 7 AM 7 PM. br br ${sentence} br br Route 2 does not run after 6 PM. Merry Christmas!`,
    startsAt: at("2026-12-19T05:00:00Z"),
    endsAt: at("2027-01-19T05:00:00Z"),
  });

  it.each(["2026-12-25"])("stops every other route on %s", (day) => {
    const [notice, closure, ...rest] = activeAt(`${day}T17:00:00Z`, seasonal(EXCEPT));
    expect(rest).toEqual([]);
    expect(notice).toMatchObject({ id: "notice", severity: "normal" });
    expect(closure).toMatchObject({
      id: `notice#date-${day}`,
      kind: "suspension",
      severity: "severe",
    });
    expect(closure?.scope).not.toBe("network");
    expect([...(closure?.affectedRouteIds ?? [])].sort()).toEqual(["101", "102", "2"]);
  });
});

describe("a standing table of holidays by service", () => {
  const rows = (fixed: string) =>
    [
      "Christmas Eve Open Full Service",
      `Christmas Day Closed ${fixed}`,
      "Martin Luther King Jr Day Closed Reduced Service",
    ].join("\n");
  const table = (fixed = "Closed"): Partial<GenericAlert> => ({
    title: "Holiday Demand Response Fixed Route",
    description: rows(fixed),
  });

  it("reads the fixed-route column alone, and nothing of a table with an unknown value", () => {
    const severities = (day: string, fixed?: string) =>
      activeAt(`${day}T17:00:00Z`, table(fixed)).map(({ severity }) => severity);

    expect(["2026-12-24", "2026-12-25", "2027-01-18"].map((day) => severities(day))).toEqual([
      ["normal"],
      ["normal", "severe"],
      ["normal", "degraded"],
    ]);
    expect(severities("2026-12-25", "Holiday Hours")).toEqual(["degraded"]);
  });
});

describe("a holiday notice that agency rules rate as a delay", () => {
  const STANDING = "Dec. 24 service ends early. No service Dec. 25 or Jan. 1.";
  const [, unknownEffect] = interpretation.rules!;
  const read = (day: string, more = "") =>
    activeAt(
      `${day}T17:00:00Z`,
      { title: "Holiday Service Hours", description: `${STANDING}${more}` },
      { ...agency, alertInterpretation: { ...interpretation, rules: [unknownEffect!] } },
    ).map(({ severity }) => severity);

  it.each([
    ["an ordinary day", "2026-12-29", "", ["normal"]],
    ["the closed day", "2027-01-01", "", ["normal", "severe"]],
    ["a day it changes service", "2026-12-24", "", ["degraded"]],
    ["a day before one it changes", "2026-12-29", " Dec. 31: holiday schedule.", ["degraded"]],
    ["a change without a day", "2026-12-29", " Buses follow a holiday schedule.", ["degraded"]],
  ])("rates %s by what still applies then", (_, day, more, expected) => {
    expect(read(day, more)).toEqual(expected);
  });
});
