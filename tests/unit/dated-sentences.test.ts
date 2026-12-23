import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyManifest, AlertInterpretationConfig } from "~/agencies/types";
import { datedNotices } from "~/domain/alerts/statedClosures";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

const at = (iso: string) => Date.parse(iso);
const dated: AlertInterpretationConfig = { datedSentencesTimezone: "America/New_York" };
const recorded: AlertInterpretationConfig = {
  ...dated,
  statedClosures: [
    { date: "2027-01-01", text: "No buses on New Year's Day.", url: "https://example.com/news" },
  ],
};
const EVE_AND_DAY =
  "On New Year's Eve, Thursday, December 31, 2026, Fictional County Transit will operate a Saturday schedule. There will be no service on New Year's Day, Friday, January 1, 2027.";

const notice: GenericAlert = {
  id: "holiday",
  title: "New Year's Eve and New Year's Day service",
  description: EVE_AND_DAY,
  effect: "REDUCED_SERVICE",
  agencyWide: true,
  startsAt: at("2026-12-20T05:00:00Z"),
  endsAt: at("2027-01-05T05:00:00Z"),
  updatedAt: at("2026-12-20T05:00:00Z"),
};

function snapshotAt(
  now: number,
  alerts: readonly GenericAlert[],
  interpretation: AlertInterpretationConfig = dated,
) {
  return interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [...alerts],
    },
    { agencyId: "fictional", now, interpretation, timeZone: "America/New_York" },
  );
}

it("names a closed day by its date in every source that suspends all service on it alone", () => {
  const oneDay = {
    agencyWide: true as const,
    startsAt: at("2027-01-01T05:00:00Z"),
    endsAt: at("2027-01-02T05:00:00Z"),
    updatedAt: at("2026-12-20T05:00:00Z"),
  };
  const effect = "NO_SERVICE";
  const alerts: GenericAlert[] = [
    { ...oneDay, id: "calendar", title: "No Service (1/1/2027)", effect, partialSourceOnly: true },
    { ...oneDay, id: "feed", title: "Suspended", effect },
    { ...oneDay, id: "effect-only", title: "Bridge works", effect, partialSourceOnly: true },
  ];
  const now = at("2027-01-01T17:00:00Z");
  const read = interpretSnapshot(
    {
      header: { version: "2.0", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts,
    },
    {
      agencyId: "fictional",
      now,
      interpretation: dated,
      timeZone: "America/New_York",
      closedDays: { outdatedIds: new Set() },
    },
  );
  const day = { namespace: "stated-closure", value: "2027-01-01" };
  expect(read.alerts.map(({ id, incidentIdentity }) => [id, incidentIdentity])).toEqual([
    ["calendar", day],
    ["feed", day],
    ["effect-only", undefined],
  ]);
});

const recordedAgency = { alertInterpretation: recorded, name: "Fictional County Transit" };
/** The recorded closure's agency with its only page refusing the server. */
const failing = (now: string) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "web",
          url: "https://example.com/news",
          parser: "notice-blocks",
          noticeBlocks: { block: ".notice" },
          coverage: "partial",
          partialOnFailure: true,
          retireWhileFailed: true,
        },
      ],
      fetch: (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch,
      now: () => at(now),
      timeZone: "America/New_York",
      manifest: recordedAgency,
      hostingTarget: "cloudflare",
    }),
  );

const read = (
  now: string,
  overrides: Partial<GenericAlert> = {},
  interpretation?: AlertInterpretationConfig,
) =>
  snapshotAt(at(now), [{ ...notice, ...overrides }], interpretation).alerts.map(
    ({ id, lifecycle, severity }) => [id, lifecycle, severity],
  );

const EVE = "holiday#date-2026-12-31";
const DAY = "holiday#date-2027-01-01";

it("rates each day of a two-day holiday notice on its own at 2026-12-31T05:00:00Z", () => {
  const eve = ["active", "degraded"];
  const day = ["upcoming", "normal"];

  expect(read("2026-12-31T05:00:00Z")).toEqual([
    [EVE, ...eve],
    [DAY, ...day],
  ]);
});

it("leaves the notice whole for an agency that has not opted in", () => {
  expect(read("2026-12-31T17:00:00Z", {}, {})).toEqual([["holiday", "active", "severe"]]);
});

describe("a board whose title is the notice's own text", () => {
  const text =
    "Fictional Transit will operate weekend service Thu Dec 24 for Christmas Eve. There will be no service Fri Dec 25 for Christmas Day. Service resumes Sat Dec 26.";
  const copies: GenericAlert[] = [
    { ...notice, id: "feed", title: text, description: undefined, effect: "UNKNOWN_EFFECT" },
    { ...notice, id: "board", title: text.slice(0, 98), description: text, effect: 8 },
  ];

  it("titles each day with its sentence and merges both copies", () => {
    const { alerts } = snapshotAt(at("2026-12-22T17:00:00Z"), copies);

    expect(
      alerts.map(({ title, description, lifecycle, startsAt }) => ({
        title,
        description,
        lifecycle,
        startsAt,
      })),
    ).toEqual([
      {
        title: "Fictional Transit will operate weekend service Thu Dec 24 for Christmas Eve.",
        description: text,
        lifecycle: "upcoming",
        startsAt: at("2026-12-24T05:00:00Z"),
      },
      {
        title: "There will be no service Fri Dec 25 for Christmas Day.",
        description: text,
        lifecycle: "upcoming",
        startsAt: at("2026-12-25T05:00:00Z"),
      },
    ]);
  });
});

describe("a notice that is not plain", () => {
  it.each<[string, Partial<GenericAlert>]>([
    ["states its own effect", { effect: "DETOUR" }],
    ["names an impossible date", { description: "No service on February 30, 2027." }],
    ["states its own impact period", { impactPeriods: [{ startsAt: notice.startsAt }] }],
  ])("keeps one notice on its feed period when it %s", (_name, overrides) => {
    const now = "2026-12-22T17:00:00Z";

    expect(read(now, overrides)).toEqual(read(now, overrides, {}));
    expect(read(now, overrides)).toEqual([["holiday", "active", expect.any(String)]]);
  });
});

describe("a holiday notice posted days ahead", () => {
  const twoDays =
    "There will be no bus service on Christmas Day (Friday, December 25th) and New Years Day ( Friday, January 1st).";
  const posted = {
    title: "Holiday Service: Christmas & New Year",
    effect: "UNKNOWN_EFFECT",
    startsAt: at("2026-12-18T20:00:00Z"),
    updatedAt: at("2026-12-18T20:00:00Z"),
    endsAt: undefined,
  };
  const twoDayTitle = "No Service on Christmas Day (December 25th) and New Years Day (January 1st)";
  const lossRule: AlertInterpretationConfig = {
    rules: [
      {
        raisesOnly: true,
        match: { textPatterns: ["\\bno (bus )?service\\b", "\\bwill not be running\\b"] },
        result: { kind: "suspension", severity: "severe" },
      },
    ],
  };
  /** The days, of the 20 from its posting, that a notice is a severe loss. */
  const lossDays = (overrides: Partial<GenericAlert>) =>
    Array.from({ length: 20 }, (_, day) => at("2026-12-18T21:00:00Z") + day * 86_400_000)
      .filter((now) =>
        snapshotAt(now, [{ ...notice, ...posted, ...overrides }], {
          ...lossRule,
          ...dated,
        }).alerts.some(
          ({ lifecycle, kind, severity }) =>
            lifecycle === "active" && kind === "suspension" && severity === "severe",
        ),
      )
      .map((now) => new Date(now).toISOString().slice(5, 10));

  it.each<[string, Partial<GenericAlert>, string[]]>([
    ["two dates in one sentence", { title: twoDayTitle, description: twoDays }, ["12-25", "01-01"]],
    [
      "a weekday before a numeric date, then a phone number",
      {
        title: "Holiday notice",
        description:
          "ALL ROUTES WILL NOT BE RUNNING ON CHRISTMAS DAY FRIDAY 12/25/26.  555.010.5550.",
      },
      ["12-25"],
    ],
  ])("is a loss only on the days it names when it states %s", (_name, overrides, days) => {
    expect(lossDays(overrides)).toEqual(days);
  });

  it.each<[string, Partial<GenericAlert>]>([
    ...[
      "All offices and buses will be closed.",
      "All buses and customer service centers will be closed.",
      "The downtown terminal will be closed.",
      "The bus station customer service center will be closed.",
      "Customer service offices and Route 5 will be closed.",
      "Administrative offices will be closed until further notice.",
    ].map((closure): [string, Partial<GenericAlert>] => [
      closure,
      { description: `No service on Christmas Day. ${closure}` },
    ]),
  ])("stays whole on its feed times: %s", (_name, overrides) => {
    const at = (overrides.updatedAt ?? posted.updatedAt) + 60_000;
    const readWith = (interpretation: AlertInterpretationConfig) =>
      snapshotAt(at, [{ ...notice, ...posted, ...overrides }], interpretation).alerts;

    expect(readWith(dated)).toEqual(readWith({}));
    expect(readWith(dated)).toMatchObject([{ id: "holiday", lifecycle: "active" }]);
  });
});

describe("a full closure stated in a notice that can't be split", () => {
  const mixed =
    "Happy Holidays from Fictional Transit! We are closed only on December 25th and January 1, 2027. December 24 and 31 we run until 7pm and we will not have Nightline Bus Service. See www.example.com for holiday hours of bus service. Be safe and thank you for riding Fictional Transit!";
  const board: GenericAlert = {
    id: "board",
    title: mixed.slice(0, 98),
    description: mixed,
    effect: 8,
    agencyWide: true,
    stopScoped: false,
    startsAt: at("2026-12-01T05:00:00Z"),
    endsAt: at("2027-01-02T05:00:00Z"),
    updatedAt: at("2026-12-01T05:00:00Z"),
  };
  const machine: GenericAlert = {
    ...board,
    id: "machine",
    title: mixed,
    description: undefined,
    effect: "UNKNOWN_EFFECT",
    stopScoped: undefined,
  };
  /** Rates closure wording as mild, so only the stated closure itself can read severe. */
  const mild: AlertInterpretationConfig = {
    rules: [
      {
        priority: 500,
        match: { textPatterns: ["\\b(closed|service|christmas|december|january)\\b"] },
        result: { kind: "delay", severity: "degraded" },
      },
    ],
  };
  const opted = { ...mild, ...dated };
  const added = (now: string, alerts: readonly GenericAlert[], config = opted) =>
    snapshotAt(at(now), alerts, config).alerts.filter(({ id }) => id.includes("#date-"));
  const addedDays = (overrides: Partial<GenericAlert>, config = opted) =>
    added("2026-12-22T17:00:00Z", [{ ...board, title: "Holiday service", ...overrides }], config)
      .map(({ startsAt }) => new Date(startsAt).toISOString().slice(0, 10))
      .sort();

  const endingEarly = (now: string, description: string, config = dated) =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: at(now) },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [{ ...board, title: "Holiday service hours", description, effect: undefined }],
      },
      {
        agencyId: "fictional",
        now: at(now),
        interpretation: config,
        manifest: {
          name: "Fictional Area Transit",
          shortName: "FAT",
          modes: ["bus"],
          alertInterpretation: config,
        },
      },
    ).alerts;

  it("suspends the network only on each stated day at 2027-01-01T17:00:00Z", () => {
    const now = "2027-01-01T17:00:00Z";
    const suspended = ["2027-01-01T05:00:00.000Z"];

    const { alerts } = snapshotAt(at(now), [board, machine], opted);

    expect(
      alerts
        .filter((alert) => alert.lifecycle === "active" && alert.severity === "severe")
        .map(({ kind, scope, startsAt }) => [kind, scope, new Date(startsAt).toISOString()]),
    ).toEqual(suspended.map((day) => ["suspension", "network", day]));
    // Both copies add one closure a day, and read as they would without the setting.
    const isAdded = ({ id }: { readonly id: string }) => id.includes("#date-");
    expect(alerts.filter(isAdded)).toHaveLength(2);
    expect(alerts.filter((alert) => !isAdded(alert))).toEqual(
      snapshotAt(at(now), [board, machine], mild).alerts,
    );
  });

  it("titles the closure with its sentence and shows the whole notice", () => {
    expect(added("2026-12-22T17:00:00Z", [board, machine])).toMatchObject([
      {
        lifecycle: "upcoming",
        title: "We are closed only on December 25th and January 1, 2027.",
        description: mixed,
      },
      { lifecycle: "upcoming", description: mixed },
    ]);
  });

  it("adds only the day a partial Spanish copy also gives", () => {
    const description =
      "There will be no bus service on December 25 and January 1. No habrá servicio de autobús el día de Navidad (25 de diciembre).";

    expect(addedDays({ description })).toEqual(["2026-12-25"]);
  });

  describe("worded around the agency's own name", () => {
    const agency = { name: "Fictional Transit Authority", shortName: "Fictional" };
    const daysFor = (
      description: string,
      overrides: Partial<GenericAlert> = {},
      now = "2026-12-22T17:00:00Z",
    ) =>
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: at(now) },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [
            {
              ...board,
              title: "Holiday service",
              description,
              startsAt: 0,
              endsAt: undefined,
              updatedAt: at(now),
              ...overrides,
            },
          ],
        },
        {
          agencyId: "fictional",
          now: at(now),
          manifest: { ...agency, modes: ["bus"], alertInterpretation: dated },
        },
      )
        .alerts.filter(({ id }) => id.includes("#date-"))
        // Days in a row share one card, so each day it covers is listed.
        .flatMap(({ startsAt, endsAt }) =>
          Array.from({ length: Math.ceil((endsAt! - startsAt) / 86_400_000) }, (_, day) =>
            new Date(startsAt + day * 86_400_000).toISOString().slice(0, 16),
          ),
        )
        .sort();
    const [EVE_24, DAY_25, DAY_1] = [
      "2026-12-24T05:00",
      "2026-12-25T05:00",
      "2027-01-01T05:00",
    ] as const;

    it.each<[string, string[]]>([
      [
        "Fictional Announces 2026 Holiday Service Changes (download as a PDF) Fictional will be closed and no services will operate on the following days: Friday, December 25 – Christmas Day Friday, January 1, 2027 – New Year’s Day Local Routes & Rides on Demand Holiday Service Changes Fictional will close early on: Thursday, […]",
        [DAY_25, DAY_1],
      ],
      ["There will be no FTA service on December 25. Have a great season.", [DAY_25]],
      ["There are no FTA Services on December 25,2026.", [DAY_25]],
      [
        "There will be no transit service on Christmas Day (December 25) or New Year’s Day (January 1).\nOn Boxing Day (December 26), transit will operate on a Sunday service schedule, with an earlier start time of 7 a.m.",
        [DAY_25, DAY_1],
      ],
      [
        "Fictional will close early at 6:30 PM on Christmas Eve, 12/24, and be closed on Christmas Day, 12/25. Services will resume on Saturday for normal operating hours.",
        [DAY_25],
      ],
    ])("adds each closed day of %j", (description, days) => {
      expect(daysFor(description)).toEqual(days);
    });

    it("keeps a closed day whose sentence also names the day before it", () => {
      const description = "No service on Christmas Eve and Christmas Day. Have a great season.";

      expect(daysFor(description, {}, "2026-12-25T17:00:00Z")).toEqual([EVE_24, DAY_25]);
    });

    it.each([
      "Fictional will be closed on the following days: Friday, December 25 – New Year's Day",
      "There will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026.\nDecember 25, 2026\nSunday schedule",
      "The Harbor Station will close early at 6:30 PM on Christmas Eve, 12/24, and be closed on Christmas Day, 12/25.",
    ])("adds nothing for %j", (description) => {
      expect(daysFor(description)).toEqual([]);
    });
  });

  describe("a card whose own wording reads as a suspension", () => {
    const both = {
      title: "No Service on Christmas Day or New Year\u2019s Day",
      description:
        "All Routes\nAll Fictional Transit services will not operate on Friday, December 25, 2026, or Friday, January 1, 2027, in observance of Christmas Day and New Year\u2019s Day. Christmas Eve and New Year\u2019s Eve both have regular service hours. Happy Holidays!\n12/25/26 - 1/2/27\n[Details](https://www.example.com/announcements)",
    };
    const FARES =
      "Fictional Transit is making it easier to get around with three free-fare periods.\nPassengers who already ride fare-free should continue to show their identification cards.\nGet free rides on all fixed-route services and The Micro Bus for the entire month of December 1\u201331, 2026!";
    const HEADING = "Note the following holiday service schedule exceptions:";
    const ROWS =
      "- Thursday, December 24th | Sunday Service Schedule\n- Friday, December 25th | No Service\n- Thursday, December 31st | Sunday Service Schedule";
    const listed = {
      title: "Free Fare Schedule for December 2026",
      description: `${FARES}\n${HEADING}\n${ROWS}\n[Details](https://www.example.com/fares)`,
    };
    const HEADED =
      "Saturday service on December 24, 2026 *Ending at 7pm\nNO SERVICE on December 25, 2026\nSaturday service on January 1, 2027\n[Details](https://www.example.com/alerts)";
    const lowered: AlertInterpretationConfig = {
      ...dated,
      rules: [
        {
          match: { sourceField: "closedDaysRead", sourceValue: true },
          result: { kind: "delay", severity: "degraded" },
        },
      ],
    };
    const ratings = (
      now: string,
      overrides: Partial<GenericAlert>,
      agency: Partial<AgencyManifest> = {},
    ) =>
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: at(now) },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [
            {
              ...board,
              effect: undefined,
              startsAt: 0,
              endsAt: undefined,
              updatedAt: at(now),
              ...overrides,
            },
          ],
        },
        {
          agencyId: "fictional",
          now: at(now),
          manifest: {
            name: "Fictional Transit",
            modes: ["bus"],
            alertInterpretation: lowered,
            ...agency,
          },
        },
      )
        .alerts.filter(({ lifecycle }) => lifecycle === "active")
        .map(({ id, severity }) => `${id.split("#date-")[1] ?? "notice"} ${severity}`);

    it.each<[string, string[], string[]]>([["2026-12-26T05:00:00Z", [], []]])(
      "suspends only the closed days and stays a warning at %s",
      (now, bothDays, listedDays) => {
        expect(ratings(now, both).sort()).toEqual([...bothDays, "notice degraded"]);
        expect(ratings(now, listed).sort()).toEqual([...listedDays, "notice degraded"]);
      },
    );

    it.each<[string, Partial<GenericAlert>]>([
      ["another agency", { ...both, description: both.description.replace("Fictional", "Other") }],
      [
        "a posted range that isn't the last line",
        {
          ...both,
          description: both.description.replace("12/25/26", "12/24/26 - 1/2/27\nHello.\n12/25/26"),
        },
      ],
      [
        "posted days that miss a closed day",
        { ...both, description: both.description.replace("12/25/26 -", "12/28/26 -") },
      ],
      ["a title about a route", { ...both, title: "Route 5: No Service on Christmas Day" }],
      ...(
        [
          ["a route on the closed day", "No Service", "No Service on Route 5"],
          ["a wrong weekday", "Friday, December 25th", "Thursday, December 25th"],
          ["a later exception", "\n[Details]", "\nThe Micro Bus will operate.\n[Details]"],
          ["a heading for one route", "Note the", "Route 5: note the"],
          ["fares on the closed day", "three free-fare periods", "free rides on Christmas Day"],
          [
            "a month's fares that name the day",
            "31, 2026!",
            "31, 2026, and free rides on December 25!",
          ],
          ["wording about what runs", "three free-fare periods", "free rides. Shuttles run daily"],
        ] as const
      ).map(([name, from, to]): [string, Partial<GenericAlert>] => [
        name,
        { ...listed, description: listed.description.replace(from, to) },
      ]),
      [
        "days under a heading that names one route",
        { title: "Holiday Hours", description: `Route 5 will operate:\n${HEADED}` },
      ],
      ["a title about one service", { ...listed, title: "Micro Bus Schedule for December 2026" }],
    ])("stays severe with %s", (_name, overrides) => {
      expect(ratings("2026-12-25T17:00:00Z", overrides)).toEqual(["notice severe"]);
    });

    describe("pointing to a page for details", () => {
      const pointed = {
        title: "HOLIDAY SERVICE",
        description:
          "Reduced services on Christmas Eve. No service on Christmas Day. Details: example.org/holidays",
      };

      it.each<[string, Partial<GenericAlert>]>([
        ["a title about a stop", { title: "HOLIDAY SERVICE AT MAIN STREET STOP" }],
        [
          "details that name a route",
          { description: `${pointed.description}\nDetails: Route 5 runs` },
        ],
      ])("stays severe with %s", (_name, overrides) => {
        expect(ratings("2026-12-23T17:00:00Z", { ...pointed, ...overrides })).toEqual([
          "notice severe",
        ]);
      });
    });

    describe("joining a closed day to an early end", () => {
      const EARLY =
        "FICTIONAL WILL END SERVICES EARLY DUE TO THE HOLIDAY, BUS SERVICE ROUTES WILL STOP AT 3PM ON THURSDAY DECEMBER 24TH, 2026";
      const STOPS =
        "1-3-1 STOPS AT THE HUB AT 2:54 PM\n4-1 53RD ST. HUB AT 3:15PM\n4-2 MAIN ST HUB\n7-10-1 2ND & OAK AT 3:14PM\nHARBOR ROUTE STOPS AT MAIN ST. HUB AT 3:13PM";
      const joined = {
        title: "CHRISTMAS HALF- DAY EARLY SERVICE TERMINATION",
        description: `${EARLY} AND WE WILL BE CLOSED ON CHRISTMAS DAY.\n${STOPS}\nANY QUESTION, PLEASE CALL US AT 555-010-0151`,
        effect: "REDUCED_SERVICE",
        startsAt: at("2026-12-21T16:00:00Z"),
        // The feed's own period ends before the closed day does.
        endsAt: at("2026-12-26T02:00:00Z"),
      };
      const joinedOn = (now: string, from = "", to = "") =>
        ratings(
          now,
          { ...joined, description: joined.description.replace(from, to) },
          { shortName: "Fictional" },
        ).sort();

      it.each<[string, string[]]>([["2026-12-26T04:59:00Z", ["2026-12-25 severe"]]])(
        "suspends the whole closed day at %s",
        (now, expected) => {
          expect(joinedOn(now)).toEqual(expected);
        },
      );

      it("also reads ON CHRISTMAS DAY as FRIDAY, DECEMBER 25, 2026", () => {
        expect(
          joinedOn("2026-12-25T17:00:00Z", "ON CHRISTMAS DAY", "FRIDAY, DECEMBER 25, 2026"),
        ).toContain("2026-12-25 severe");
      });
    });

    describe("listing each route's hours on another day", () => {
      const HOURS =
        "The full service schedule is as follows:\nRoute 1 will operate until about 8:15pm, with the last trip leaving Main Street at 7:13pm.\nRoute 2 will operate as scheduled.\nThe Harbor Line will end at 7:45pm.";
      const OFFICES = "All Fictional offices will be closed on Christmas Day (December 25th).";
      const EVE =
        "Riders should note that service on Thursday, December 24th (Christmas Eve) will end earlier than originally scheduled.";

      const hours = [
        "Routes Affected: 1 2 4",
        "Effective Date: 12/15/26",
        "Fictional announces schedule changes for the 2026 Holiday season.",
        EVE,
        HOURS,
        OFFICES,
        "There will be no service on Christmas Day.",
      ].join("\n");
      const agency: Partial<AgencyManifest> = {
        shortName: "Fictional",
        alertInterpretation: { ...lowered, lineIds: ["1", "2", "3", "4"] },
      };
      const hoursOn = (now: string, description = hours) =>
        ratings(now, { title: "Holiday Service Update", description }, agency).sort();

      it.each<[string, string[]]>([
        ["2026-12-23T17:00:00Z", []],
        ["2026-12-24T17:00:00Z", []],
        ["2026-12-25T17:00:00Z", ["2026-12-25 severe"]],
        ["2027-02-20T17:00:00Z", []],
      ])("suspends only the closed day at %s", (now, days) => {
        expect(hoursOn(now)).toEqual([...days, "notice degraded"]);
      });

      it.each<[string, string, string]>([
        ["offices with no end", OFFICES, "Our offices will be closed until further notice."],
        ["hours for no day", `${EVE}\n`, ""],
      ])("stays severe with %s", (_name, from, to) => {
        const changed = hours.replace(from, to);
        expect(changed).not.toBe(hours);
        expect(hoursOn("2026-12-23T17:00:00Z", changed)).toEqual(["notice severe"]);
      });

      it("stays severe after an unstated year's holiday", () => {
        const undatedNotice = hours.replace("Effective Date: 12/15/26\n", "");
        expect(hoursOn("2026-12-26T17:00:00Z", undatedNotice)).toEqual(["notice severe"]);
      });
    });

    it("reads days joined to a schedule by the agency's name", () => {
      const description =
        "Buses run a Sunday schedule on December 24 and Fictional will be closed on December 25 and January 1.";
      const agency = { shortName: "Fictional" };
      const on = (now: string) =>
        ratings(now, { title: "Holiday service", description }, agency).join();
      expect(on("2026-12-24T17:00:00Z")).not.toContain("severe");
      expect(on("2026-12-25T17:00:00Z")).toContain("2026-12-25 severe");
      expect(on("2027-01-01T17:00:00Z")).toContain("2027-01-01 severe");
    });
  });

  describe("read from a page", () => {
    const lossRule = (...textPatterns: [string, ...string[]]) => ({
      match: { sourceField: "closedDaysRead", sourceValue: true, textPatterns },
      result: { kind: "delay", severity: "degraded" } as const,
    });
    const CARD =
      '<div class="card"><h2>No Service on Christmas Day or New Year\u2019s Day</h2><p>All Routes</p><p>All Fictional Transit services will not operate on Friday, December 25, 2026, or Friday, January 1, 2027, in observance of Christmas Day and New Year\u2019s Day. Christmas Eve and New Year\u2019s Eve both have regular service hours. Happy Holidays!</p><p>12/25/26 - 1/2/27</p></div>';
    const ARTICLE =
      '<div class="card"><h1>Holiday Service Changes Rider Alert</h1><time>December 1, 2026</time><p>Some FT routes will stop service early on Christmas Eve \u2013 Thursday, December 24, 2026.<br /> There will be NO FT service and the FT Offices will be CLOSED on Christmas Day \u2013 Friday, December 25, 2026.</p><hr><p>There will be NO FT service and the FT Offices will be CLOSED on New Year\u2019s Day \u2013 Friday, January 1, 2027.</p><h3>View the FT Holiday Rider Alert below for the last departure time of each route that is ending service early.</h3><p><a href="/alert.pdf">FT Holiday Rider Alert (English)</a></p></div>';
    const CARD_RULE = lossRule(
      "^no service on christmas day or new year['\\u2019]s day all routes all fictional transit services will not operate on [^.]+\\. (?!.*\\b(?:no|not|suspen\\w*)\\b)",
    );

    const activeOn = async (
      now: string,
      card: string,
      rules: NonNullable<AlertInterpretationConfig["rules"]>,
    ) => {
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources: [
            {
              type: "web",
              parser: "notice-blocks",
              url: "https://www.example.com/news",
              language: "en",
              coverage: "partial",
              noticeBlocks: { block: ".card" },
            },
          ],
          fetch: (async () =>
            new Response(`<html><body>${card}</body></html>`, {
              headers: { "content-type": "text/html" },
            })) as unknown as typeof fetch,
          now: () => at(now),
          timeZone: "America/New_York",
          manifest: {
            name: "Fictional Transit",
            shortName: "FT",
            modes: ["bus"],
            alertInterpretation: { ...dated, rules },
          },
        }),
      );
      return snapshot.alerts
        .filter(({ lifecycle }) => lifecycle === "active")
        .map(({ id, severity }) => `${id.split("#date-")[1] ?? "notice"} ${severity}`)
        .sort();
    };

    it("suspends only the closed days of an article", async () => {
      const card = ARTICLE;
      const rules = [
        {
          match: { titleIncludes: ["holiday service changes"] },
          result: { kind: "delay", severity: "degraded" } as const,
        },
      ] as const;

      const open = ["notice degraded"];
      expect(await activeOn("2026-12-22T17:00:00Z", card, rules)).toEqual(open);
      expect(await activeOn("2026-12-25T17:00:00Z", card, rules)).toEqual([
        "2026-12-25 severe",
        ...open,
      ]);
      expect(await activeOn("2026-12-26T17:00:00Z", card, rules)).toEqual(open);
      expect(await activeOn("2027-01-01T17:00:00Z", card, rules)).toEqual([
        ...["2027-01-01 severe"],
        ...open,
      ]);
    });

    it("keeps a card with a second loss a suspension", async () => {
      const card = CARD.replace("Happy Holidays!", "Route 5 has no service today.");
      const rules = [CARD_RULE] as const;

      expect(await activeOn("2026-12-22T17:00:00Z", card, rules)).toEqual(["notice severe"]);
    });
  });

  it("adds a closed day that only the title gives", () => {
    const title = "No Service on Christmas Day (December 25th) and New Years Day (January 1st)";

    expect(addedDays({ title, description: "There will be no service on Christmas Day." })).toEqual(
      ["2026-12-25", "2027-01-01"],
    );
  });

  it("adds nothing for There will be no service on Thursday, December 25, 2026 and Friday, January 1, 2027. Thank you.", () => {
    const description =
      "There will be no service on Thursday, December 25, 2026 and Friday, January 1, 2027. Thank you.";

    expect(addedDays({ description })).toEqual([]);
  });

  describe("whose parts each start with a numeric day", () => {
    const eve = "12/24 - Offices & CSC are closed. Buses run as normal.";
    const labelled = `All\nCurrent\n${eve} 12/25 - Offices closed, buses do not run.\n[Details](https://www.example.com/alerts)`;
    const card = { effect: undefined, startsAt: 0, endsAt: undefined };

    it("adds the closed day alone with a stamp after the day", () => {
      const updatedAt = at("2027-01-05T17:00:00Z");
      expect(
        addedDays({
          ...card,
          title: "HOLIDAY ALERT: Dec. 24 & 25",
          description: labelled,
          updatedAt,
        }),
      ).toEqual(["2026-12-25"]);
    });
  });

  describe("whose title gives the days its parts start with", () => {
    const EVE = "12/24: Route A until 1:30 PM; no Route B service";
    const christmas = {
      title: "Fictional Tranist - 12/24-25, 2026",
      description: `${EVE}\n12/25: No Service`,
    };
    const newYear = {
      title: "Fictional Tranist - New Years Eve & Day",
      description: "12/31: Service ends at 3:30PM\n01/01: No service",
    };
    const read = (overrides: Partial<GenericAlert>) =>
      datedNotices(
        { ...board, effect: undefined, updatedAt: at("2026-12-22T17:00:00Z"), ...overrides },
        "America/New_York",
        { name: "Fictional Trolley", modes: ["bus"] },
      );
    const days = (parts: ReturnType<typeof read>) =>
      parts.flatMap(({ id }) => id.split("#date-")[1] ?? []);

    it.each<[string, Partial<GenericAlert>, string[]]>([
      ["a numeric span", christmas, ["2026-12-25"]],
      [
        "the agency's own name",
        { ...christmas, title: "Fictional Trolley - 12/24 & 25" },
        ["2026-12-25"],
      ],
      ["an eve and its day", newYear, ["2027-01-01"]],
    ])("reads every closed day under %s", (_name, overrides, closed) => {
      const parts = read(overrides);
      expect(days(parts)).toEqual(closed);
      expect(parts[0]!.sourceFields?.closedDaysRead).toBe(true);
    });

    it.each<[string, Partial<GenericAlert>]>([
      ["another year", { ...christmas, title: "Fictional Tranist - 12/24-25, 2025" }],
      [
        "numbers that could be either order",
        {
          title: "Fictional Tranist - 1/2-3",
          description: "1/2: Service ends at 3:30PM\n1/3: No service",
        },
      ],
    ])("leaves a notice with %s as published", (_name, overrides) => {
      const parts = read(overrides);
      expect(days(parts)).toEqual([]);
      expect(parts[0]!.sourceFields?.closedDaysRead).toBeUndefined();
    });
  });

  it.each([["2026-12-22T17:00:00Z", ["degraded"]]])(
    "reads a closed day joined to an early end at %s",
    (now, severities) => {
      const text =
        "FAT fixed-route and MicroFAT services will end at 7 p.m. on Christmas Eve (December 24), with no service on Christmas Day (December 25). Regular service will operate on New Year\u2019s Eve and New Year\u2019s Day.";
      const joined: AlertInterpretationConfig = {
        ...dated,
        rules: [
          {
            match: {
              sourceField: "closedDaysRead",
              sourceValue: true,
              textPatterns: ["\\bwith no service on christmas day\\b"],
            },
            result: { kind: "delay", severity: "degraded" },
          },
        ],
      };

      expect(
        endingEarly(now, text, joined)
          .filter(({ lifecycle }) => lifecycle === "active")
          .map(({ severity }) => severity),
      ).toEqual(severities);
    },
  );

  it.each<[string, string[]]>([
    ["No service on Christmas Day. Service resumes January 2.", ["2026-12-25"]],
  ])("adds each plainly closed day: %s", (description, days) => {
    expect(addedDays({ description })).toEqual(days);
  });

  it.each<[string, Pick<AgencyManifest, "name" | "modes">, number]>([
    ["There is no bus service", { name: "Other Transit", modes: ["bus", "rail"] }, 0],
  ])("reads %s against what the agency runs: %j", (loss, agency, count) => {
    const { alerts } = interpretSnapshot(
      {
        header: { version: "2.0", timestamp: board.updatedAt },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            ...board,
            title: "Holiday service",
            description: `${loss} on December 25. Have a great season.`,
          },
        ],
      },
      {
        agencyId: "fictional",
        now: board.updatedAt,
        manifest: { ...agency, alertInterpretation: dated },
      },
    );

    expect(alerts).toHaveLength(1 + count);
  });
});

describe("pushes for a split notice", () => {
  const rider: PushSubscriptionRecord = {
    id: "rider",
    endpoint: "https://push.example.test/rider",
    p256dh: "fictional-key",
    auth: "fictional-auth",
    locale: "en-CA",
    timezone: "UTC",
    favouriteLines: [{ agencyId: "fictional", lineId: "1" }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [
      {
        id: "all-day",
        label: "All day",
        enabled: true,
        days: [0, 1, 2, 3, 4, 5, 6],
        start: "00:00",
        end: "23:59",
      },
    ],
    createdAt: notice.startsAt,
    updatedAt: notice.startsAt,
  };

  /** The [push, all-clear] counts of each read. */
  async function replay(
    reads: readonly (readonly [
      now: string,
      alerts: readonly GenericAlert[],
      config?: AlertInterpretationConfig,
    ])[],
    readAt: typeof snapshotAt = snapshotAt,
  ) {
    let clock = 0;
    const dependencies = Layer.merge(
      createMemorySubscriptionRepository({ now: () => clock }),
      createMockVapidClient(async () => ({ success: true, statusCode: 201, expired: false })),
    );
    const layer = Layer.merge(
      dependencies,
      createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* SubscriptionRepository).upsertSubscription(rider);
        const evaluator = yield* AlertEvaluatorService;
        const sent: [number, number][] = [];
        for (const [now, alerts, config] of reads) {
          clock = at(now);
          const snapshot = Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(
            readAt(clock, alerts, config),
          );
          const summary = yield* evaluator.evaluateAndDispatch(snapshot, clock);
          sent.push([summary.activePushesSent, summary.clearedPushesSent]);
        }
        return sent;
      }).pipe(Effect.provide(layer)),
    );
  }

  it("pushes once on the day without service and clears once after it", async () => {
    expect(
      await replay([
        ["2026-12-22T17:00:00Z", [notice]],
        ["2026-12-31T17:00:00Z", [notice]],
        ["2027-01-01T06:00:00Z", [notice]],
        ["2027-01-01T17:00:00Z", [notice]],
        ["2027-01-02T06:00:00Z", [notice]],
        ["2027-01-02T17:00:00Z", [notice]],
      ]),
    ).toEqual([
      [0, 0],
      [0, 0],
      [1, 0],
      [0, 0],
      [0, 1],
      [0, 0],
    ]);
  });

  it.each([
    [
      "none was sent before",
      "2026-12-20T00:00:00Z",
      ["0/0", "0/0", "1/0", "0/0", "0/1", "1/0", "0/1"],
    ],
    // The early push holds its all-clear until the notice ends.
    [
      "one was sent early",
      "2026-12-23T12:00:00Z",
      ["1/0", "0/0", "1/0", "0/0", "0/0", "1/0", "0/1"],
    ],
    [
      "one was sent that day",
      "2026-12-25T12:00:00Z",
      ["1/0", "0/0", "0/0", "0/0", "0/0", "1/0", "0/1"],
    ],
  ])("pushes each default closed day once when %s", async (_name, deployed, expected) => {
    const alert = {
      ...notice,
      title: "Holiday service",
      description: "There will be no service on December 25 and January 1.",
      effect: "NO_SERVICE",
      endsAt: at("2027-01-02T05:00:00Z"),
    };
    const manifest = {
      name: "Fictional County Transit",
      timezone: "America/New_York",
      modes: ["bus"],
    } as unknown as AgencyManifest;
    const deployedAt = at(deployed);
    const readAt = (now: number, alerts: readonly GenericAlert[]) =>
      interpretSnapshot(
        {
          header: { version: "2.0", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [...alerts],
        },
        { agencyId: "fictional", now, ...(now < deployedAt ? {} : { manifest }) },
      );

    const sent = await replay(
      [
        ["2026-12-22T17:00:00Z", [alert]],
        ["2026-12-23T17:00:00Z", [alert]],
        ["2026-12-25T06:00:00Z", [alert]],
        ["2026-12-25T17:00:00Z", [alert]],
        ["2026-12-26T17:00:00Z", [alert]],
        ["2027-01-01T17:00:00Z", [alert]],
        ["2027-01-02T17:00:00Z", [alert]],
      ],
      readAt,
    );

    expect(sent.map((counts) => counts.join("/"))).toEqual(expected);
  });

  /** A window from the feed keeps a notice of later days severe, so its push is sent early. */
  const inForce = { startsAt: notice.startsAt, endsAt: notice.endsAt };

  it("holds the all-clear of a push sent before one sentence's two days were read", async () => {
    const both = { ...notice, description: "No service on December 25 and January 1." };

    expect(
      await replay([
        ["2026-12-22T17:00:00Z", [{ ...both, impactPeriods: [inForce] }], {}],
        ["2026-12-23T17:00:00Z", [both]],
        ["2026-12-25T17:00:00Z", [both]],
        ["2026-12-26T17:00:00Z", [both]],
        ["2027-01-01T17:00:00Z", [both]],
        ["2027-01-02T17:00:00Z", [both]],
      ]),
    ).toEqual([
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 1],
    ]);
  });

  const raising: AlertInterpretationConfig = {
    rules: [
      {
        raisesOnly: true,
        match: { textPatterns: ["\\bwill not operate\\b"] },
        result: { kind: "suspension", severity: "severe" },
      },
    ],
  };
  const titleOnly = {
    ...notice,
    title: "Fictional Transit will not operate on Friday, January 1st. Please plan accordingly.",
    description: undefined,
    effect: "UNKNOWN_EFFECT",
  };

  it("holds the all-clear for a push sent while a notice whose title is its text, rated by a raising rule was whole", async () => {
    const alert = titleOnly;
    const config = raising;

    const split = { ...config, ...dated };
    expect(
      await replay([
        ["2026-12-22T17:00:00Z", [{ ...alert, impactPeriods: [inForce] }], config],
        ["2026-12-22T18:00:00Z", [alert], split],
        ["2026-12-31T17:00:00Z", [alert], split],
        ["2027-01-01T06:00:00Z", [alert], split],
        ["2027-01-01T17:00:00Z", [alert], split],
        ["2027-01-02T06:00:00Z", [alert], split],
        ["2027-01-02T17:00:00Z", [alert], split],
      ]),
    ).toEqual([
      [1, 0],
      [0, 0],
      [0, 0],
      [1, 0],
      [0, 0],
      [0, 1],
      [0, 0],
    ]);
  });

  it("pushes both severe notices when one only lists the other among its merged copies", async () => {
    const first = {
      ...notice,
      id: "first",
      title: "All service suspended downtown",
      description: "Buses stop at the north terminal.",
      effect: "NO_SERVICE",
    };
    const second = {
      ...first,
      id: "second",
      title: "All service suspended across the bridge",
      description: "Buses turn back at the river.",
      copyIds: ["second", "first"],
    };

    expect(await replay([["2026-12-22T17:00:00Z", [first, second]]])).toEqual([[2, 0]]);
  });

  describe("beside an added closure", () => {
    const closed = {
      ...notice,
      title: "Holiday service",
      description:
        "We are closed on December 25 and January 1. December 24 and 31 we run until 7pm. Have a great season.",
      effect: "UNKNOWN_EFFECT",
    };
    /** The notice itself also reads severe, by a rule or by its own effect. */
    const severeRule: AlertInterpretationConfig = {
      rules: [
        {
          raisesOnly: true,
          match: { textPatterns: ["\\bclosed\\b"] },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    };
    const week = [
      "2026-12-22T17:00:00Z",
      "2026-12-25T06:00:00Z",
      "2026-12-25T17:00:00Z",
      "2026-12-26T06:00:00Z",
      "2026-12-31T17:00:00Z",
      "2027-01-01T06:00:00Z",
      "2027-01-01T17:00:00Z",
      "2027-01-02T06:00:00Z",
    ];
    const pushes = (
      days: readonly string[],
      alert: GenericAlert,
      config: AlertInterpretationConfig = {},
    ) => replay(days.map((now) => [now, [alert], { ...config, ...dated }] as const));

    it.each<[string, GenericAlert, AlertInterpretationConfig]>([["a rule", closed, severeRule]])(
      "pushes on each closed day alone for a notice %s rates severe",
      async (_name, alert, config) => {
        const sent = await pushes(week, alert, config);

        expect(sent.map(([active]) => active)).toEqual([0, 1, 0, 0, 0, 1, 0, 0]);
        // The notice is severe again after the first, so nothing reads as clear while it does.
        expect(sent.map(([, cleared]) => cleared)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      },
    );

    it.each<[string, GenericAlert, AlertInterpretationConfig]>([["a rule", closed, severeRule]])(
      "pushes once when first read on a closed day while %s rates the notice severe",
      async (_name, alert, config) => {
        const sent = await pushes(week.slice(1), alert, config);

        expect(sent.map(([active]) => active)).toEqual([1, 0, 0, 0, 1, 0, 0]);
      },
    );
  });
});

describe("a closure under a label, a heading or a list of days", () => {
  const agency = {
    name: "Harbor RiverLink",
    modes: ["bus"],
    alertInterpretation: { lineIds: ["5", "25"] },
  } satisfies Pick<AgencyManifest, "name" | "modes" | "alertInterpretation">;
  const closedDays = (
    description: string,
    title = "Holiday service",
    overrides: Partial<GenericAlert> = {},
  ) =>
    datedNotices(
      {
        ...notice,
        title,
        description,
        effect: undefined,
        startsAt: 0,
        endsAt: undefined,
        updatedAt: at("2026-12-18T17:00:00Z"),
        ...overrides,
      },
      "America/New_York",
      agency,
    ).flatMap(({ id }) => /#date-(.+)$/u.exec(id)?.[1] ?? []);
  const CHRISTMAS = "2026-12-25";

  it.each<[string, string, string[]]>([
    [
      "route lists under a heading whose date is mistyped",
      "Christmas Day - Friday December 25th\nNo Service at all\nSaturday December 26th\nOperating on a Saturday Schedule\nRoutes (IN) service on Saturday December 25\n201 Elm\nRoutes (NOT) in service on Saturday December 26\n205 Oak",
      [CHRISTMAS],
    ],
    [
      "a route label with a weekday",
      "On Thursday, December 24th, buses will be operating a Saturday route and schedule (25-Saturday) ending at 6:00 pm. There will be no service on Friday, December 25th in observance of the holiday.",
      [CHRISTMAS],
    ],
    [
      "a Spanish copy of the same day",
      "Christmas Day - (Friday 12/25): No Harbor RiverLink services will operate. Navidad - (viernes 25/12): No habra servicio de Harbor RiverLink.",
      [CHRISTMAS],
    ],
    [
      "a bullet for each day",
      "Harbor RiverLink will operate a limited holiday service schedule on December 24, 26, and 28. Routes Operating: 5, and 25. - Bus service begins at 7:00 AM. - Last trips depart at 7:00 PM. No bus or paratransit service on: - Friday, December 25 (Christmas Day) - Sunday, December 27 Please plan your trips accordingly.",
      [CHRISTMAS, "2026-12-27"],
    ],
  ])("reads %s", (_name, description, days) => {
    expect(closedDays(description)).toEqual(days);
  });

  it("adds nothing for RiverLink, Elm Street Station, will be closed on Christmas Day. Have a great season.", () => {
    const description =
      "RiverLink, Elm Street Station, will be closed on Christmas Day. Have a great season.";

    expect(closedDays(description)).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    [
      "2026 Holiday closings - County Closed with No Transit Service",
      "Labor Day 9/7/26\nChristmas Eve & Day 12/24/26 and 12/25/26\n[Details](https://www.example.com/news)",
      ["2026-12-24", CHRISTMAS],
    ],
    ["2026 Holiday closings - Route 5 No Transit Service", "Christmas Day 12/25/26", []],
    [
      "2026 Holiday closings - County Closed with No Transit Service",
      "Christmas Day 12/25/26\nOffices reopen at noon",
      [],
    ],
    ["Route 5 Closed Christmas Day", "No service on December 25.", []],
  ])("reads the title %s with its text", (title, description, days) => {
    expect(closedDays(description, title)).toEqual(days);
  });

  it("starts a closed day once late service from the eve has ended", () => {
    const parts = datedNotices(
      {
        ...notice,
        title: "Holiday service",
        description:
          "No service on Jan. 1, 2027.\nSpecial free New Year\u2019s Eve service from 5:30 p.m. until 2 a.m. on the following routes: 5 and 25.",
        effect: undefined,
      },
      "America/New_York",
      agency,
    );

    expect(parts.find(({ id }) => id.endsWith("#date-2027-01-01"))?.startsAt).toBe(
      at("2027-01-01T07:00:00Z"),
    );
  });

  it.each([
    "Christmas Day \u2013 Saturday, December 26, 2026: No transit service.",
    "No bus service on: - Friday, December 25 (Christmas Day) until noon",
  ])("adds nothing for %s", (description) => {
    expect(closedDays(description)).toEqual([]);
  });
});

describe("a closure in a season's schedule of days", () => {
  const agency = {
    name: "Harbor Transit Elm Valley",
    shortName: "Elm Valley",
    modes: ["bus"],
    alertInterpretation: { lineIds: ["1", "2"], closureNames: ["Elm and District Transit System"] },
  } satisfies Pick<AgencyManifest, "name" | "shortName" | "modes" | "alertInterpretation">;
  const read = (
    description: string | undefined,
    title = "Modified Service",
    overrides: Partial<GenericAlert> = {},
  ) => {
    const [whole, ...added] = datedNotices(
      {
        ...notice,
        title,
        description,
        effect: "NO_SERVICE",
        startsAt: at("2026-12-20T17:00:00Z"),
        endsAt: undefined,
        updatedAt: at("2026-12-20T17:00:00Z"),
        ...overrides,
      },
      "America/New_York",
      agency,
    );
    return {
      days: added.map(({ id }) => /#date-(.+)$/u.exec(id)?.[1]),
      isEveryDayRead: whole!.sourceFields?.closedDaysRead === true,
      starts: added.map(({ startsAt }) => new Date(startsAt).toISOString()),
    };
  };
  const [CHRISTMAS, BOXING, NEW_YEAR] = ["2026-12-25", "2026-12-26", "2027-01-01"];
  const season = (rows: string, subject = "Elm and District Transit System") =>
    `Please be advised that due to the Christmas and New Year's holidays, the ${subject} will be operating on the following schedule:\n${rows}\nHarbor Transit thanks you for your patience and apologizes for any inconvenience this may cause. For information on schedules and to sign up for alerts, please visit Elm Bus Schedules & Route Maps.`;

  it.each<[string, string, string[]]>([
    [
      "rows that start with their date",
      season(
        "Dec. 24 regular service\nDec. 25 no service\nDec. 26 no service\nDec. 28-30 regular service\nJan. 1 no service",
      ),
      [CHRISTMAS, BOXING, NEW_YEAR],
    ],
    [
      "holidays with their date in brackets",
      season(
        "Christmas Eve (Thursday, December 24) : Regular Service\nChristmas Day (Friday, December 25) : NO Service\nBoxing Day (Saturday, December 26) : Regular Service",
      ),
      [CHRISTMAS],
    ],
    [
      "a return after New Year's Day in numbers",
      "Elm Valley will end service early on New Year's Eve, 12/31/2026. No service will operate on New Year's Day, 1/1/2027. Normal service will resume on Saturday, 1/2/2027.",
      [NEW_YEAR],
    ],
    [
      "a January date with the year just ended",
      "Friday, Dec. 25, 2026: Transit: No service\nFriday, Jan. 1, 2026: Transit: No service",
      [CHRISTMAS, NEW_YEAR],
    ],
    [
      "fixed routes that stop while paratransit runs",
      "Attention Passengers, there will be no fixed-route service on Friday, Christmas Day, 12/25/26. ADA Paratransit will still operate.",
      [CHRISTMAS],
    ],
  ])("reads %s", (_name, description, days) => {
    expect(read(description)).toMatchObject({ days, isEveryDayRead: true });
  });

  const LAST_BUSES =
    "Last bus leaves the Depot at 2:00 PM, last Paratransit pickup is 2:15 PM, and last Microtransit pickup is 2:30 PM.";
  it("reads last trips as the hours of the day named before them", () => {
    const text = `Holiday Service Hours: Dec. 24 service ends early. ${LAST_BUSES} No service Dec. 25 or Jan. 1.`;

    expect(read(text, `${text.slice(0, 70)}\u2026`)).toMatchObject({
      days: [CHRISTMAS, NEW_YEAR],
      isEveryDayRead: true,
    });
  });

  it("reads a closed day between the evening service stops and the day it is back", () => {
    const text =
      "Please be advised: Due to the holidays, service will be significantly adjusted. We will be stopping service at 6 PM on Thursday December 24th, there will be no services running on Friday December 25th and we will resume service on Saturday at 1:00 AM. The LAST HARBOR is leaving 3:42 PM and will DEPART from HARBOR at 4:30 PM.";
    expect(read(text)).toMatchObject({ days: [CHRISTMAS], isEveryDayRead: true });
    expect(read(`${text} Route 1 still runs.`).isEveryDayRead).toBe(false);
  });

  it.each([
    `Dec. 24 service ends early. ${LAST_BUSES.replace("2:30 PM.", "2:30 PM both days.")} No service Dec. 25.`,
    `Dec. 24 service ends early. ${LAST_BUSES} Route 1 still runs. No service Dec. 25.`,
  ])("leaves December 25 in doubt beside its own or loose hours: %s", (description) => {
    const { days, isEveryDayRead } = read(description);
    expect(days).not.toContain(CHRISTMAS);
    expect(isEveryDayRead).toBe(false);
  });

  it("adds the next listed day to a feed period that covers only the first", () => {
    const period = {
      startsAt: at("2026-12-25T05:00:00Z"),
      endsAt: at("2026-12-26T05:00:00Z"),
      updatedAt: at("2026-12-20T17:00:00Z"),
    };

    expect(
      read(
        `${"There will be no transit service on Dec 25, 26"} in observation of the Christmas holidays.`,
        "No Service",
        period,
      ).days,
    ).toEqual([CHRISTMAS, BOXING]);
    // A day apart from the first stays outside the feed's period.
    expect(
      read("No service on December 25. No service on January 1.", "No Service", period).days,
    ).toEqual([CHRISTMAS]);
  });

  it.each(["extended to 1 a.m.", "running from 8pm-1am"])(
    "starts New Year's Day after buses %s",
    (late) => {
      expect(
        read(`Dec. 31 evening service ${late} on routes 22 and 23\nJan. 1 no service`).starts,
      ).toEqual(["2027-01-01T06:00:00.000Z"]);
    },
  );
});

describe("closed days listed in tables, rows and short schedules", () => {
  const agency = {
    name: "Fictional County Transit",
    modes: ["bus"],
    alertInterpretation: {
      lineIds: ["1", "2"],
      closureNames: ["Regular Route"],
      separateServices: ["Harbor Connector to Oakton"],
    },
  } satisfies Pick<AgencyManifest, "name" | "modes" | "alertInterpretation">;
  const read = (
    title: string,
    description?: string,
    overrides: Partial<GenericAlert> = {},
    now?: number,
  ) => {
    const [whole, ...added] = datedNotices(
      {
        ...notice,
        title,
        description,
        effect: undefined,
        startsAt: 0,
        endsAt: undefined,
        updatedAt: at("2026-12-22T17:00:00Z"),
        ...overrides,
      },
      "America/New_York",
      agency,
      now,
    );
    return {
      days: added.map(({ id }) => /#date-(.+)$/u.exec(id)?.[1]),
      isEveryDayRead: whole!.sourceFields?.closedDaysRead === true,
    };
  };
  const nothing = { days: [], isEveryDayRead: false };
  const [EVE, CHRISTMAS, BOXING, NEW_YEAR] = [
    "2026-12-24",
    "2026-12-25",
    "2026-12-26",
    "2027-01-01",
  ];
  const LINK = "\n[Details](https://www.example.com/holidays)";
  const table = (
    rows: string,
    opening = "Services will NOT be provided on holidays listed on the table below:",
  ) => `${opening}\nHoliday Date\n${rows}${LINK}`;
  const eves = "Christmas Eve Thursday, December 24, 2026\nChristmas Day Friday, December 25, 2026";

  it("reads a table of holidays without service", () => {
    const rows = `New Year's Day (Observed) Thursday, January 01, 2026\nMartin Luther King Jr. Day Monday, January 19, 2026\nIndependence Day Saturday, July 4, 2026\n${eves}`;
    expect(read("No Service Holidays", table(rows))).toEqual({
      days: [EVE, CHRISTMAS],
      isEveryDayRead: true,
    });
  });

  it.each([
    ["No Service Holidays", table("Christmas Eve (offices only) Thursday, December 24, 2026")],
  ])("adds nothing for the table %s: %s", (title, description) => {
    expect(read(title, description)).toEqual(nothing);
  });

  it.each<[string, string, string[]]>([
    // Past rows are read, but close nothing now.
    ["07/04/2026 Independence Day - No Service", `09/07/2026 Labor Day - No Service${LINK}`, []],
    ["01/01/2026 New Year's Day - No Service", LINK, []],
  ])("reads the row %s", (title, description, days) => {
    expect(read(title, description.trim())).toEqual({ days, isEveryDayRead: true });
  });

  it.each([
    ["12/25/2026 Christmas Day - No Service on Route 5", undefined],
    ["12/24/2026 Christmas Day - No Service", undefined],
    ["12/25/2026 Christmas Day - No Service", "Route 5 will run"],
  ])("leaves the row %s with %s unread", (title, description) => {
    expect(read(title, description)).toEqual(nothing);
  });

  it("adds nothing for the schedule Holiday Schedule:\nThurs, Dec 24, Office closes at 5:15 pm.\nFri, Dec 25, Closed.", () => {
    const text =
      "Holiday Schedule:\nThurs, Dec 24, Office closes at 5:15 pm.\nFri, Dec 25, Closed.";

    expect(read(text, text)).toEqual(nothing);
  });

  it.each<[string, string, string[]]>([
    [
      "an observed holiday",
      "Please be advised that due to the upcoming holidays we have three stats.\nChristmas Day the 25th, Boxing Day which will be observed Dec 28th and New Year's Day on January 1. There will be no service on these three days.\nRegular transit service will run Dec 29, 30, 31 and full regular services will resume on January 4th.",
      [CHRISTMAS, "2026-12-28", NEW_YEAR],
    ],
    [
      "rows under holiday hours",
      "Transit holiday hours:\nDecember 24 , hourly service only 7:00 a.m - 3:44 p.m\nNo express or dial-a-bus\nDecember 25-26 no service\nJanuary 1st No service",
      [CHRISTMAS, BOXING, NEW_YEAR],
    ],
    [
      "two days before their loss",
      "Friday December 25, 2026 and Saturday December 26, 2026 there will be no service for Transit or Handydart, as it is a stat holiday",
      [CHRISTMAS, BOXING],
    ],
  ])("reads %s", (_name, description, days) => {
    expect(read("No Service", description)).toEqual({ days, isEveryDayRead: true });
  });

  it("reads a notice without times that every stop of the network shows", () => {
    const text =
      "Service ends at 6:30 p.m. on Dec. 24th. No service on Dec. 25th, Dec. 26th or Jan. 1st.";
    const now = at("2026-12-22T17:00:00Z");
    const polled = (...targets: { routeId: string; stopId: string }[]) =>
      read(text, undefined, { updatedAt: 0, targets, routeIds: ["1", "2"] }, now);
    expect(polled({ routeId: "1", stopId: "north" }, { routeId: "2", stopId: "south" })).toEqual({
      days: [CHRISTMAS, BOXING, NEW_YEAR],
      isEveryDayRead: true,
    });
    // One line, or one stop that every line serves, may be all that closes.
    expect(polled({ routeId: "1", stopId: "north" })).toEqual(nothing);
    expect(polled({ routeId: "1", stopId: "hub" }, { routeId: "2", stopId: "hub" })).toEqual(
      nothing,
    );
  });

  it("reads closed days between the days a schedule ends early", () => {
    const text =
      "Holiday Schedule:\nThurs, Dec 24, Service ends at 5:15 pm.\nFri, Dec 25, Closed.\nThurs, Dec 31, Service ends at 5:15 pm.\nFri, Jan 1, Closed.";
    expect(read(text.slice(0, 90), text)).toEqual({
      days: [CHRISTMAS, NEW_YEAR],
      isEveryDayRead: true,
    });
  });
});

describe("routes that a title stops for a range of days", () => {
  const periodOf = (description?: string) => {
    const [alert] = snapshotAt(
      at("2026-12-20T17:00:00Z"),
      [{ ...notice, title, description, effect: undefined, startsAt: 0, endsAt: undefined }],
      { titleDateTimezone: "America/New_York" },
    ).alerts;
    return alert!.endsAt;
  };

  const title =
    "The E1 and E2 routes will not be operating from Monday, Dec. 14, through Tuesday, Dec. 22. The E9 route runs hourly during this period.";

  it("ends the notice with the last day", () => {
    expect(periodOf("Rides end at 10 p.m. from Monday, Dec. 14, through Tuesday, Dec. 22.")).toBe(
      at("2026-12-23T05:00:00Z"),
    );
  });
});

describe("closures a manifest records from a page production can't read", () => {
  const summary = (alerts: readonly { lifecycle: string; severity: string; scope?: string }[]) =>
    alerts.map(({ lifecycle, severity, scope }) => [lifecycle, severity, scope]);

  it("shows the closure while every source fails, and never as a read", async () => {
    const before = await failing("2026-12-31T17:00:00Z");
    expect(summary(before.alerts)).toEqual([["upcoming", "normal", "network"]]);
    const onDay = await failing("2027-01-01T05:00:00Z");
    expect(summary(onDay.alerts)).toEqual([["active", "severe", "network"]]);
    // Nothing recovers or retires on this read.
    expect(onDay).toMatchObject({ freshness: "stale", partialRead: true, keptOnly: true });
    expect(onDay.partialCoverage).toBeUndefined();
    await expect(failing("2027-01-02T05:00:00Z")).rejects.toThrow();
  });

  it("gives way only to a source's own closure of the whole agency that day", () => {
    const day = { startsAt: at("2027-01-01T05:00:00Z"), endsAt: at("2027-01-02T05:00:00Z") };
    const shown = (overrides: Partial<GenericAlert>) =>
      snapshotAt(
        at("2027-01-01T17:00:00Z"),
        [{ ...notice, partialSourceOnly: true, ...overrides }],
        recorded,
      ).alerts.filter(({ severity }) => severity === "severe");

    const [joined, ...others] = shown({});
    expect(others).toEqual([]);
    expect(joined).toMatchObject({ id: DAY, partialSourceOnly: true });

    const route = { title: "Route 5", description: "Route 5 will not run on January 1, 2027." };
    expect(
      shown({ ...route, ...day, effect: "NO_SERVICE", agencyWide: undefined }).map(({ id }) => id),
    ).toEqual([DAY, "stated-closure#date-2027-01-01"]);
  });
});

describe("an agency that declares no dating", () => {
  const manifest = {
    id: "fictional",
    name: "Fictional County Transit",
    shortName: "FCT",
    timezone: "America/New_York",
    modes: ["bus"],
  } as unknown as AgencyManifest;
  const closed: GenericAlert = {
    ...notice,
    title: "No FCT Services on December 25, 2026",
    description: "There are no FCT Services on December 25,2026.",
    effect: "NO_SERVICE",
  };
  const readAt = (now: number, alerts: readonly GenericAlert[]) =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: now },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [...alerts],
      },
      { agencyId: "fictional", now, manifest, timeZone: "America/New_York" },
    );
  const severeOn = (overrides: Partial<GenericAlert>) =>
    ["2026-12-23", "2026-12-25", "2026-12-26"].map((day) =>
      readAt(at(`${day}T17:00:00Z`), [{ ...closed, ...overrides }]).alerts.flatMap((alert) =>
        alert.lifecycle === "active" && alert.severity === "severe" ? [alert.id] : [],
      ),
    );
  const day = ["holiday#date-2026-12-25"];
  const whole = ["holiday"];

  it.each<[string, Partial<GenericAlert>, string[][]]>([
    ["a closure posted ahead", {}, [[], day, []]],
    [
      "a page that only names the holiday",
      {
        title: "No Service on Christmas Day",
        description: "No service on Christmas Day.",
        startsAt: 0,
        endsAt: undefined,
        updatedAt: at("2026-12-26T17:00:00Z"),
      },
      [[], day, []],
    ],
    [
      "a second loss",
      { description: `${closed.description} Route 5 is suspended until further notice.` },
      [whole, whole, whole],
    ],
    [
      "a date that doesn't fit its weekday",
      {
        title: "Holiday service",
        description: "There is no service on Monday, December 25, 2026.",
      },
      [whole, whole, whole],
    ],
    [
      "another operator's days on a shared feed",
      {
        title: "Harbor Trolley - 12/24-25, 2026",
        description: "12/24: Regular service\n12/25: No Service",
      },
      [[], whole, whole],
    ],
    [
      "a feed period of the closed day alone",
      { startsAt: at("2026-12-25T05:00:00Z"), endsAt: at("2026-12-26T04:59:00Z") },
      [[], whole, []],
    ],
  ])("rates %s", (_name, overrides, expected) => {
    expect(severeOn(overrides)).toEqual(expected);
  });
});

describe("a network-wide notice about days still ahead", () => {
  /** Rates the loss wording severe on every day, as operators' rules and feeds do. */
  const raised: AlertInterpretationConfig = {
    rules: [
      {
        raisesOnly: true,
        match: { textPatterns: ["\\b(?:no service|closed|suspended|will not (?:be )?run)"] },
        result: { kind: "suspension", severity: "severe" },
      },
    ],
  };
  const posted: GenericAlert = {
    id: "ahead",
    title: "Holiday Schedule",
    effect: "UNKNOWN_EFFECT",
    startsAt: at("2026-12-15T17:00:00Z"),
    updatedAt: at("2026-12-15T17:00:00Z"),
  };
  const ratedOn = (
    days: readonly string[],
    overrides: Partial<GenericAlert>,
    timezone = "America/New_York",
  ) =>
    days.map((day) => {
      const now = at(day.includes("T") ? day : `${day}T17:00:00Z`);
      const { alerts } = interpretSnapshot(
        {
          header: { version: "2.0", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [{ ...posted, ...overrides }],
        },
        {
          agencyId: "fictional",
          now,
          interpretation: raised,
          manifest: {
            name: "Fictional County Transit",
            modes: ["bus"],
            timezone,
            jurisdiction: { country: "us" },
            alertInterpretation: raised,
          } as unknown as AgencyManifest,
        },
      );
      const active = alerts.filter(({ lifecycle }) => lifecycle === "active");
      expect(active.map(({ id }) => id)).toContain("ahead");
      return active.some(({ severity, scope }) => severity === "severe" && scope === "network")
        ? "severe"
        : active.find(({ id }) => id === "ahead")!.severity;
    });

  it.each<[string, Partial<GenericAlert>, Record<string, string>]>([
    [
      "closed holidays after early ends",
      {
        description:
          "UCAT bus service will end early on Thursday, December 24 (Christmas Eve) and Thursday, December 31 (New Year's Eve). As a reminder, there is no service on Friday, December 25 (Christmas Day) and Friday, January 1, 2027 (New Years Day) per the holiday schedule.",
      },
      {
        "2026-12-23": "degraded",
        "2026-12-25": "severe",
        "2026-12-26": "degraded",
        "2027-01-01": "severe",
        "2027-01-02": "degraded",
      },
    ],
    [
      "one route on a day",
      {
        title: "INDUSTRIAL ROUTE WILL NOT RUN ON 12.24.2026",
        description: "OUR INDUSTRIAL ROUTE WILL NOT RUN ON DECEMBER 24TH, 2026.",
      },
      { "2026-12-23": "degraded", "2026-12-24": "severe", "2026-12-25": "severe" },
    ],
    [
      "a row for each day of an effect already in force",
      {
        description: "Thursday, Dec. 24: Weekend/Holiday schedule / Friday, Dec. 25: No service",
        effect: "NO_SERVICE",
      },
      { "2026-12-23": "degraded", "2026-12-25": "severe", "2026-12-26": "severe" },
    ],
    [
      "routes over a range",
      { title: "Route 37/48/85 No Service from December 23rd - January 3rd" },
      {
        "2026-12-22": "degraded",
        "2026-12-23": "severe",
        "2026-12-28": "severe",
        "2027-01-03": "severe",
        "2027-01-04": "severe",
      },
    ],
    [
      "numeric days in a row",
      {
        description:
          "SLC Public Transit will not be running the transit routes or the college routes on 12/24/2026, 12/25/2026 01/01/2027 in observance of the holidays.",
      },
      {
        "2026-12-23": "degraded",
        "2026-12-24": "severe",
        "2026-12-25": "severe",
        "2026-12-26": "severe",
        "2027-01-01": "severe",
        "2027-01-02": "severe",
      },
    ],
  ])("rates %s severe only from its day", (_name, overrides, expected) => {
    const days = Object.keys(expected);
    expect(ratedOn(days, overrides)).toEqual(Object.values(expected));
  });

  it("suspends the network on Christmas alone when routes stop early the day before", () => {
    const description =
      "BUS SERVICE ROUTES WILL STOP AT 3PM ON THURSDAY DECEMBER 24TH, 2026 AND WE WILL BE CLOSED ON CHRISTMAS DAY.";
    const [before, christmas, after] = ratedOn(["2026-12-23", "2026-12-25", "2026-12-26"], {
      description,
    });
    expect(before).not.toBe("severe");
    expect(christmas).toBe("severe");
    expect(after).not.toBe("severe");
  });

  it("turns severe at midnight in the agency's own zone", () => {
    const description = "Our Harbor route will not run on December 25.";
    expect(
      ratedOn(["2026-12-25T06:59:00Z", "2026-12-25T07:00:00Z"], { description }, "America/Phoenix"),
    ).toEqual(["degraded", "severe"]);
  });

  it.each([
    ["an undated loss beside it", "Route 5 is suspended. No service on December 28."],
    ["an undated loss joined to it", "Service is suspended and we will be closed on December 28."],
    ["a loss until further notice", "No service on December 28 until further notice."],
    ["a loss from today", "No service today and December 28."],
    ["a loss from a day on", "No service on December 28 and beyond."],
    ["a loss until a day", "Service is suspended until December 28."],
    ["a loss since a passed day", "Service is suspended since December 20 and on December 28."],
    ["a range around today", "No service December 22 through December 28."],
    ["a listed day that is today", "No service December 23 and 28."],
    ["a listed day that has passed", "Our Harbor route will not run on December 21 and 28."],
    ["every other day", "No service except on December 28."],
    ["a day tied to something else", "Service is suspended due to the parade on December 28."],
    ["a mistyped weekday", "There is no service on Friday, December 28."],
    ["a weekday alone", "No service Monday or on December 28."],
    ["a holiday without a fixed date", "No service on Thanksgiving and December 28."],
    ["a condition", "There may be no service on December 28."],
    [
      "an early end without a day",
      "Service will end early. Our Harbor route will not run on December 28.",
    ],
    ["weather", "Winter storm: no service on December 28."],
    ["a strike", "No service on December 28 because of a strike."],
    ["an emergency", "No service on December 28. Call for emergency trips."],
  ])("stays severe for %s", (_name, description) => {
    expect(ratedOn(["2026-12-23"], { title: "Notice", description })).toEqual(["severe"]);
  });

  it("stays severe for an undated loss that only a translation states", () => {
    expect(
      ratedOn(["2026-12-23"], {
        description: "No service on December 28.",
        sourceTranslations: [
          { field: "description", language: "fr", text: "Le service est suspendu." },
        ],
      }),
    ).toEqual(["severe"]);
  });

  describe("on one line, route or trip", () => {
    const reach = { line: { routeIds: ["7"] }, route: { routeIds: ["70"] } };
    /** Read by its own effect, as such notices are in feeds. */
    const readOn = (days: readonly string[], overrides: Partial<GenericAlert>) =>
      days.map((day) => {
        const now = at(`${day}T20:00:00Z`);
        const { alerts } = interpretSnapshot(
          {
            header: { version: "2.0", timestamp: now },
            tripUpdates: [],
            vehiclePositions: [],
            alerts: [{ ...posted, effect: "NO_SERVICE", ...overrides }],
          },
          {
            agencyId: "fictional",
            now,
            interpretation: { lineIds: ["7"] },
            manifest: {
              name: "Fictional County Transit",
              modes: ["bus"],
              timezone: "America/Vancouver",
              jurisdiction: { country: "ca" },
            } as unknown as AgencyManifest,
          },
        );
        const [{ severity, scope } = { severity: "none", scope: "none" }] = alerts.filter(
          ({ lifecycle }) => lifecycle === "active",
        );
        return `${scope} ${severity}`;
      });

    const westCoast = {
      title:
        "West Coast Express will not operate on Mon, Dec 28 in leiu of Boxing Day. Some online trip planners may incorrectly show trips operating on this day.",
      description:
        "Holiday schedule as follows:\nChristmas Eve: Thursday, Dec. 24\nWCE will operate earlier eastbound service on Dec. 24. Trains will depart from Waterfront Station at 1:00 p.m., 3:00 p.m., 4:20 p.m., 5:30 p.m., and 6:20 p.m. There are no changes to morning service.\nChristmas Day: Friday, Dec. 25\nNo Service\nBoxing Day (in lieu of): Monday, Dec. 28\nNo Service\nNew Years Eve: Thursday, Dec. 31\nWCE will operate earlier eastbound service on Dec. 31. Trains will depart from Waterfront Station at 1:00 p.m., 3:00 p.m., 4:20 p.m., 5:30 p.m., and 6:20 p.m. There are no changes to morning service.\nNew Years Day: Friday, Jan. 1\nNo Service",
    };
    const threeStats = {
      title: "Modified Service",
      description:
        "Please be advised that due to the upcoming holidays we have three stats. Christmas Day the 25th, Boxing Day which will be observed Dec 28th and New Year's Day on January 1. There will be no service on these three days.\nRegular transit service will run Dec 29, 30, 31 and full regular services will resume on January 4th.\nBC Transit thanks you for your patience and apologizes for any inconvenience this may cause. For information on schedules and to sign up for alerts, please visit www.bctransit.com",
    };

    it.each(["line", "route"] as const)("rates a %s severe only from its first day", (scope) => {
      const days = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-28", "2027-01-01"];
      const rated = (...severities: string[]) => severities.map((one) => `${scope} ${one}`);
      expect(readOn(days, { ...reach[scope], ...westCoast })).toEqual(
        rated("degraded", "severe", "severe", "severe", "severe"),
      );
      expect(readOn(days, { ...reach[scope], ...threeStats })).toEqual(
        rated("degraded", "degraded", "severe", "severe", "severe"),
      );
    });

    const trips = { ...reach.route, tripScoped: true as const, tripIds: ["a", "b", "c", "d"] };

    it("rates trips severe only from their day", () => {
      const description = "Evening trips are cancelled on December 24.";
      expect(
        readOn(["2026-12-23", "2026-12-24"], { ...trips, title: "Route 7", description }),
      ).toEqual(["trip degraded", "trip severe"]);
    });

    it.each<[string, Partial<GenericAlert>]>([
      [
        "departures listed without a day",
        { ...trips, description: "4:52 PM\n5:38 PM\nNo service on December 25." },
      ],
      [
        "a label without a day",
        {
          ...trips,
          title: "Cancelled Trips",
          description: "Select Route 1 cancellations after 3pm, Christmas Eve.",
        },
      ],
      [
        "days that don't match their count",
        { description: "Our holidays are December 25 and 28. No service on these three days." },
      ],
      [
        "days listed beside one that can't be read",
        { description: "Our holidays are Easter, December 25 and 28. No service on these days." },
      ],
      [
        "days that only bound the service before them",
        { description: "Buses run until December 25. No service on these days." },
      ],
      ["a bare loss under other words", { description: "December 25 schedule\nNo service" }],
      ["a bare loss above a day", { description: "No service\nDecember 25" }],
      ["a range that has begun", { description: "No service December 20 through January 8." }],
      [
        "a reopening day",
        { description: "All sailings are cancelled until repairs end. Next update December 29." },
      ],
    ])("stays severe for %s", (_name, overrides) => {
      const [rated] = readOn(["2026-12-23"], { ...reach.line, title: "Notice", ...overrides });
      expect(rated).toMatch(/ severe$/u);
    });

    it("leaves a stop closure as it was", () => {
      const stop = { stopScoped: true, affectedStations: ["Harbor Station"] };
      const [rated] = readOn(["2026-12-23"], {
        ...stop,
        title: "Harbor Station",
        description: "Harbor Station will be closed on December 25.",
      });
      expect(rated).toBe("station severe");
    });
  });

  it("reads a numeric day month first in the United States alone", () => {
    const description = "Our Harbor route will not run on 1/2/2027.";
    expect(ratedOn(["2026-12-23", "2027-01-02"], { description })).toEqual(["degraded", "severe"]);
  });
});
