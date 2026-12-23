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

describe("an agency that suspends all service on listed holidays", () => {
  const SUSPENDS =
    "As part of a longstanding holiday tradition, Fictional Area Transit will suspend all bus service, including the Harbor Shuttle, on Thanksgiving Day (November 26), Christmas Day (December 25), and New Year\u2019s Day (January 1), to allow transit employees to spend the holiday with their families.";
  const RESUMES = "Regular service will resume on Friday, November 27.";
  const WASTE = [
    "Residential garbage collection will continue on its normal schedule during the holiday season, including Thanksgiving Day, the day after Thanksgiving, Christmas Eve, Christmas Day, and New Year\u2019s Day.",
    "The City Transfer Station will be closed to the public on the following dates:",
    "Thanksgiving Day, November 26",
    "Day After Thanksgiving, November 27",
    "Christmas Eve, December 24",
    "Christmas Day, December 25",
    "New Year\u2019s Day, January 1",
    "Following each holiday closure, the Transfer Station will reopen for its regular public hours:",
    "Monday through Friday, 7:00 AM to 3:00 PM.",
    "Saturday, 7:00 AM to 11:00 AM.",
  ];
  const posted = at("2026-11-09T05:00:00Z");
  const article = (lines: readonly string[]) => ({
    title: `${lines[0]!.slice(0, 110)}\u2026`,
    description: lines.join("\n"),
    startsAt: posted,
    updatedAt: posted,
  });
  const whole = article([`${SUSPENDS} ${RESUMES}`, ...WASTE]);

  it.each(["2026-11-26", "2026-12-25", "2027-01-01"])("closes the network on %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, whole)).toMatchObject([
      { id: "notice", severity: "normal" },
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it.each([
    "2026-11-25",
    "2026-11-27",
    "2026-12-23",
    "2026-12-24",
    "2026-12-26",
    "2026-12-31",
    "2027-01-02",
    // The same article, still up a year after it was posted.
    "2027-11-25",
    "2027-11-26",
    "2027-12-25",
    "2028-01-01",
  ])("closes nothing on %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, whole)).toMatchObject([
      { id: "notice", severity: "normal" },
    ]);
  });

  const edited = (from: string, to: string) => article([SUSPENDS.replace(from, to)]);
  it.each([
    [
      "no reason",
      edited(", to allow transit employees to spend the holiday with their families", ""),
    ],
    ["no other service named", edited(", including the Harbor Shuttle,", "")],
    ["abbreviated months", edited("December 25", "Dec. 25")],
    ["a weekday beside the date", edited("(December 25)", "(Friday, December 25)")],
    ["no commas between the days", edited("(December 25), and", "(December 25) and")],
  ])("reads the same closure with %s", (_, notice) => {
    expect(closuresAt("2026-12-25T17:00:00Z", notice)).toHaveLength(1);
  });

  it.each([
    ["another agency", edited("Fictional Area", "Harbor")],
    ["a route", edited("Fictional Area Transit", "Route 5")],
    ["an exception", edited("including the Harbor Shuttle", "except the Harbor Shuttle")],
    ["an exception among what stops", edited("Harbor Shuttle", "Harbor Shuttle but not Route 5")],
    ["part of the service", edited("suspend all bus service", "suspend Saturday bus service")],
    ["a date that isn't the holiday's", edited("December 25", "December 24")],
    ["a weekday that doesn't fit", edited("(December 25)", "(Monday, December 25)")],
    ["days with their hours", edited("(December 25)", "(December 25) after 6 PM")],
    ["service on the day", article([SUSPENDS, "Route 5 will operate on Christmas Day."])],
    ["a station closed on the day", article([SUSPENDS, ...WASTE.slice(1)])],
    ["buses beside the garbage", article([SUSPENDS, ...WASTE, "Buses run on Christmas Day."])],
  ])("closes nothing on Christmas for %s", (_, notice) => {
    expect(closuresAt("2026-12-25T17:00:00Z", notice)).toEqual([]);
  });

  it("closes nothing for buses alone where trains run too", () => {
    const manifest = { ...agency, modes: ["bus", "rail"] } as Partial<AgencyManifest>;
    expect(closuresAt("2026-12-25T17:00:00Z", whole, manifest)).toEqual([]);
  });

  it.each([
    "February 30",
    "December 32",
    "December 0",
    "Dec.",
    "December",
    "Friday",
    "13/45",
    "December 25, 0000",
    "December 25 2026 2027",
  ])("reads past the odd date %s", (date) => {
    expect(() => activeAt("2026-12-25T17:00:00Z", edited("December 25", date))).not.toThrow();
  });
});

describe("a service whose riders call it the shuttle", () => {
  const NOTICE = "The shuttle will not operate on Friday, December 25.";
  const named = {
    ...agency,
    alertInterpretation: {
      ...interpretation,
      closureNames: ["the shuttle", "Fictional Connector Shuttle"],
    },
  };
  const closed = (title: string, description: string, manifest?: Partial<AgencyManifest>) =>
    ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"].filter(
      (day) => closuresAt(`${day}T17:00:00Z`, { title, description }, manifest).length > 0,
    );

  it.each([
    ["Holiday Closure", NOTICE],
    ["Shuttle Closure", NOTICE],
    ["No Shuttle Service", NOTICE],
    [NOTICE, NOTICE],
    [
      "Fictional Connector Shuttle Holiday Closure",
      "Fictional Connector Shuttle will be closed Friday, December 25",
    ],
  ])("closes only the stated day under the title %s", (title, description) => {
    expect(closed(title, description, named)).toEqual(["2026-12-25"]);
  });

  it("closes nothing for an agency that hasn't declared the name", () => {
    expect(closed("Holiday Closure", NOTICE)).toEqual([]);
  });

  it.each([
    ["Harbor Shuttle Closure", NOTICE],
    ["Holiday Closure", "The Harbor shuttle will not operate on Friday, December 25."],
    ["Holiday Closure", `${NOTICE} The Harbor shuttle will operate.`],
  ])("closes nothing for one of several shuttles: %s, %s", (title, description) => {
    expect(closed(title, description, named)).toEqual([]);
  });
});

describe("an undated list of the holidays without service", () => {
  const HOLIDAYS = [
    "New Year\u2019s Day",
    "President\u2019s Day",
    "Memorial Day",
    "4th of July",
    "Labor Day",
    "Columbus and Indigenous People\u2019s Day",
    "Veteran\u2019s Day",
    "Thanksgiving Day",
    "Christmas Day",
  ];
  const HOURS =
    "FAT runs Monday through Friday with modified weekend service. Please refer to the maps and schedules page for the exact hours of service on each route.";
  const LINK = "[maps](https://example.test/routes/)";
  /** The list under a line about the usual hours, which the title cuts short. */
  const answer = (rows: readonly string[] = HOLIDAYS, opening = HOURS) => ({
    title: `${opening.slice(0, 100)}\u2026`,
    description: [
      opening,
      "Service is not provided on the following holidays:",
      ...rows,
      LINK,
    ].join("\n"),
  });
  const NOTES = [
    "In the event that any of the previous holidays fall on Saturday or Sunday, Fictional Area Transit administration office will close in observation of the holiday on a weekday. Each closure date is detailed below.",
    "Service holidays and holiday closures will be changing in 2025. Find more details below.",
  ];
  /** The list whose first line is the notice's title. */
  const titled = (
    title = "Fictional Area Transit bus services close on the day of the following holidays:",
    notes: readonly string[] = NOTES,
  ) => ({ title, description: [...HOLIDAYS, ...notes, LINK].join("\n") });

  it.each([
    "2026-12-25",
    "2027-01-01",
    "2027-02-15",
    "2027-05-31",
    "2027-07-04",
    "2027-09-06",
    "2027-10-11",
    "2027-11-11",
    "2027-11-25",
  ])("closes the network on %s, under a line or a title", (day) => {
    for (const notice of [answer(), titled()])
      expect(activeAt(`${day}T17:00:00Z`, notice)).toMatchObject([
        { id: "notice", severity: "normal" },
        { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
      ]);
  });

  it.each(["2026-12-23", "2026-12-24", "2026-12-26", "2026-12-31", "2027-01-02", "2027-07-05"])(
    "closes nothing on %s",
    (day) => {
      for (const notice of [answer(), titled()])
        expect(closuresAt(`${day}T17:00:00Z`, notice)).toEqual([]);
    },
  );

  it.each([
    ["a holiday that isn't known", answer([...HOLIDAYS, "Founders Day"])],
    ["a holiday listed twice", answer([...HOLIDAYS, "Christmas"])],
    ["a row that says more", answer([...HOLIDAYS, "Christmas Eve after 6 PM"])],
    ["an exception", answer([...HOLIDAYS, "Route 5 runs every day."])],
    ["an opening line about one route", answer(HOLIDAYS, "Route 5 is a seasonal route.")],
    ["another agency", titled("Harbor Transit services close on the following holidays:")],
    ["a route", titled("Route 5 services close on the following holidays:")],
    ["an office", titled("FAT office services close on the following holidays:")],
    ["a change still to come", titled(undefined, [NOTES[1]!.replace("2025", "2027")])],
    ["a title about part of the service", { ...answer(), title: "Dial-a-Ride" }],
  ])("reads none of the list for %s", (_, notice) => {
    expect(activeAt("2026-12-25T17:00:00Z", notice)).toMatchObject([
      { id: "notice", severity: "degraded" },
    ]);
  });

  it("closes nothing for buses alone where trains run too", () => {
    const manifest = { ...agency, modes: ["bus", "rail"] } as Partial<AgencyManifest>;
    expect(closuresAt("2026-12-25T17:00:00Z", titled(), manifest)).toEqual([]);
  });
});

describe("two days without service on which the offices also close", () => {
  const NOTICE =
    "On December 25 and January 1, there is no bus service and administrative offices are closed.";
  const closed = (description: string) =>
    ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01", "2027-01-02"].filter(
      (day) => closuresAt(`${day}T17:00:00Z`, { title: "Holiday Service", description }).length > 0,
    );

  const SPANISH =
    "El 24 y el 31 de diciembre, la hora del \u00faltimo viaje var\u00eda seg\u00fan la ruta. El 25 de diciembre y el 1 de enero no habr\u00e1 servicio de autobuses y las oficinas administrativas estar\u00e1n cerradas.";

  it.each([
    NOTICE,
    `On December 24 and 31, last trip times vary by route. ${NOTICE}`,
    `${NOTICE}\n${SPANISH}`,
  ])("closes the network on those days alone: %s", (text) => {
    expect(closed(text)).toEqual(["2026-12-25", "2027-01-01"]);
  });

  it("leaves a day unread when the Spanish copy closes another", () => {
    expect(closed(`${NOTICE}\n${SPANISH.replace("El 25", "El 26")}`)).not.toContain("2026-12-25");
  });

  it.each([
    NOTICE.replace("no bus service", "no Route 5 service"),
    NOTICE.replace("no bus service", "no bus service after 6 PM"),
    NOTICE.replace("are closed", "are closed, except for Route 5"),
    `${NOTICE} Route 5 will run on both days.`,
  ])("closes nothing: %s", (text) => {
    expect(closed(text)).toEqual([]);
  });
});

describe("a notice laid out as one part under each bare date", () => {
  const closed = (
    description: string,
    title = "Holiday Schedule Change and Closures",
    manifest?: Partial<AgencyManifest>,
  ) =>
    [
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ].filter((day) => closuresAt(`${day}T17:00:00Z`, { title, description }, manifest).length > 0);
  const NORMAL =
    "We will operate normally except for Route 16/16C. This route will end once the bus returns to the station at 6:51pm. Shared Ride trips for";
  const SCHEDULE = [
    "HOLIDAY SCHEDULE CHANGE 2026",
    "December 24",
    `${NORMAL} December 26 must be scheduled by 2:00pm this day.`,
    "December 25",
    "Offices are closed and there is no service.",
    "December 31",
    `${NORMAL} January 2 must be scheduled by 2:00pm this day.`,
    "January 1",
    "Offices are closed and there is no service",
    "Thank you for your understanding as our staff enjoy time with their families. We hope the same for you!",
    "The post Holiday Schedule Change and Closures appeared first on Fictional Area Transit.",
  ].join("\n");

  it("closes the days whose part has no service, and no other", () => {
    expect(closed(SCHEDULE)).toEqual(["2026-12-25", "2027-01-01"]);
  });

  const CALENDAR = [
    "December 24, 2026",
    "Office Closed - Federal Holiday",
    "December 25, 2026",
    "Office Closed - Federal Holiday",
    "No RIDE Service",
    "No FAT Service",
    "[Details](https://example.test/)",
  ].join("\n");
  const beside = {
    ...agency,
    alertInterpretation: { ...interpretation, separateServices: ["RIDE"] },
  };

  it("closes no day on which only the office does", () => {
    expect(closed(CALENDAR, "Calendar", beside)).toEqual(["2026-12-25"]);
  });

  it.each([
    ["the other service alone", CALENDAR.replace("No FAT Service\n", "")],
    ["a route", CALENDAR.replace("No FAT", "No Route 5")],
    ["service on the day", CALENDAR.replace("No RIDE Service", "Route 5 will operate")],
    ["dates that head nothing", "December 24\nDecember 25\nThere is no service."],
    ["one date, which may be when it was posted", "December 25, 2026\nThere is no service."],
    ["a day that doesn't exist", CALENDAR.replace("December 25", "December 32")],
  ])("closes nothing for %s", (_, text) => {
    expect(closed(text, "Calendar", beside)).toEqual([]);
  });
});

/** The days in the holiday season with a closure, each with the lines it reaches. */
const seasonClosures = (title: string, description: string, manifest = agency) =>
  ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01", "2027-01-02"].flatMap(
    (day) =>
      closuresAt(`${day}T17:00:00Z`, { title, description }, manifest).map(
        ({ severity, affectedRouteIds }) => [day, severity, affectedRouteIds ?? "network"],
      ),
  );

describe("closed days, however they are written", () => {
  const manifest = {
    ...agency,
    alertInterpretation: { ...interpretation, separateServices: ["RIDE"] },
  };
  const closed = (text: string, title = "Holiday Schedule") =>
    seasonClosures(title, text, manifest).map(([day, severity, reach]) => {
      expect([severity, reach]).toEqual(["severe", "network"]);
      return day;
    });

  it.each([
    [
      "holidays after their dates, and what stops in brackets",
      "FAT will be CLOSED (no fixed-route, Dial-A-Ride or Airporter services) on Friday, Dec. 25, 2026, Christmas Day, and Friday, Jan. 1, 2027, New Year's Day. Regular Core Service resumes Saturday, Dec. 26 and Saturday, Jan 2.",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "a range of numeric dates in a season's own schedule",
      "Break Schedule will begin Thursday, 12/10/2026 and run through Friday, 01/08/2027. Schedules can be found at https://example.test/maps FAT will be closed 12/24/2026 -12/25/2026 and 01/01/2027. A very limited schedule will be in effect on 12/26 (Green and only one Red route will operate.). There will be no Night Owl service during this time.",
      ["2026-12-24", "2026-12-25", "2027-01-01"],
    ],
    [
      "holidays in brackets beside an early end",
      "FAT bus service will end early on Thursday, December 24 (Christmas Eve) and Thursday, December 31 (New Years Eve). Please refer to the table below for specific route information.\nAffected Routes:\n12 9\nAs a reminder, there is no service on Friday, December 25 (Christmas Day) and Friday, January 1, 2027 (New Years Day) per the holiday schedule.",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "one numeric date",
      "Happy New Year Fictional! In observance of the holiday, there will be no service on Fri, 1/1/27. Thank you.",
      ["2027-01-01"],
    ],
    [
      "a range over the new year",
      "We are closed December 31 - January 2 for the holidays.",
      ["2026-12-31", "2027-01-01", "2027-01-02"],
    ],
    [
      "headings beside a separate service, over a Spanish copy",
      "[EN ESPA\u00d1OL ABAJO]\n\ud83d\udcc5 Thurs., Dec. 24: No fixed-route bus service. \ud83d\ude90 RIDE will operate on a Sunday schedule from 9 AM\u20136 PM.\n\ud83c\udf85 Fri., Dec. 25 & \ud83c\udf89 Fri., Jan. 1: \u26d4 NO FICTIONAL AREA TRANSIT OR RIDE SERVICE.\nMore information: example.com\n------------\njueves, 24 de dic.: No habr\u00e1 servicio.\nviernes, 25 de dic. y viernes, 1 de ene.: No habr\u00e1 servicio.",
      ["2026-12-24", "2026-12-25", "2027-01-01"],
    ],
    [
      "holidays with their dates in brackets",
      "NO Bus Service: Christmas Day (12/25) & New Years Day (1/1/27).",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "a list of holidays with one that only ends early",
      "Routes: 1, 2 & 9\nEffective until 12/31/2100:\nFAT will not run on these holidays: New Year's Day, MLK Jr. Day, Good Friday, Memorial Day, Christmas Eve - Service will end 1 hour early, Christmas Day",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "a line under another day's timetable",
      "FAT is now hiring drivers.\nChristmas Eve Schedule - December 24, 2026\nBlue Line 4:00 p.m.\nNote: the 2:30 p.m. departure will NOT operate.\nNo Service on Christmas Day, December 25, 2026",
      ["2026-12-25"],
    ],
    [
      "a list over New Year with the year on its last day",
      "No service on December 25, 26 and January 1 and 2, 2027.",
      ["2026-12-25", "2026-12-26", "2027-01-01", "2027-01-02"],
    ],
    [
      "a bulleted list run together on one line",
      "FAT will be CLOSED on the following dates in observance of the Christmas holiday: - Thursday, December 24 Christmas Eve - Friday, December 25 Christmas Day From all of us at FAT, we wish you and your family a safe and Merry Christmas",
      ["2026-12-24", "2026-12-25"],
    ],
    [
      "a counted list of yearly holidays",
      "FAT does not provide services on six holidays each year: New Years Day, Memorial Day, 4th of July, Labor Day, Thanksgiving Day, and Christmas Day.",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "a break and the weekday beside it",
      "Please note: There will be no service on Fridays or from Saturday, December 26, through New Year's Eve, December 31.",
      ["2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"],
    ],
    [
      "a loss that lists what it includes",
      "Fictional Area Transit (FAT) will observe the following service schedule for the Christmas holiday:\nChristmas Eve \u2013 Thursday, December 24, 2026\nRegularly scheduled transit service on all routes.\nFare-free service all day on Route 9 and RIDE.\nChristmas Day \u2013 Friday, December 25, 2026\nNo transit service will be provided, including Route 9 and RIDE.\nFAT wishes everyone a Merry Christmas and a safe and happy holiday season!",
      ["2026-12-25"],
    ],
    [
      "a labelled list with the day after a holiday",
      "Holiday Schedules: FAT does not operate on the following holidays: New Year's Day, Martin Luther King Jr. Day, Memorial Day, Thanksgiving Day and the day after Thanksgiving, and Christmas Day.",
      ["2026-12-25", "2027-01-01"],
    ],
    [
      "the weekdays after a holiday",
      "Due to the holiday, the buses will stop running at 1:15 on Christmas Eve and we will be closed both Friday and Saturday. Have a Happy and safe Holiday.",
      ["2026-12-25", "2026-12-26"],
    ],
    [
      "bullets under each day, beside a separate service",
      "Fictional Area Transit, operated by the City of Harbor, announces their Christmas and New Year's holiday schedule. The schedule is as follows:\nThursday, December 24, 2026, Day Before Christmas\n- No FAT services\n- No RIDE services\nFriday, January 1, 2027\n- No FAT services\n- No RIDE services\nThe Transit Office will be closed December 24 and January 1, so passes will not be available for purchase. Regular office hours will resume on the following Monday at 8:00 a.m.\nMore information on Fictional Area Transit Service is available at 555-0100.\n[example.com](https://example.com/)",
      ["2026-12-24", "2027-01-01"],
    ],
  ])("closes only the days stated by %s", (_, text, days) => {
    expect(closed(text)).toEqual(days);
  });

  it("reads a title that has only a link under it", () => {
    const title =
      "Please note that there will be no services on December 24th, 25th and January 1st.";
    expect(closed("[Details](https://example.test/)", title)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2027-01-01",
    ]);
  });

  const cards =
    "Thursday, December 24th, 2026\nChristmas Eve Day\nFriday, December 25th, 2026\nChristmas Day";

  const labelled = (label: string) => ({
    ...agency,
    alertInterpretation: { ...interpretation, closedHolidaysLabel: label },
  });

  it.each([
    ["2026 Remaining Holiday Closures", cards, ["2026-12-24", "2026-12-25"]],
    ["2027 Holiday Closures", cards, []],
    ["2026 Holiday Closures", cards.replace("Friday", "Saturday"), []],
    ["2026 Holiday Closures", cards.replace("Christmas Eve Day", "Limited service"), []],
  ])("reads dates over their names under the declared label in %s", (title, text, days) => {
    expect(seasonClosures(title, text, labelled("Holiday Closures")).map(([day]) => day)).toEqual(
      days,
    );
    // A city's page may list its offices' closures in the same layout.
    expect(closed(text, title)).toEqual([]);
  });

  it("reads the holidays listed under what stops on them", () => {
    const holidays = "New Year\u2019s Day\nMemorial Day\nChristmas";
    expect(closed(holidays, "FAT does not operate on -")).toEqual(["2026-12-25", "2027-01-01"]);
    expect(closed(holidays, "FAT Route 9 does not operate on -")).toEqual([]);
  });

  it("reads a bare list of holidays as closed only for an agency that declares its label", () => {
    const holidays =
      "Holidays: New Years Eve, New Year\u2019s Day, Memorial Day, Thanksgiving, Thanksgiving Friday and Christmas Day and Eve.";
    expect(closed("[Details](https://example.test/)", holidays)).toEqual([]);
    expect(
      seasonClosures(holidays, "[Details](https://example.test/)", labelled("Holidays")).map(
        ([day]) => day,
      ),
    ).toEqual(["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"]);
  });

  it.each([
    "FAT will be closed (no Airporter services) on Friday, Dec. 25, 2026, Christmas Day.",
    "FAT will be closed on Friday, Dec. 25, 2026, New Year's Day.",
    "FAT will be closed 12/24/2026 - 1/31/2027.",
    "FAT will be closed 01/02/2027.",
    "If snow falls, FAT will be closed December 24 and 25.",
    "Regular schedule will run through Friday, 01/08/2027. FAT will be closed 12/25/2026.",
    "Affected Routes:\n9\nThere is no service on 12/25/2026.",
    "Dec. 25: No RIDE service.",
    "There will be no service from December 25.",
    "FAT will be closed on the following dates: - Thursday, December 24 Christmas Eve - Friday, December 25 Christmas Day until noon",
    "FAT will be closed on the following dates: Thursday, December 24 Christmas Eve Friday, December 25 Christmas Day Sunday, December 27 Winter Cleaning",
    "Christmas Day \u2013 Friday, December 25, 2026\nNo transit service will be provided, including Route 9 but not Route 1.",
    "Buses will stop running at 1:15 on Christmas Eve and we will be closed both Saturday and Sunday.",
    "Buses will stop running at 1:15 on Christmas Eve and our office will be closed both Friday and Saturday.",
    "Thursday, December 24, 2026, Christmas Day\n- No FAT services",
    "No Bus Service: Christmas Day (12/26) & New Years Day (1/1/27).",
    "If snow falls, FAT will not run on these holidays: Good Friday, Memorial Day, Christmas Day",
    "Christmas Eve Schedule - December 23, 2026\nNote: the 2:30 p.m. departure will NOT operate.\nNo Service on Christmas Day, December 25, 2026",
    "[EN ESPA\u00d1OL ABAJO]\nDec. 25: No bus service.\n------------\n24 de dic.: No habr\u00e1 servicio.",
  ])("closes nothing for %s", (text) => {
    expect(closed(text)).toEqual([]);
  });
});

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

  it.each([
    ["an unknown area", NOTICE.replace("HILL", "DESERT")],
    ["a route outside its area", NOTICE.replace("Lake Route 5", "Lake Route 2")],
    ["another line about the day", `${NOTICE}\nRoute 2 will run a limited schedule`],
  ])("closes nothing for %s", (_, text) => {
    expect(closed(text)).toEqual([]);
  });
});
