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
