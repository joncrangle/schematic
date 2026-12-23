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
    { agencyId: "fictional", now: clock, interpretation, manifest },
  ).alerts.filter(({ lifecycle }) => lifecycle === "active");
}
const closuresAt = (...args: Parameters<typeof activeAt>) =>
  activeAt(...args).filter(({ id }) => id.includes("#date-"));

describe("a yearly list of holidays without service", () => {
  const LIST =
    "Fictional Area Transit does not operate on New Year\u2019s Day, Memorial Day, Independence Day, Labor Day, Thanksgiving Day, or Christmas.";
  const POLICY =
    "Regular day service is provided on all other holidays.\nPlease note that when a holiday falls on a Sunday, the holiday is usually observed that Monday. If a holiday falls on a Saturday it may be observed either on the preceding Friday or the following Monday.";
  const list = (description: string): Partial<GenericAlert> => ({
    title: `${description.slice(0, 80)}\u2026`,
    description,
  });

  it.each([
    // Holidays with a fixed date, those that move, and those that fall on a weekend.
    "2026-12-25",
    "2027-01-01",
    "2027-05-31",
    "2027-07-04",
    "2026-09-07",
    "2028-09-04",
    "2026-11-26",
    "2027-11-25",
  ])("closes the network on %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, list(`${LIST}\n${POLICY}`))).toMatchObject([
      { id: "notice", kind: "information", severity: "normal" },
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it.each([
    "2026-12-24",
    "2026-12-26",
    "2026-12-31",
    "2027-01-02",
    "2027-05-24",
    "2026-11-27",
    "2026-10-12",
  ])("says nothing about %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, list(`${LIST}\n${POLICY}`))).toMatchObject([
      { id: "notice", kind: "information", severity: "normal" },
    ]);
  });

  it.each(["2027-07-05", "2027-12-24", "2027-12-27", "2027-12-31"])(
    "leaves the notice to its own rules on %s, when a weekend holiday may be observed",
    (day) => {
      expect(activeAt(`${day}T17:00:00Z`, list(`${LIST}\n${POLICY}`))).toMatchObject([
        { id: "notice", severity: "degraded" },
      ]);
      expect(activeAt(`${day}T17:00:00Z`, list(LIST))).toMatchObject([{ severity: "normal" }]);
    },
  );

  it("reads Thanksgiving by the agency's country, and not at all without one", () => {
    const text = "FAT does not run on Labour Day, Thanksgiving, and Christmas Day.";
    const inCountry = (jurisdiction: AgencyManifest["jurisdiction"], day: string) =>
      closuresAt(`${day}T17:00:00Z`, list(text), { ...agency, jurisdiction }).length;
    expect(inCountry({ country: "ca" }, "2026-10-12")).toBe(1);
    expect(inCountry({ country: "ca" }, "2026-11-26")).toBe(0);
    expect(inCountry({ country: "us" }, "2026-11-26")).toBe(1);
    expect(inCountry(undefined, "2026-12-25")).toBe(0);
  });

  it.each([
    ["another agency", LIST.replace("Area Transit", "Valley Transit")],
    ["a route", LIST.replace("Fictional Area Transit", "Route 5")],
    ["part of the service", LIST.replace("Transit does", "Transit Dial-a-Ride does")],
    ["an office", LIST.replace("Fictional Area Transit", "The FAT office")],
    ["a holiday that isn't known", LIST.replace("Labor Day", "Founders Day")],
    [
      "no holiday that moves",
      "FAT does not operate on Christmas Eve, Christmas Day, or New Year's Day.",
    ],
    ["two holidays", "FAT does not operate on Thanksgiving Day or Christmas."],
    ["an exception", LIST.replace(".", ", except for Route 5.")],
    ["service on the day", `${LIST}\nRoute 5 will operate on Christmas Day.`],
    ["undated wording about service", `${LIST}\nRoute 5 runs a holiday schedule.`],
  ])("closes nothing for %s", (_, text) => {
    expect(closuresAt("2026-12-25T17:00:00Z", list(text))).toEqual([]);
  });
});

describe("a notice that greets the agency's riders", () => {
  const closing =
    "FAT will be closed on December 25, 2026 & January 1, 2027 in observance of Christmas & New Year's Day. Also, FAT will be running a Holiday/Saturday Schedule on December 24 and December 31, 2026. Thank You for Riding with FAT.";
  const greeted = (greeting: string) => ({
    title: `${greeting} ${closing}`.slice(0, 98),
    description: `${greeting} ${closing}`,
  });

  it.each([
    "Attn All FAT Passengers: ",
    "Attention Fictional Area Transit Riders:",
    "ATTN: All customers,",
  ])("closes only the stated days after %s", (greeting) => {
    const days = ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"].filter(
      (day) => closuresAt(`${day}T17:00:00Z`, greeted(greeting)).length > 0,
    );
    expect(days).toEqual(["2026-12-25", "2027-01-01"]);
  });

  it.each([
    "Attn All Route 5 Passengers:",
    "Attention Dial-a-Ride Riders:",
    "Attn Harbor Transit Passengers:",
    "Attn All Saturday Riders:",
  ])("closes nothing after %s", (greeting) => {
    expect(closuresAt("2026-12-25T17:00:00Z", greeted(greeting))).toEqual([]);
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

  it.each(["2026-12-25", "2027-01-01"])("stops every other route on %s", (day) => {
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

  it.each(["2026-12-23", "2026-12-26", "2026-12-31", "2027-01-02"])(
    "stops nothing on %s",
    (day) => {
      expect(closuresAt(`${day}T17:00:00Z`, seasonal(EXCEPT))).toEqual([]);
    },
  );

  it.each([
    ["a route that isn't known", seasonal(EXCEPT.replace("9.", "7."))],
    ["a weekday that doesn't fit", seasonal(EXCEPT.replace("Fri Dec 25", "Thu Dec 25"))],
    ["a date that isn't the holiday's", seasonal(EXCEPT.replace("Dec 25", "Dec 24"))],
    ["an exception in words", seasonal(EXCEPT.replace("9.", "the night bus."))],
    ["service on the day", seasonal(`${EXCEPT} br br Loop 1 runs on Dec 25 from noon.`)],
    ["service on the holiday", seasonal(`${EXCEPT} br br Christmas Day: Loop 1 only.`)],
    ["a notice about one route", { ...seasonal(EXCEPT), routeIds: ["2"] }],
  ])("stops nothing for %s", (_, notice) => {
    expect(closuresAt("2026-12-25T17:00:00Z", notice)).toEqual([]);
  });
});

describe("a dated line that puts the agency out of service for the holiday", () => {
  const line = (title: string) => ({
    title,
    description: "[Details](https://example.test/december)",
    startsAt: at("2026-12-25T05:00:00Z"),
    endsAt: at("2026-12-26T05:00:00Z"),
  });

  it.each([
    "December 25, 2026: FAT & RIDE will not be in service due to the holiday",
    "December 25, 2026: FAT will not be running due to the holiday",
  ])("closes the network: %s", (title) => {
    expect(closuresAt("2026-12-25T17:00:00Z", line(title))).toMatchObject([
      { severity: "severe", scope: "network" },
    ]);
  });

  it.each([
    "December 25, 2026: RIDE will not be in service due to the holiday",
    "December 25, 2026: Route 5 will not be in service due to the holiday",
    "December 25, 2026: FAT will run on a Saturday schedule due to the holiday",
    "December 25, 2026: The FAT office will not be in service due to the holiday",
    "December 25, 2026: FAT elevators will not be in service due to the holiday",
  ])("closes nothing: %s", (title) => {
    expect(closuresAt("2026-12-25T17:00:00Z", line(title))).toEqual([]);
  });
});

describe("an undated list of closed holidays", () => {
  const ROWS = [
    "FAT will be CLOSED the following dates:",
    "Chistmas Eve - CLOSED",
    "Christmas Day - CLOSED",
    "New Years Eve- service will run from 6:00 am to NOON. Then CLOSED for the rest of the day",
    "New Years Day- CLOSED",
    "[Details](https://example.test/)",
  ];
  const TITLE = "FAT Holiday Closures for Christmas and New Years";
  const listing = (rows: readonly string[], title = TITLE) => ({
    title,
    description: rows.join("\n"),
  });
  const edited = (from: string, to: string) => listing(ROWS.map((row) => row.replace(from, to)));

  it.each(["2026-12-24", "2026-12-25", "2027-01-01"])("closes the network on %s", (day) => {
    expect(closuresAt(`${day}T17:00:00Z`, listing(ROWS))).toMatchObject([
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it.each(["2026-12-23", "2026-12-26", "2026-12-31", "2027-01-02"])(
    "closes nothing on %s",
    (day) => {
      expect(closuresAt(`${day}T17:00:00Z`, listing(ROWS))).toEqual([]);
    },
  );

  it.each([
    ["an office", edited("FAT will", "The FAT office will")],
    ["a route", edited("FAT will", "Route 5 will")],
    ["another agency", edited("FAT will", "Harbor Transit will")],
    ["a title about part of the service", listing(ROWS, "Dial-a-Ride Holiday Closures")],
    ["a title about an office", listing(ROWS, "FAT Office Holiday Closures")],
    ["a misspelling that isn't known", edited("Chistmas", "Chrimas")],
    ["a row it can't read", edited("Christmas Day - CLOSED", "Christmas Day - Route 5 CLOSED")],
    ["a holiday listed twice", listing([...ROWS, "Christmas Day - CLOSED"])],
    ["service beside the list", listing([...ROWS, "Route 5 will operate on Christmas Day."])],
  ])("closes nothing for %s", (_, notice) => {
    expect(closuresAt("2026-12-25T17:00:00Z", notice)).toEqual([]);
  });
});

describe("a city's holiday notice with one bullet about the agency", () => {
  const BULLET =
    "\u2022 The FAT and Fictional Express will not be in service December 25 and January 1.";
  const LINES = [
    "December 14, 2026 8:00 AM",
    "Happy holidays from the City of Fiction! In observance of the holidays, the following service adjustments will be in effect:",
    "\u2022 City hall will be closed beginning Thursday, December 24, 2026 and reopen Monday, January 4, 2027.",
    "\u2022 The library will be closed December 24\u201326, and December 31\u2013January 1.",
    "\u2022 Trash collection will be delayed by one day if your pickup day is on or after December 25.",
    BULLET,
    "\u2022 The city hall police counter will be open regular hours, 8 a.m.\u20135 p.m. daily.",
    "[Details](https://example.test/alert?id=34)",
  ];
  const cityNotice = (lines: readonly string[]) => ({
    title: "City Hall Closed Dec. 24-Jan. 3, Other Holiday Adjustments",
    description: lines.join("\n"),
  });
  const withBullet = (bullet: string) =>
    cityNotice(LINES.map((line) => (line === BULLET ? bullet : line)));
  const beside = {
    ...agency,
    alertInterpretation: { ...interpretation, separateServices: ["Fictional Express"] },
  };

  it.each(["2026-12-25", "2027-01-01"])("closes the network on %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, cityNotice(LINES), beside)).toMatchObject([
      { id: "notice", severity: "normal" },
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it.each(["2026-12-23", "2026-12-24", "2026-12-26", "2026-12-31", "2027-01-02"])(
    "closes nothing on %s, when only the city's offices do",
    (day) => {
      expect(closuresAt(`${day}T17:00:00Z`, cityNotice(LINES), beside)).toEqual([]);
    },
  );

  it.each([
    ["another agency's bullet", withBullet(BULLET.replace("The FAT and ", "The "))],
    ["a service that isn't declared", withBullet(BULLET.replace("Express", "Shuttle"))],
    ["a route", withBullet(BULLET.replace("The FAT", "FAT Route 5"))],
    ["an exception", withBullet(BULLET.replace(".", ", except Route 5."))],
    ["a range of days", withBullet(BULLET.replace(" and January 1", "\u201326"))],
    ["a bullet about a route", cityNotice([...LINES, "\u2022 Route 5 will operate December 25."])],
    ["a bullet about the agency", cityNotice([...LINES, "\u2022 FAT will be free on January 1."])],
    ["wording about buses", cityNotice([...LINES, "Buses will run a Sunday schedule."])],
    ["two bullets", cityNotice([...LINES, BULLET])],
  ])("closes nothing for %s", (_, notice) => {
    expect(closuresAt("2026-12-25T17:00:00Z", notice, beside)).toEqual([]);
  });
});

describe("one holiday that leaves a route running", () => {
  const at25 = (description: string) =>
    activeAt("2026-12-25T17:00:00Z", { title: "Winter break service", description });

  it("stops every route but the known one", () => {
    const alerts = at25("Christmas Day (Fri Dec 25): no service except 9.");
    expect(alerts).toMatchObject([
      { id: "notice", severity: "normal" },
      { id: "notice#date-2026-12-25", severity: "severe" },
    ]);
    expect([...(alerts[1]?.affectedRouteIds ?? [])].sort()).toEqual(["101", "102", "2"]);
  });

  it.each([
    "Christmas Day (Fri Dec 25): no service except 77.",
    "Christmas Day (Fri Dec 24): no service except 9.",
    "Christmas Day (Fri Dec 25): no service except 9. Route 1 will run a Sunday schedule on December 25.",
    "There will be no service on December 24, 2026. Christmas Day (Fri Dec 25): no service except 77.",
  ])("leaves the notice to its own rules when in doubt: %s", (sentence) => {
    expect(at25(sentence)).toMatchObject([{ id: "notice", severity: "degraded" }]);
  });
});
