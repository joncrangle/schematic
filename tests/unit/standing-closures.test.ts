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

describe("a yearly list of holidays without service", () => {
  const LIST =
    "Fictional Area Transit does not operate on New Year\u2019s Day, Memorial Day, Independence Day, Labor Day, Thanksgiving Day, or Christmas.";
  const POLICY =
    "Regular day service is provided on all other holidays.\nPlease note that when a holiday falls on a Sunday, the holiday is usually observed that Monday. If a holiday falls on a Saturday it may be observed either on the preceding Friday or the following Monday.";
  const list = (description: string): Partial<GenericAlert> => ({
    title: `${description.slice(0, 80)}\u2026`,
    description,
  });

  it.each(["2027-05-31", "2027-07-04", "2028-09-04", "2027-11-25"])(
    "closes the network on %s",
    (day) => {
      expect(activeAt(`${day}T17:00:00Z`, list(`${LIST}\n${POLICY}`))).toMatchObject([
        { id: "notice", kind: "information", severity: "normal" },
        { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
      ]);
    },
  );

  it("says nothing about 2027-05-24", () => {
    expect(activeAt(`${"2027-05-24"}T17:00:00Z`, list(`${LIST}\n${POLICY}`))).toMatchObject([
      { id: "notice", kind: "information", severity: "normal" },
    ]);
  });

  it.each(["2027-07-05", "2027-12-27"])(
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

  it("closes only the stated days after Attention Fictional Area Transit Riders:", () => {
    const days = ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"].filter(
      (day) =>
        closuresAt(`${day}T17:00:00Z`, greeted("Attention Fictional Area Transit Riders:")).length >
        0,
    );
    expect(days).toEqual(["2026-12-25", "2027-01-01"]);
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

  it("closes nothing: December 25, 2026: FAT elevators will not be in service due to the holiday", () => {
    const title = "December 25, 2026: FAT elevators will not be in service due to the holiday";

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

  it("closes the network on 2026-12-25", () => {
    const day = "2026-12-25";

    expect(closuresAt(`${day}T17:00:00Z`, listing(ROWS))).toMatchObject([
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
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

  it("closes the network on 2027-01-01", () => {
    const day = "2027-01-01";

    expect(activeAt(`${day}T17:00:00Z`, cityNotice(LINES), beside)).toMatchObject([
      { id: "notice", severity: "normal" },
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it.each([
    ["another agency's bullet", withBullet(BULLET.replace("The FAT and ", "The "))],
    ["a bullet about the agency", cityNotice([...LINES, "\u2022 FAT will be free on January 1."])],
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

  it.each(["2026-12-25", "2027-01-01"])("closes the network on %s", (day) => {
    expect(activeAt(`${day}T17:00:00Z`, whole)).toMatchObject([
      { id: "notice", severity: "normal" },
      { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
    ]);
  });

  it("closes nothing on Christmas for a station closed on the day", () => {
    const notice = article([SUSPENDS, ...WASTE.slice(1)]);

    expect(closuresAt("2026-12-25T17:00:00Z", notice)).toEqual([]);
  });
});

describe("a notice that all service is suspended on dates", () => {
  const closedDays = (description: string) =>
    ["12-23", "12-24", "12-25", "12-26", "12-31"].filter(
      (day) => closuresAt(`2026-${day}T17:00:00Z`, { title: description, description }).length > 0,
    );

  it("closes only the listed days", () => {
    expect(
      closedDays("All service will be suspended December 24, December 25 and January 1."),
    ).toEqual(["12-24", "12-25"]);
  });

  it.each([
    "All service except Route 5 will be suspended December 24.",
    "All service will be suspended December 24 at 3 p.m.",
    "All service will be suspended from December 24 through January 1.",
  ])("adds no full day for %s", (description) => {
    expect(closedDays(description)).toEqual([]);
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

  it("closes only the stated day under the title Shuttle Closure", () => {
    const description = NOTICE;

    expect(closed("Shuttle Closure", description, named)).toEqual(["2026-12-25"]);
  });

  it("closes nothing for an agency that hasn't declared the name", () => {
    expect(closed("Holiday Closure", NOTICE)).toEqual([]);
  });

  it("closes the stated range under a timetable of the weeks around it", () => {
    const timetable = [
      "December 19 \u2013 24, 2026 and January 2 \u2013 14, 2027",
      "All Campus Monday \u2013 Friday 7:00 am - 9:00 pm",
      "Saturday and Sunday No service",
      "All shuttle service ends at 2:00 p.m. on December 24.",
      "NO SHUTTLE SERVICE December 25, 2026 through January 1, 2027.",
      "Shuttle service resumes Saturday, January 2, at 9:00 a.m.",
    ].join("\n");

    expect(
      seasonClosures("SHUTTLE HOURS OF OPERATION", timetable, named).map(([day]) => day),
    ).toEqual(["2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"]);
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

  it.each(["2026-12-25", "2027-01-01", "2027-11-11"])(
    "closes the network on %s, under a line or a title",
    (day) => {
      for (const notice of [answer(), titled()])
        expect(activeAt(`${day}T17:00:00Z`, notice)).toMatchObject([
          { id: "notice", severity: "normal" },
          { id: `notice#date-${day}`, kind: "suspension", severity: "severe", scope: "network" },
        ]);
    },
  );

  it("reads none of the list for an opening line about one route", () => {
    const notice = answer(HOLIDAYS, "Route 5 is a seasonal route.");

    expect(activeAt("2026-12-25T17:00:00Z", notice)).toMatchObject([
      { id: "notice", severity: "degraded" },
    ]);
  });

  it.each([["a holiday that isn't known", answer([...HOLIDAYS, "Founders Day"])]])(
    "reads none of the list for %s",
    (_, notice) => {
      expect(activeAt("2026-12-25T17:00:00Z", notice)).toMatchObject([
        { id: "notice", severity: "degraded" },
      ]);
    },
  );
});

describe("a printed page's holiday list with a contact line under it", () => {
  const page = {
    title: "Holiday Schedule",
    description: [
      "Print Page",
      "Please note that Fictional Area Transit public transit buses will not operate on the following federal holidays:",
      "New Year Day",
      "Memorial Day",
      "Thanksgiving Day",
      "Christmas Day",
      "For further information on holiday schedules, please contact the Fictional Area Transit at 716-555-0100 Ext. 30",
    ].join("\n"),
  };

  it.each(["2026-12-25", "2027-01-01"])("closes the network on %s", (day) => {
    expect(closuresAt(`${day}T17:00:00Z`, page)).toMatchObject([
      { id: `notice#date-${day}`, severity: "severe", scope: "network" },
    ]);
  });
});

describe("holidays a schedule page excepts from regular hours", () => {
  const manifest = { ...agency, name: "Fictional Express" };
  const page = (row: string) => ({
    title: "System Map",
    description: [
      "Schedules show weekday service, except on select holidays.",
      "Fictional Express runs regular hours Monday through Friday, except on the following holidays.",
      "New Year's Day | January 1, 2027",
      row,
      "Weather or other events may impact service.",
    ].join("\n"),
  });
  const closedOn = (day: string, row: string) =>
    closuresAt(`${day}T17:00:00Z`, page(row), manifest).map(({ severity }) => severity);

  it("closes a listed day, and none of a table with a row it can't read", () => {
    expect(closedOn("2027-01-01", "Christmas Day | December 25, 2027")).toEqual(["severe"]);
    expect(closedOn("2027-01-01", "Christmas Eve | ends at noon")).toEqual([]);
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
});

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

  it("reads the days in brackets beside the holidays without bus service", () => {
    const rows =
      "New Years Day (January 1st)\nMemorial Day (Last Monday in May)\nChristmas Day (December 25th)";
    const title = "NO BUS SERVICE \u2013 Customer Service Center Closed";
    expect(closed(rows, title)).toEqual(["2026-12-25", "2027-01-01"]);
    expect(closed(rows.replace("in May", "in June"), title)).toEqual([]);
  });

  it("closes only the holidays named beside a mistyped weekday and a Spanish copy", () => {
    const title =
      "FAT | NO SERVICE Christmas Day & New Year's Day/ NO HAY SERVICIO el D\u00eda de Navidad y D\u00eda de A\u00f1o Nuevo \u{1f381}";
    const text =
      "In observance of the Christmas and New Year's Day holidays, there will be no service on Thursday, December 25, 2026 and Friday, January 1, 2027.\n\nEn observanca del los festivos de Navidad y A\u00f1o Nuevo, no habr\u00e1 servicio de autob\u00fas el Jueves, 25 de Diciembre de 2026 y Viernes, 1 de Enero.";
    expect(closed(text, title)).toEqual(["2026-12-25", "2027-01-01"]);
    // Between them the notice says that service runs.
    expect(activeAt("2026-12-28T17:00:00Z", { title, description: text }, manifest)).toMatchObject([
      { severity: "normal" },
    ]);
    expect(closed(text.replaceAll("25", "26"), title)).toEqual([]);
  });

  it("reads holidays one to a line under the declared heading", () => {
    const title = "No service provided on:";
    const text = `New Year\u2019s Day\nEaster Day\nChristmas Day`;
    expect(closed(text, title)).toEqual([]);
    expect(
      seasonClosures(title, text, labelled("No service provided on")).map(([day]) => day),
    ).toEqual(["2026-12-25", "2027-01-01"]);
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
    "Affected Routes:\n9\nThere is no service on 12/25/2026.",
    "There will be no service from December 25.",
    "FAT will be closed on the following dates: - Thursday, December 24 Christmas Eve - Friday, December 25 Christmas Day until noon",
    "FAT will be closed on the following dates: Thursday, December 24 Christmas Eve Friday, December 25 Christmas Day Sunday, December 27 Winter Cleaning",
    "Christmas Day \u2013 Friday, December 25, 2026\nNo transit service will be provided, including Route 9 but not Route 1.",
    "Buses will stop running at 1:15 on Christmas Eve and we will be closed both Saturday and Sunday.",
    "Buses will stop running at 1:15 on Christmas Eve and our office will be closed both Friday and Saturday.",
    "Thursday, December 24, 2026, Christmas Day\n- No FAT services",
    "FAT will be closed 12/24/2026 - 1/31/2027.",
  ])("closes nothing for %s", (text) => {
    expect(closed(text)).toEqual([]);
  });
});

describe("closed days given as numbers, beside the agency's own name", () => {
  const read = (
    description: string,
    days: readonly string[],
    country = "us",
    startsAt = "2026-12-18T05:00:00Z",
  ) =>
    days.map((day) => {
      const active = activeAt(
        `${day}T17:00:00Z`,
        // A board cuts the text short to make the title.
        { title: description.slice(0, 100), description, startsAt: at(startsAt) },
        { ...agency, timezone: "America/New_York", jurisdiction: { country } },
      );
      return active.some(({ severity, scope }) => severity === "severe" && scope === "network");
    });
  const SEASON = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2027-01-01"];

  it.each<[string, readonly string[], readonly boolean[], string?]>([
    [
      "Christmas Eve & Christmas Day Holiday Closure\nFAT will not run trips after 8PM on 12/24. No bus service on 12/25. Regular service will resume 12/26.",
      SEASON,
      [false, false, true, false, false],
    ],
    [
      "New Year\u2019s Eve & New Year\u2019s Day Holiday Closure\nFAT will operate regular service on 12/31. No bus service on 1/1. Regular service will resume 1/2.",
      ["2026-12-31", "2027-01-01", "2027-01-02"],
      [false, true, false],
    ],
    [
      "Presidents\u2019 Day Holiday Closure \nThere is no FAT bus service on Monday, February 15. Regular service will resume Tuesday, February 16.",
      ["2027-02-14", "2027-02-15", "2027-02-16"],
      [false, true, false],
      "2027-02-08T05:00:00Z",
    ],
    [
      "Thanksgiving & Day After Thanksgiving Holiday Closure\nThere is no FAT bus service on 11/25 and 11/26. Regular weekend service will resume 11/27.",
      ["2027-11-24", "2027-11-25", "2027-11-26", "2027-11-27"],
      [false, true, true, false],
      "2027-11-15T05:00:00Z",
    ],
  ])("closes only the stated days of %s", (text, days, closed, startsAt) => {
    expect(read(text, days, "us", startsAt)).toEqual(closed);
  });

  it("takes the order of the numbers from the country, and leaves one that could be either", () => {
    const closed = (text: string, country: string) =>
      seasonClosures("Holiday Schedule", text, { ...agency, jurisdiction: { country } }).map(
        ([day]) => day,
      );
    expect(closed("No bus service on 12/25 and 1/1.", "us")).toEqual(["2026-12-25", "2027-01-01"]);
    expect(closed("No bus service on 25/12.", "ca")).toEqual(["2026-12-25"]);
    expect(closed("No bus service on 25/12.", "us")).toEqual([]);
    const second = { ...agency, alertInterpretation: { ...interpretation, lineIds: ["7", "9"] } };
    const readIn = (country: string) =>
      seasonClosures("Holiday Schedule", "No bus service on 1/2.", {
        ...second,
        jurisdiction: { country },
      }).map(([day]) => day);
    expect(readIn("us")).toEqual(["2027-01-02"]);
    expect(readIn("ca")).toEqual([]);
  });

  it.each([
    ["two of its own routes", "No bus service on 1/2."],
    ["part of the day", "FAT will not run trips after 8PM on 12/25."],
    ["part of the service", "There is no FAT Express bus service on 12/25."],
    ["a place", "No bus service on 12/25 to Harbor Point."],
    ["a return", "Regular service resumes 12/25."],
    ["a fraction", "No bus service 1/1 mile from the depot."],
    ["service on the day", "No bus service on 12/25. Route 9 will run on 12/25."],
  ])("closes no day for %s", (_, text) => {
    expect(seasonClosures("Holiday Schedule", text)).toEqual([]);
  });
});

describe("an agency named beside offices that close", () => {
  const OFFICES = "FAT and city offices will be closed on December 25.";
  const closed = (text: string, title = "Holiday Schedule") =>
    seasonClosures(title, text).map(([day]) => day);

  it.each([
    ["offices it shares with its city", OFFICES],
    [
      "several owners and places",
      "FAT, city and county facilities and lobby are closed December 25.",
    ],
    ["its own customer service", "FAT customer service and offices will be closed on December 25."],
  ])("closes nothing for %s", (_, text) => {
    expect(closed(text)).toEqual([]);
    expect(closed(text, OFFICES)).toEqual([]);
  });

  it.each([
    ["itself with its offices", "FAT and its offices will be closed on December 25."],
    ["its service with offices", "FAT service and offices will be closed on December 25."],
    ["offices that may not be all that closes", "FAT and offices will be closed on December 25."],
    ["a loss beside shared offices", `${OFFICES} No bus service on December 25.`],
  ])("closes the network for %s", (_, text) => {
    expect(closed(text)).toEqual(["2026-12-25"]);
    expect(closed(text, OFFICES)).toEqual(["2026-12-25"]);
  });

  it("takes shared offices as a closure when the title says that service stops", () => {
    expect(closed(OFFICES, "No service")).toEqual(["2026-12-25"]);
  });
});

describe("a loss without a day, after a sentence that closes one", () => {
  const OFFICES = "FAT and city offices will be closed on December 25.";
  const LOSS = "There will be no bus service.";
  const closed = (text: string, manifest?: Partial<AgencyManifest>) =>
    seasonClosures("Holiday Schedule", text, manifest).map(([day]) => day);

  it.each([
    ["shared offices", `${OFFICES} ${LOSS}`],
    ["its own offices", `Our offices will be closed on Christmas Day. ${LOSS}`],
    ["the city's offices", `City offices will be closed on 12/25. ${LOSS}`],
    ["the agency", `FAT will be closed on Friday, December 25, 2026. ${LOSS}`],
    ["a loss that points back", `${OFFICES} Buses will not run that day.`],
    ["a return the day after", `${OFFICES} ${LOSS} Service resumes December 26.`],
  ])("takes the day of %s", (_, text) => {
    expect(closed(text)).toEqual(["2026-12-25"]);
  });

  it("takes both days", () => {
    const text = `Our offices will be closed on December 25 and January 1. ${LOSS}`;
    expect(closed(text)).toEqual(["2026-12-25", "2027-01-01"]);
  });

  it("closes an agency named after its city's offices", () => {
    expect(closed("City offices and FAT will be closed on December 25.")).toEqual(["2026-12-25"]);
  });

  it.each([
    ["service running", `${OFFICES} Buses will run a regular schedule. ${LOSS}`],
    ["service running after it", `${OFFICES} ${LOSS} Buses will run a regular schedule.`],
    ["an early finish", `${OFFICES} Service ends at 6 p.m. on December 24. ${LOSS}`],
    ["another day", `${OFFICES} Offices reopen December 26. ${LOSS}`],
    ["a route", `${OFFICES} Route 5 will not run. ${LOSS}`],
    ["a new line", `${OFFICES}\n${LOSS}`],
    ["a heading", `${OFFICES}\nWeekends\n${LOSS}`],
    ["an open day", `FAT will run on December 25. ${LOSS}`],
    ["a closed route", `Route 5 will be closed on December 25. ${LOSS}`],
    ["a closed stop", `The transit center will be closed on December 25. ${LOSS}`],
    ["another agency", `Harbor Transit will be closed on December 25. ${LOSS}`],
    ["a range", `FAT and city offices will be closed December 25 through January 1. ${LOSS}`],
    ["part of the day", `${OFFICES} There will be no bus service after 6 p.m.`],
    ["a place", `${OFFICES} There will be no bus service at the transit center.`],
    ["one route's loss", `${OFFICES} There will be no bus service on Route 5.`],
    ["other days", `${OFFICES} There will be no bus service on Sundays.`],
    ["a condition", `${OFFICES} If it snows, there will be no bus service.`],
  ])("carries no day across %s", (_, text) => {
    expect(closed(text)).toEqual([]);
  });

  it("keeps an agency with trains open when only its buses stop", () => {
    expect(closed(`${OFFICES} ${LOSS}`, { ...agency, modes: ["rail", "bus"] })).toEqual([]);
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
