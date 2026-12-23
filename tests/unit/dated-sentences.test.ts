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
    { agencyId: "fictional", now, interpretation },
  );
}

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

it.each([
  ["2026-12-22T17:00:00Z", ["upcoming", "normal"], ["upcoming", "normal"]],
  ["2026-12-31T05:00:00Z", ["active", "degraded"], ["upcoming", "normal"]],
  ["2027-01-01T05:00:00Z", ["expired", "degraded"], ["active", "severe"]],
  ["2027-01-02T04:59:59Z", ["expired", "degraded"], ["active", "severe"]],
  ["2027-01-02T05:00:00Z", ["expired", "degraded"], ["expired", "severe"]],
])("rates each day of a two-day holiday notice on its own at %s", (now, eve, day) => {
  expect(read(now)).toEqual([
    [EVE, ...eve],
    [DAY, ...day],
  ]);
});

it("shows the whole original notice on each day", () => {
  const { alerts } = snapshotAt(at("2026-12-22T17:00:00Z"), [notice]);

  expect(alerts.map(({ title, description }) => [title, description])).toEqual([
    [notice.title, EVE_AND_DAY],
    [notice.title, EVE_AND_DAY],
  ]);
});

it("leaves the notice whole for an agency that has not opted in", () => {
  expect(read("2026-12-22T17:00:00Z", {}, {})).toEqual([["holiday", "active", "severe"]]);
});

it("reads a long reason that ends in unknown wording without stalling", () => {
  const description =
    "There will be no service on December 25, so our employees can enjoy the holiday with their family, friends.";
  expect(read("2026-12-23T17:00:00Z", { description }).map(([id]) => id)).toContain("holiday");
}, 3_000);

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

  it("reads one ordinal date among courtesies", () => {
    const title =
      "Fictional Transit will not operate on Friday, January 1st, in observance of New Year's Day. Please plan your trips accordingly. Thank you for riding Fictional Transit.";

    expect(read("2026-12-22T17:00:00Z", { title, description: undefined })).toEqual([
      [DAY, "upcoming", "normal"],
    ]);
  });
});

describe("a notice that is not plain", () => {
  const loss = "There will be no service on New Year's Day, Friday, January 1, 2027.";
  it.each<[string, Partial<GenericAlert>]>([
    ["has a sentence without a date", { description: `${loss} There is no service today.` }],
    ["states a range", { description: "There will be no service on January 1 - 3, 2027." }],
    ["runs until a date", { description: "There is no service until January 1, 2027." }],
    ["starts from a date", { description: "Starting January 1, 2027, there will be no service." }],
    ["names the wrong weekday", { description: "No service on Monday, January 1, 2027." }],
    ["names an impossible date", { description: "No service on February 30, 2027." }],
    ["says more in its title", { title: "Route 5 detour and holiday service" }],
    ["states its own effect", { effect: "DETOUR" }],
    ["states its own impact period", { impactPeriods: [{ startsAt: notice.startsAt }] }],
    ["names a day outside its feed period", { endsAt: at("2026-12-30T05:00:00Z") }],
    [
      "says more in another language",
      {
        sourceTranslations: [
          { field: "description", text: "Aucun service aujourd'hui.", language: "fr" },
        ],
      },
    ],
  ])("keeps one notice on its feed period when it %s", (_name, overrides) => {
    const now = "2026-12-22T17:00:00Z";

    expect(read(now, overrides)).toEqual(read(now, overrides, {}));
    expect(read(now, overrides)).toEqual([["holiday", "active", expect.any(String)]]);
  });
});

describe("a holiday notice posted days ahead", () => {
  const inObservance =
    "In observance of Christmas Day, there will be no bus service. All Fictional Transit customer service centers and administrative offices will be closed.";
  const twoDays =
    "There will be no bus service on Christmas Day (Friday, December 25th) and New Years Day ( Friday, January 1st).";
  const spanish =
    "No habrá servicio de autobús el día de Navidad (25 de diciembre) ni el día de Año Nuevo (1 de enero).";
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
    ["a holiday without a date", { description: inObservance }, ["12-25"]],
    ["two dates in one sentence", { title: twoDayTitle, description: twoDays }, ["12-25", "01-01"]],
    [
      "its text twice with a Spanish copy",
      { title: twoDayTitle, description: `${twoDays}\n${spanish}\n${twoDays} ${spanish}` },
      ["12-25", "01-01"],
    ],
    [
      "a holiday with a numeric date",
      {
        title: "No Service Christmas Day",
        description: "Transit will not operate on Christmas Day, 12/25/26.",
      },
      ["12-25"],
    ],
    [
      "a numeric date without the word on",
      {
        title: "No Service New Year's Day",
        description: "Transit will not operate New Year's Day, 1/1/2027.",
      },
      ["01-01"],
    ],
    [
      "two holidays without dates",
      { description: "No service on Christmas Eve and Christmas Day." },
      ["12-24", "12-25"],
    ],
    [
      "two bare dates",
      { description: "No service on December 25 and January 1." },
      ["12-25", "01-01"],
    ],
    [
      "a holiday on the day it is posted",
      {
        description: inObservance,
        startsAt: at("2026-12-25T17:00:00Z"),
        updatedAt: at("2026-12-25T17:00:00Z"),
      },
      ["12-25"],
    ],
    [
      "a holiday in a feed that restamps each read",
      { description: inObservance, updatedAt: at("2026-12-27T17:00:00Z") },
      ["12-25"],
    ],
    [
      "a weekday before a numeric date, then a phone number",
      {
        title: "Holiday notice",
        description:
          "ALL ROUTES WILL NOT BE RUNNING ON CHRISTMAS DAY FRIDAY 12/25/26.  555.010.5550.",
      },
      ["12-25"],
    ],
    [
      "a phone number with no full stop before it",
      {
        title: "Holiday notice",
        description:
          "ALL ROUTES WILL NOT BE RUNNING ON NEW YEARS DAY FRIDAY 1/1/2027 555.010.5550.",
      },
      ["01-01"],
    ],
  ])("is a loss only on the days it names when it states %s", (_name, overrides, days) => {
    expect(lossDays(overrides)).toEqual(days);
  });

  it.each<[string, Partial<GenericAlert>]>([
    ...[
      "There will be no service until Christmas Day.",
      "There will be no service until after Christmas Day.",
      "There will be no service after Christmas Day.",
      "There will be no service starting Christmas Eve.",
      "Starting Christmas Eve, there will be no service.",
      "There will be no service Christmas Eve through New Year's Day.",
      "There will be no service from Christmas Eve to New Year's Day.",
      "There will be no service on Christmas Eve, Christmas Day and New Year's Day.",
      "There will be no service on Christmas Day or on Route 5 until further notice.",
      "There will be no service on Christmas Day and until further notice.",
      "There will be no service on Christmas.",
      "There will be no service over the New Year.",
      "There will be no service on Christmas Day (Thursday, December 25th).",
      "There will be no service on Christmas Day (December 26th).",
      "There will be no service on Christmas Day, 12/26/26.",
      "There will be no service on Christmas Day, 25/12/26.",
      "There will be no service on Christmas Day Thursday 12/25/26.",
      "There will be no service on 12/25/26.",
      "There will be no service on Christmas Day, 12/25/26 - 12/27/26.",
      "There will be no service on January 1 and December 25.",
      `${inObservance} There is no service today.`,
    ].map((description): [string, Partial<GenericAlert>] => [description, { description }]),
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
    ...[
      spanish.replace("25 de", "24 de"),
      spanish.replace("1 de enero", "2 de enero"),
      spanish.replace(" (1 de enero)", ""),
      "No habrá servicio de autobús el jueves 25 de diciembre y el 1 de enero.",
      "No habrá servicio de autobús desde el 25 de diciembre hasta el 1 de enero.",
      "No hay servicio hoy.",
    ].map((copy): [string, Partial<GenericAlert>] => [copy, { description: `${twoDays} ${copy}` }]),
    [
      "a holiday observed on a weekend",
      {
        description: inObservance,
        startsAt: at("2027-12-18T20:00:00Z"),
        updatedAt: at("2027-12-18T20:00:00Z"),
      },
    ],
    [
      "a notice posted after its holiday",
      { description: inObservance, updatedAt: at("2025-12-26T20:00:00Z"), startsAt: undefined },
    ],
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

  it.each([
    ["2026-12-22T17:00:00Z", []],
    ["2026-12-24T17:00:00Z", []],
    ["2026-12-25T04:59:59Z", []],
    ["2026-12-25T05:00:00Z", ["2026-12-25T05:00:00.000Z"]],
    ["2026-12-26T04:59:59Z", ["2026-12-25T05:00:00.000Z"]],
    ["2026-12-26T05:00:00Z", []],
    ["2026-12-31T17:00:00Z", []],
    ["2027-01-01T17:00:00Z", ["2027-01-01T05:00:00.000Z"]],
  ])("suspends the network only on each stated day at %s", (now, suspended) => {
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

  it.each([
    ["2026-12-22T17:00:00Z", ["degraded"]],
    ["2026-12-25T17:00:00Z", ["degraded", "severe"]],
    ["2026-12-26T17:00:00Z", ["degraded"]],
  ])("reads a closed day joined to an early end at %s", (now, severities) => {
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
  });

  it.each([
    "Route 5 will end at 7 p.m. on Christmas Eve (December 24), with no service on Christmas Day (December 25).",
    "Saturday routes end at 7 p.m. on December 24, with no service on December 25.",
    "The Trolley ends at 7 p.m. on Christmas Eve (December 24), with no service on December 25.",
  ])("adds no closure for a day joined to part of the service: %s", (text) => {
    expect(
      endingEarly("2026-12-25T17:00:00Z", text).filter(({ id }) => id.includes("#date-")),
    ).toEqual([]);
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

  it("keeps the notice apart from a closure that is its whole wording", () => {
    const text = "We are closed on December 25.";
    const bare = { ...board, title: text, description: undefined, effect: "NO_SERVICE" };
    const now = at("2026-12-22T17:00:00Z");

    const { alerts } = snapshotAt(now, [bare], opted);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toEqual(snapshotAt(now, [bare], mild).alerts[0]);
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
        "There will be no transit service on Christmas Day (December 25) or New Year’s Day (January 1).\nOn Boxing Day (December 26), transit will operate on a Sunday service schedule, with an earlier start time of 7 a.m.",
        [DAY_25, DAY_1],
      ],
      [
        "Fictional Announces 2026 Holiday Service Changes (download as a PDF) Fictional will be closed and no services will operate on the following days: Friday, December 25 – Christmas Day Friday, January 1, 2027 – New Year’s Day Local Routes & Rides on Demand Holiday Service Changes Fictional will close early on: Thursday, […]",
        [DAY_25, DAY_1],
      ],
      [
        "FTA will be closed to observe Christmas on 12/25/2026.\nRegular service to resume Saturday, 12/26/26",
        [DAY_25],
      ],
      ["There will be no FTA service on December 25. Have a great season.", [DAY_25]],
      ["December 25 there will be no bus service in observance of Christmas. Cheers.", [DAY_25]],
      [
        "The Fictional Transit Authority will be closed on Friday, December 25, 2026, and on Friday, January 1, 2027, so that our employees can spend Christmas and New Year’s Day with their families.\nWe will also be running modified schedules for Christmas and New Year’s Eve (December 24th, and December 31st). Please find the modified schedules below.\nIf you have any questions, please contact Customer Service at (555) 010-0100.",
        [DAY_25, DAY_1],
      ],
      [
        "Fictional Transit and Sweet Valley Coastal Transportation will not be running on Christmas Eve and Christmas Day. We will be running the Trips 1-7 on New Years Eve and Closed New Years Day.\nClose banner",
        [EVE_24, DAY_25, DAY_1],
      ],
      [
        "December 1, 2026\nSome FTA routes will stop service early on Christmas Eve – Thursday, December 24, 2026.\nThere will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026.\nRegular Saturday service on Saturday, December 26, 2026.\nThere will be NO FTA service and the FTA Offices will be CLOSED on New Year’s Day – Friday, January 1, 2027.\nView the FTA Holiday Rider Alert below for the last departure time of each route that is ending service early.",
        [DAY_25, DAY_1],
      ],
    ])("adds each closed day of %j", (description, days) => {
      expect(daysFor(description)).toEqual(days);
    });

    it("keeps a closed day whose sentence also names the day before it", () => {
      const description = "No service on Christmas Eve and Christmas Day. Have a great season.";

      expect(daysFor(description, {}, "2026-12-25T17:00:00Z")).toEqual([EVE_24, DAY_25]);
    });

    it("starts a closed day once the night before's late buses stop", () => {
      const description =
        "There will be no service on December 25 or January 1.\nOn New Year’s Eve (December 31), regular weekday service will operate, with service extended until 3 a.m. and free service after 5 p.m.";

      expect(daysFor(description)).toEqual([DAY_25, "2027-01-01T08:00"]);
    });

    it.each([
      // Another agency's notice on a shared board.
      "XYZ will be closed to observe Christmas, 12/25/26. Cheers.",
      "There will be no XYZ service on December 25. Cheers.",
      "The Other County Transportation Authority will be closed on December 25. Cheers.",
      // Less than the whole service.
      "There will be no Nightline Bus service on December 25. Cheers.",
      "There will be no regular FTA service on December 25. Cheers.",
      "Fictional Transit offices will be closed on December 25. Cheers.",
      "Fictional Transit will be closed on December 25 except Route 5. Cheers.",
      "Fictional Transit will be closed on December 25, so our employees can rest but Route 5 runs. Cheers.",
      // Days that don't agree or can't be read whole.
      "FTA will be closed to observe Christmas on 12/26/2026. Cheers.",
      "FTA will be closed to observe Christmas on 25/12/2026. Cheers.",
      "Fictional will be closed on the following days: Thursday, December 25 – Christmas Day",
      "Fictional will be closed on the following days: Friday, December 25 – New Year's Day",
      "There will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25,…",
      "There will be NO XYZ service and the XYZ Offices will be CLOSED on Christmas Day – Friday, December 25, 2026. Cheers.",
      "There will be NO Route 5 service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026. Cheers.",
      "The FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026. Cheers.",
      "There will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Thursday, December 24, 2026. Cheers.",
      "There will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026, until noon. Cheers.",
      "There will be NO FTA service and the FTA Offices will be CLOSED on Christmas Day – Friday, December 25, 2026.\nDecember 25, 2026\nSunday schedule",
      "Fictional Transit will be closed on December 25 or December 26. Cheers.",
      "Fictional Transit will be closed on December 25. Modified schedules run on Christmas and New Year's Eve.",
      // A board that keeps last year's notice.
      "Fictional Transit will be closed on Thursday, December 25, 2025. Cheers.",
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

    it("reads days listed under a heading that names the whole agency", () => {
      const headed = {
        title: "Fictional Transit Holiday Hours",
        description: `Fictional Transit will operate:\n${HEADED}`,
      };
      expect(ratings("2026-12-24T17:00:00Z", headed)).toEqual(["notice degraded"]);
      expect(ratings("2026-12-25T17:00:00Z", headed)).toContain("2026-12-25 severe");
      expect(ratings("2027-01-01T17:00:00Z", headed)).toEqual(["notice degraded"]);
    });

    it.each<[string, string[], string[]]>([
      ["2026-12-22T17:00:00Z", [], []],
      ["2026-12-25T04:59:00Z", [], []],
      ["2026-12-25T05:00:00Z", ["2026-12-25 severe"], ["2026-12-25 severe"]],
      ["2026-12-26T05:00:00Z", [], []],
      ["2027-01-01T17:00:00Z", ["2027-01-01 severe"], []],
      ["2027-01-02T17:00:00Z", [], []],
    ])("suspends only the closed days and stays a warning at %s", (now, bothDays, listedDays) => {
      expect(ratings(now, both).sort()).toEqual([...bothDays, "notice degraded"]);
      expect(ratings(now, listed).sort()).toEqual([...listedDays, "notice degraded"]);
    });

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
      expect(ratings("2026-12-22T17:00:00Z", overrides)).toEqual(["notice severe"]);
    });

    describe("putting each date on a line of its own", () => {
      const headed = {
        title: "Fictional Holiday Schedule",
        description:
          "Thursday, 12/24/26\nFictional Fixed Route Service will end at 3 PM\nLast pickups at 3 PM\nGo to www.example.com to see last trip times.\nFriday, 12/25/26\nFictional will be closed.\nSaturday, 12/26/26\nRegular service will resume.\nwww.example.com",
      };
      const headedOn = (now: string, from = "", to = "") =>
        ratings(
          now,
          { ...headed, description: headed.description.replace(from, to) },
          { shortName: "Fictional" },
        ).sort();

      it.each<[string, string[]]>([
        ["2026-12-24T17:00:00Z", []],
        ["2026-12-25T17:00:00Z", ["2026-12-25 severe"]],
        ["2026-12-26T17:00:00Z", []],
      ])("suspends only the closed day at %s", (now, days) => {
        expect(headedOn(now)).toEqual([...days, "notice degraded"]);
      });

      it("reads a heading that names its month", () => {
        expect(
          headedOn("2026-12-25T17:00:00Z", "Friday, 12/25/26", "Friday, December 25, 2026:"),
        ).toContain("2026-12-25 severe");
      });

      it.each([
        ["Friday, 12/25/26", "Thursday, 12/25/26"],
        ["Friday, 12/25/26", "12/25/26"],
        ["Friday, 12/25/26", "Friday, 12/25/26 - Saturday, 12/26/26"],
        ["Friday, 12/25/26\n", "Friday, 12/25/26\n\n"],
        ["Fictional will be closed.", "Fictional will be closed until noon."],
        ["Fictional will be closed.", "Fictional offices will be closed."],
        ["Fictional will be closed.", "Route 5 will be closed."],
        ["Fictional will be closed.", "Fictional will be closed.\nRoute 5 will operate."],
        ["Fictional will be closed.", "Fictional will be closed on January 1, 2027."],
        ["Saturday, 12/26/26\n", "\n"],
      ])("adds no closed day with %j as %j", (from, to) => {
        expect(headed.description).toContain(from);
        for (const day of ["24", "25", "26"])
          expect(headedOn(`2026-12-${day}T17:00:00Z`, from, to).join()).not.toContain("severe");
      });
    });

    describe("pointing to a page for details", () => {
      const pointed = {
        title: "HOLIDAY SERVICE",
        description:
          "Reduced services on Christmas Eve. No service on Christmas Day. Details: example.org/holidays",
      };

      it.each<[string, string[]]>([
        ["2026-12-24T17:00:00Z", ["notice degraded"]],
        ["2026-12-25T17:00:00Z", ["2026-12-25 severe", "notice degraded"]],
      ])("suspends only the closed day at %s", (now, expected) => {
        expect(ratings(now, pointed).sort()).toEqual(expected);
      });

      it.each<[string, Partial<GenericAlert>]>([
        ["a title about a route", { title: "ROUTE 5 HOLIDAY SERVICE" }],
        ["a title about a stop", { title: "HOLIDAY SERVICE AT MAIN STREET STOP" }],
        ["a title about an office", { title: "HOLIDAY OFFICE SERVICE" }],
        [
          "details that name a route",
          { description: `${pointed.description}\nDetails: Route 5 runs` },
        ],
        [
          "a heading over other wording",
          { description: pointed.description.replace("Details:", "Both days:") },
        ],
      ])("stays severe with %s", (_name, overrides) => {
        expect(ratings("2026-12-23T17:00:00Z", { ...pointed, ...overrides })).toEqual([
          "notice severe",
        ]);
      });
    });

    it.each([
      "The Main Street lobby closes at noon on December 24 and we will be closed on Christmas Day.",
      "Customer service ends at 3pm on December 24 and we will be closed on Christmas Day.",
      "Pass sales end at noon on December 24, and we will be closed on Christmas Day.",
      "Our office is open until noon on December 24 and we will be closed on Christmas Day.",
      "The maintenance facility closes early on December 24 and we will be closed on Christmas Day.",
    ])("adds no closed day when we may be a place: %s", (description) => {
      const title = "Holiday service";
      const [reading] = datedNotices({ ...board, title, description }, "America/New_York", {
        name: "Fictional Transit",
        modes: ["bus"],
      });
      expect(reading?.sourceFields?.closedDaysRead).toBeUndefined();
      expect(ratings("2026-12-25T17:00:00Z", { title, description }).join()).not.toContain("#date");
      expect(ratings("2026-12-25T17:00:00Z", { title, description })).toHaveLength(1);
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

      it.each<[string, string[]]>([
        ["2026-12-23T17:00:00Z", ["notice degraded"]],
        ["2026-12-24T17:00:00Z", ["notice degraded"]],
        ["2026-12-25T05:00:00Z", ["2026-12-25 severe", "notice degraded"]],
        ["2026-12-26T04:59:00Z", ["2026-12-25 severe"]],
        ["2026-12-26T05:00:00Z", []],
      ])("suspends the whole closed day at %s", (now, expected) => {
        expect(joinedOn(now)).toEqual(expected);
      });

      it.each([
        ["AND WE", "AND FICTIONAL"],
        ["AND WE", ", AND FICTIONAL TRANSIT"],
        ["ON CHRISTMAS DAY", "FRIDAY, DECEMBER 25, 2026"],
      ])("also reads %s as %s", (from, to) => {
        expect(joinedOn("2026-12-25T17:00:00Z", from, to)).toContain("2026-12-25 severe");
      });

      it.each([
        ["AND WE WILL", "AND OUR OFFICES WILL"],
        ["AND WE WILL", "AND FICTIONAL OFFICES WILL"],
        ["AND WE WILL", "AND OTHER COUNTY WILL"],
        ["AND WE WILL", "AND ROUTE 5 WILL"],
        ["AND WE WILL", "AND WE MAY"],
        ["CLOSED ON", "CLOSED AT MAIN STREET ON"],
        ["CHRISTMAS DAY.", "CHRISTMAS DAY IF IT SNOWS."],
        ["CHRISTMAS DAY.", "CHRISTMAS DAY UNTIL NOON."],
        ["FICTIONAL WILL END", "IF IT SNOWS, FICTIONAL WILL END"],
        ["4-2 MAIN ST HUB", "4-2 RUNS ON CHRISTMAS DAY"],
        ["4-2 MAIN ST HUB", "4-2 ONLY"],
        ["ANY QUESTION", "ROUTE 5 WILL OPERATE"],
        ["DECEMBER 24TH", "DECEMBER 25TH"],
      ])("adds no closed day with %s as %s", (from, to) => {
        expect(joined.description).toContain(from);
        expect(joinedOn("2026-12-25T17:00:00Z", from, to)).toEqual(["notice degraded"]);
      });
    });

    describe("listing each route's hours on another day", () => {
      const CAPTION = "Routes Affected: 1 2 4";
      const HOURS =
        "The full service schedule is as follows:\nRoute 1 will operate until about 8:15pm, with the last trip leaving Main Street at 7:13pm.\nRoute 2 will operate as scheduled.\nThe Harbor Line will end at 7:45pm.";
      const OFFICES = "All Fictional offices will be closed on Christmas Day (December 25th).";
      const EVE =
        "Riders should note that service on Thursday, December 24th (Christmas Eve) will end earlier than originally scheduled.";
      const LOSS = "There will be no service on Christmas Day.";
      const hours = [
        CAPTION,
        "Effective Date: 12/15/26",
        "Fictional announces schedule changes for the 2026 Holiday season.",
        EVE,
        HOURS,
        OFFICES,
        LOSS,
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
        ["2026-12-26T17:00:00Z", []],
        ["2027-02-20T17:00:00Z", []],
      ])("suspends only the closed day at %s", (now, days) => {
        expect(hoursOn(now)).toEqual([...days, "notice degraded"]);
      });

      it.each([
        "Our offices will be closed on Christmas Day.",
        "Fictional Transit's customer service office will be closed on Friday, December 25.",
        "The Fictional Transit administrative offices and customer service center are closed on December 25.",
      ])("reads past %s", (offices) => {
        expect(hoursOn("2026-12-23T17:00:00Z", hours.replace(OFFICES, offices))).toEqual([
          "notice degraded",
        ]);
      });

      it.each<[string, string, string]>([
        [
          "routes and offices",
          OFFICES,
          "All Fictional routes and offices will be closed on Christmas Day.",
        ],
        [
          "offices and a route",
          OFFICES,
          "All Fictional offices and Route 1 will be closed on Christmas Day.",
        ],
        [
          "another agency's offices",
          OFFICES,
          "All Other County offices will be closed on Christmas Day.",
        ],
        [
          "a station's offices",
          OFFICES,
          "The bus station offices will be closed on Christmas Day.",
        ],
        [
          "offices with an exception",
          OFFICES,
          "Our offices will be closed on Christmas Day except Route 1.",
        ],
        ["offices with no end", OFFICES, "Our offices will be closed until further notice."],
        ["a caption of half the routes", CAPTION, "Routes Affected: 1 2"],
        ["a route that stops running", "will operate as scheduled", "will not operate"],
        ["hours that lose trips", "leaving Main Street at 7:13pm", "cancelled"],
        ["hours that name the closed day", "at 7:13pm", "on Christmas Day"],
        ["hours for no day", `${EVE}\n`, ""],
        ["hours for the closed day", EVE, "Christmas Day service is limited."],
        ["a route after the hours", LOSS, `Route 2 will operate as scheduled.\n${LOSS}`],
      ])("stays severe with %s", (_name, from, to) => {
        const changed = hours.replace(from, to);
        expect(changed).not.toBe(hours);
        expect(hoursOn("2026-12-23T17:00:00Z", changed)).toEqual(["notice severe"]);
      });

      it("reads the agency closing with its offices as a closure", () => {
        const closed = "Fictional and its offices will be closed on Christmas Day.";
        const description = hours.replace(LOSS, "").replace(OFFICES, closed);
        expect(hoursOn("2026-12-25T17:00:00Z", description)).toEqual([
          "2026-12-25 severe",
          "notice degraded",
        ]);
      });

      it("stays severe after an unstated year's holiday", () => {
        const undatedNotice = hours.replace("Effective Date: 12/15/26\n", "");
        expect(hoursOn("2026-12-26T17:00:00Z", undatedNotice)).toEqual(["notice severe"]);
      });
    });

    it("stays a warning while a board keeps it long after its days", () => {
      expect(ratings("2027-02-20T17:00:00Z", both)).toEqual(["notice degraded"]);
      expect(ratings("2027-02-20T17:00:00Z", listed)).toEqual(["notice degraded"]);
    });
  });

  describe("read from a page", () => {
    const url = "https://www.example.com/news";
    const lossRule = (...textPatterns: [string, ...string[]]) => ({
      match: { sourceField: "closedDaysRead", sourceValue: true, textPatterns },
      result: { kind: "delay", severity: "degraded" } as const,
    });
    const ONE_LOSS =
      "^(?!.*\\bno service\\b.*\\bno service\\b).*\\bdecember 25th \\| no service\\b";
    const CARD =
      '<div class="card"><h2>No Service on Christmas Day or New Year\u2019s Day</h2><p>All Routes</p><p>All Fictional Transit services will not operate on Friday, December 25, 2026, or Friday, January 1, 2027, in observance of Christmas Day and New Year\u2019s Day. Christmas Eve and New Year\u2019s Eve both have regular service hours. Happy Holidays!</p><p>12/25/26 - 1/2/27</p></div>';
    const LIST =
      '<div class="card"><h2>Free Fare Schedule for December 2026</h2><p>Get free rides on all fixed-route services for the entire month of December 1\u201331, 2026!</p><p>Note the following holiday service schedule exceptions:</p><ul><li>Thursday, December 24th | Sunday Service Schedule</li><li>Friday, December 25th | No Service</li></ul></div>';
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
              url,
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

    it.each([
      ["a card", CARD, [CARD_RULE], true],
      ["a list of exceptions", LIST, [lossRule(ONE_LOSS)], false],
      [
        "an article",
        ARTICLE,
        [
          {
            match: { titleIncludes: ["holiday service changes"] },
            result: { kind: "delay", severity: "degraded" } as const,
          },
        ],
        true,
      ],
    ] as const)("suspends only the closed days of %s", async (_name, card, rules, isJanuary) => {
      const open = ["notice degraded"];
      expect(await activeOn("2026-12-22T17:00:00Z", card, rules)).toEqual(open);
      expect(await activeOn("2026-12-25T17:00:00Z", card, rules)).toEqual([
        "2026-12-25 severe",
        ...open,
      ]);
      expect(await activeOn("2026-12-26T17:00:00Z", card, rules)).toEqual(open);
      expect(await activeOn("2027-01-01T17:00:00Z", card, rules)).toEqual([
        ...(isJanuary ? ["2027-01-01 severe"] : []),
        ...open,
      ]);
    });

    it.each([
      ["a card", CARD.replace("Happy Holidays!", "Route 5 has no service today."), [CARD_RULE]],
      [
        "a list",
        LIST.replace("</ul>", "</ul><p>Route 5 has no service today.</p>"),
        [lossRule(ONE_LOSS)],
      ],
    ] as const)("keeps %s with a second loss a suspension", async (_name, card, rules) => {
      expect(await activeOn("2026-12-22T17:00:00Z", card, rules)).toEqual(["notice severe"]);
    });
  });

  it("adds a closed day that only the title gives", () => {
    const title = "No Service on Christmas Day (December 25th) and New Years Day (January 1st)";
    const description = "There will be no service on Christmas Day.";

    expect(addedDays({ title, description })).toEqual(["2026-12-25", "2027-01-01"]);
  });

  it("reaches only the notice's routes when it names some", () => {
    const routes = { ...board, agencyWide: undefined, routeIds: ["7"] };

    expect(added("2026-12-25T17:00:00Z", [routes])).toMatchObject([
      { scope: "route", affectedRouteIds: ["7"], severity: "severe" },
      { scope: "route", affectedRouteIds: ["7"] },
    ]);
  });

  it.each<[string, string[]]>([
    ["There will be no service on Friday, December 25. Have a great season.", ["2026-12-25"]],
    ["We will be closed on Christmas Day. Have a great season.", ["2026-12-25"]],
    [
      "No service Christmas Day or New Year's Day. Service ends early both eves @6pm. See specifics: https://www.example.com/no-service-christmas-day/",
      ["2026-12-25", "2027-01-01"],
    ],
    ["No service on Christmas Day. See specifics: Route 5 runs.", []],
    ["No service on Christmas Day or New Year's Day.", ["2026-12-25", "2027-01-01"]],
    ["We're closed on January 1. Merry Christmas and Happy New Year!", ["2027-01-01"]],
    ["On December 25, 2026, we will be closed. Call 555-010-5525.", ["2026-12-25"]],
    ["All routes will not run on December 25. Have a great season.", ["2026-12-25"]],
    [
      "Buses will not provide service on Christmas Day, December 25, 2026. Have a great season.",
      ["2026-12-25"],
    ],
    ["We will not provide late service on December 25. Have a great season.", []],
    ["No service on December 25. Buses will not run on December 25. Cheers.", ["2026-12-25"]],
    ["No service on Christmas Day. Service resumes January 2.", ["2026-12-25"]],
    ["We are closed on December 25. Saturday service runs on December 26.", ["2026-12-25"]],
  ])("adds each plainly closed day: %s", (description, days) => {
    expect(addedDays({ description })).toEqual(days);
  });

  it.each<[string, Pick<AgencyManifest, "name" | "modes">, number]>([
    [
      "Fictional Transit will not operate",
      { name: "Fictional Transit Authority", modes: ["bus"] },
      1,
    ],
    ["Fictional Transit will not operate", { name: "Other Transit", modes: ["bus"] }, 0],
    ["There is no bus service", { name: "Other Transit", modes: ["bus"] }, 1],
    ["There is no bus service", { name: "Other Transit", modes: ["bus", "rail"] }, 0],
    ["There is no service", { name: "Other Transit", modes: ["bus", "rail"] }, 1],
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

  it.each([
    // Wrong or unclear days.
    "In observance of the Christmas and New Year's Day holidays, there will be no service on Thursday, December 25, 2026 and Friday, January 1, 2027.",
    "There will be no service on Thursday, December 25, 2026 and Friday, January 1, 2027. Thank you.",
    "We are closed on Thursday, December 25. Have a great season.",
    "We are closed December 25 - 27. Have a great season.",
    "We are closed December 24 through December 26. Have a great season.",
    "We are closed until December 25. Have a great season.",
    "We are closed after December 25. Have a great season.",
    "Starting December 25 we are closed. Have a great season.",
    "We are closed on March 25, 2027. Have a great season.",
    "We may be closed on December 25. Have a great season.",
    "If it snows, we are closed on December 25. Have a great season.",
    // Less than the whole service.
    "Our offices are closed on December 25. Have a great season.",
    "The downtown terminal will be closed on December 25. Have a great season.",
    "Route 5 will not operate on December 25. Have a great season.",
    "Nightline Bus Service will not operate on December 25. Have a great season.",
    "Paratransit will not run on December 25. Have a great season.",
    "Route 5 will not provide bus service on December 25. Have a great season.",
    "There will be no regular service on December 25. Have a great season.",
    "We are closed at Main Street on December 25. Have a great season.",
    "Customer service office:\nWe are closed on December 25.",
    // Exceptions, in the sentence or beside it.
    "We are closed on Christmas Day except for Route 5. Have a great season.",
    "We are closed on December 25. Route 5 will operate.",
    "We are closed on December 25.\nexcept Route 5",
    "We are closed on December 25. Shuttles go to the airport.",
    "We are closed on December 25. Limited service may be available.",
    "We are closed on December 25. A holiday schedule runs on Christmas Day.",
    "We are closed on December 25. December 24 and 25 we run until 7pm.",
    "We are closed on December 25. December 24 through 31 is a Saturday schedule.",
    "We are closed on December 25. Buses leave hourly on Fridays and Friday evenings.",
    "We are closed on December 25. Buses leave hourly on both days.",
    "We are closed on December 25. No service on Thursday, December 25, 2026.",
    "We are closed on December 25. Correction: we are open.",
  ])("adds nothing for %s", (description) => {
    expect(addedDays({ description })).toEqual([]);
  });

  const plainly = "We are closed on December 25. Have a great season.";
  it.each<[string, Partial<GenericAlert>]>([
    ["names a route in its title", { title: "Route 5 holiday service" }],
    ["is about a stop", { affectedStations: ["100"] }],
    ["is about trips", { tripIds: ["t1"], tripScoped: true, agencyWide: undefined }],
    ["states its own effect", { effect: "DETOUR" }],
    ["states its own impact period", { impactPeriods: [{ startsAt: board.startsAt }] }],
    ["ends before the day", { endsAt: at("2026-12-24T05:00:00Z") }],
    [
      "says more in another language",
      { sourceTranslations: [{ field: "description", text: "Aucun service.", language: "fr" }] },
    ],
  ])("adds nothing to a notice that %s", (_name, overrides) => {
    expect(addedDays({ description: plainly })).toEqual(["2026-12-25"]);
    expect(addedDays({ description: plainly, ...overrides })).toEqual([]);
  });

  describe("whose parts each start with a numeric day", () => {
    const title = "HOLIDAY ALERT: Dec. 24 & 25";
    const eve = "12/24 - Offices & CSC are closed. Buses run as normal.";
    const labelled = `All\nCurrent\n${eve} 12/25 - Offices closed, buses do not run.\n[Details](https://www.example.com/alerts)`;
    const card = { effect: undefined, startsAt: 0, endsAt: undefined };

    it.each([
      ["the title's days", {}],
      ["no offices", { description: `${eve} 12/25 - No bus service.` }],
      ["a stamp after the day", { updatedAt: at("2027-01-05T17:00:00Z") }],
    ])("adds the closed day alone with %s", (_name, overrides) => {
      const updatedAt = at("2026-12-22T17:00:00Z");
      expect(addedDays({ ...card, title, description: labelled, updatedAt, ...overrides })).toEqual(
        ["2026-12-25"],
      );
    });

    it.each<[string, Partial<GenericAlert>]>([
      ["a title without the days", { title: "Holiday alert" }],
      ["a title with another day", { title: "HOLIDAY ALERT: Dec. 24 & 26" }],
      ["a title with fewer days", { title: "HOLIDAY ALERT: Dec. 25" }],
      ["a title with a range", { title: "HOLIDAY ALERT: Dec. 24 - 25" }],
      ["a title with a route", { title: "Route 5 ALERT: Dec. 24 & 25" }],
      ["days far from now", { updatedAt: at("2026-10-01T17:00:00Z") }],
      ...[
        `${eve} 12/25 - Buses do not run past Main St.`,
        `${eve} 12/25 - Route 5 buses do not run.`,
        `${eve} 12/25 - Buses do not run, except Route 5.`,
        `${eve} 12/25 - Buses do not run. Route 5 runs as normal.`,
        `${eve} 12/25 - Buses do not run until noon.`,
        `${eve} 12/25 - Offices closed.`,
        `${eve} Shuttles also run on 12/25. 12/25 - Buses do not run.`,
        `${eve} Buses run both days. 12/25 - Buses do not run.`,
        `${eve} 12/25 - Buses do not run. 12/25 - Buses run hourly.`,
        "12/24 & 12/25 - Buses do not run.",
        "12/24 - 12/25 - Buses do not run.",
        `Route 5: ${eve} 12/25 - Buses do not run.`,
        "24/12 - Buses run as normal. 25/12 - Buses do not run.",
      ].map((description): [string, Partial<GenericAlert>] => [description, { description }]),
    ])("adds nothing with %s", (_name, overrides) => {
      const updatedAt = at("2026-12-22T17:00:00Z");
      expect(addedDays({ ...card, title, description: labelled, updatedAt, ...overrides })).toEqual(
        [],
      );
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
      ["a longer span", { ...christmas, title: "Fictional Tranist - 12/24-26, 2026" }],
      ["another year", { ...christmas, title: "Fictional Tranist - 12/24-25, 2025" }],
      ["a route's title", { ...christmas, title: "Route 5 - 12/24-25, 2026" }],
      ["one route's loss", { ...christmas, description: `${EVE}\n12/25: No Route B Service` }],
      [
        "a later exception",
        { ...christmas, description: `${christmas.description}\nRoute A runs.` },
      ],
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

    it.each([
      "12/24: No service after 1:30 PM",
      "12/24: Closed at noon",
      "12/24: Route A until noon. Buses won\u2019t run later",
    ])("adds the closed day but doesn't vouch for the rest with %s", (eve) => {
      const parts = read({ ...christmas, description: `${eve}\n12/25: No Service` });
      expect(days(parts)).toEqual(["2026-12-25"]);
      expect(parts[0]!.sourceFields?.closedDaysRead).toBeUndefined();
    });
  });

  it("dates a day without a year within the feed's period, whenever the feed was stamped", () => {
    for (const updatedAt of [
      "2026-07-10T12:00:00Z",
      "2026-12-20T12:00:00Z",
      "2027-01-01T12:00:00Z",
    ])
      expect(addedDays({ description: mixed, updatedAt: at(updatedAt) })).toEqual([
        "2026-12-25",
        "2027-01-01",
      ]);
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
            snapshotAt(clock, alerts, config),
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

  it("holds the all-clear of a push sent before one sentence's two days were read", async () => {
    const both = { ...notice, description: "No service on December 25 and January 1." };

    expect(
      await replay([
        ["2026-12-22T17:00:00Z", [both], {}],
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

  it("sends no push or all-clear between two days in a row without service", async () => {
    const both = {
      ...notice,
      title: "Holiday service",
      description: "No service on December 31, 2026. No service on January 1, 2027.",
    };

    expect(
      await replay([
        ["2026-12-31T17:00:00Z", [both]],
        ["2027-01-01T05:00:00Z", [both]],
        ["2027-01-01T17:00:00Z", [both]],
        ["2027-01-02T06:00:00Z", [both]],
      ]),
    ).toEqual([
      [1, 0],
      [0, 0],
      [0, 0],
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

  it.each([
    ["with its own headline", notice, {}],
    ["whose title is its text, rated by a raising rule", titleOnly, raising],
  ])(
    "holds the all-clear for a push sent while a notice %s was whole",
    async (_name, alert, config) => {
      const split = { ...config, ...dated };
      expect(
        await replay([
          ["2026-12-22T17:00:00Z", [alert], config],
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
    },
  );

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

    it("pushes once on each closed day and clears after it", async () => {
      expect(await pushes(week, closed)).toEqual([
        [0, 0],
        [1, 0],
        [0, 0],
        [0, 1],
        [0, 0],
        [1, 0],
        [0, 0],
        [0, 1],
      ]);
    });

    it.each<[string, GenericAlert, AlertInterpretationConfig]>([
      ["a rule", closed, severeRule],
      ["its own effect", { ...closed, effect: "NO_SERVICE" }, {}],
    ])(
      "still pushes each closed day after a push for a notice %s rates severe",
      async (_name, alert, config) => {
        const sent = await pushes(week, alert, config);

        expect(sent.map(([active]) => active)).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
        // The notice stays severe, so nothing reads as clear while it does.
        expect(sent.map(([, cleared]) => cleared)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      },
    );

    it.each<[string, GenericAlert, AlertInterpretationConfig]>([
      ["a rule", closed, severeRule],
      ["its own effect", { ...closed, effect: "NO_SERVICE" }, {}],
    ])(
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
  const BOXING = "2026-12-26";
  const NEW_YEAR = "2027-01-01";

  it.each<[string, string, string[]]>([
    [
      "a spelled day label",
      "Please be advised of the following changes to Harbor RiverLink services during the holiday season:\nChristmas Eve \u2013 Thursday, December 24, 2026: Transit service will end early at 9:00 p.m.\nChristmas Day \u2013 Friday, December 25, 2026: No transit service.\nBoxing Day \u2013 Saturday, December 26, 2026: Sunday service schedule.",
      [CHRISTMAS],
    ],
    [
      "a numeric day label among others",
      "Christmas Eve New Years Eve - (Thursday 12/24 12/31): Buses will operate on a normal schedule. Christmas Day - (Friday 12/25): No Harbor RiverLink services will operate. Administrative offices and Ferry Street Ticket Window will be closed. New Years Day - (Friday 1/1): Harbor RiverLink will operate on a Sunday schedule.",
      [CHRISTMAS],
    ],
    [
      "a label alone over its line",
      "Christmas Day - Friday December 25th\nNo Service at all\nSaturday December 26th\nOperating on a Saturday Schedule",
      [CHRISTMAS],
    ],
    [
      "route lists under a heading whose date is mistyped",
      "Christmas Day - Friday December 25th\nNo Service at all\nSaturday December 26th\nOperating on a Saturday Schedule\nRoutes (IN) service on Saturday December 25\n201 Elm\nRoutes (NOT) in service on Saturday December 26\n205 Oak",
      [CHRISTMAS],
    ],
    [
      "a bullet for each day",
      "Harbor RiverLink will operate a limited holiday service schedule on December 24, 26, and 28. Routes Operating: 5, and 25. - Bus service begins at 7:00 AM. - Last trips depart at 7:00 PM. No bus or paratransit service on: - Friday, December 25 (Christmas Day) - Sunday, December 27 Please plan your trips accordingly.",
      [CHRISTMAS, "2026-12-27"],
    ],
    [
      "days that share a month and a year",
      "No service on Dec. 25 & 26, 2026, and on Jan. 1, 2027.\nEarly closure on Dec. 24.\nView early closure schedule.",
      [CHRISTMAS, BOXING, NEW_YEAR],
    ],
    [
      "a one-word brand among its other services",
      "RiverLink, RiverLift, & CountyLink will not provide service on Christmas Day or New Year's Day. Have a great season.",
      [CHRISTMAS, NEW_YEAR],
    ],
    [
      "all services closed without a verb",
      "All RiverLink services closed Friday DEC 25 and Friday JAN 1. Regular service on Christmas Eve and New Years Eve.",
      [CHRISTMAS, NEW_YEAR],
    ],
    [
      "every mode named",
      "There will be no bus, paratransit, streetcar or microtransit service in operation Friday, Dec. 25 in observance of Christmas Day.\nThe post Holiday Alert appeared first on Harbor RiverLink.",
      [CHRISTMAS],
    ],
    [
      "early ends and desks beside it",
      "Harbor RiverLink will not operate service on Christmas Day, Dec. 25. Our Customer Service Office, Call Center, and Administrative Office will be closed.\nOn Christmas Eve, Dec. 24, bus service will end at 5:00 PM. Trips that start before 5:00 PM will be completed. Routes 119, 181, and 238 will not operate.",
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
  ])("reads %s", (_name, description, days) => {
    expect(closedDays(description)).toEqual(days);
  });

  it.each([
    // The label or its line covers less than the whole service, or no certain day.
    "Christmas Day \u2013 Friday, December 25, 2026: No transit service on Route 5.",
    "Christmas Day \u2013 Friday, December 25, 2026: No evening service.",
    "Christmas Day \u2013 Saturday, December 26, 2026: No transit service.",
    "Christmas Day - (Friday 12/26): No transit service.",
    "Christmas Day - (Friday 12/25): No transit service. Route 5 will operate.",
    "Christmas Day - (Friday 12/25): No Harbor Ferry services will operate.",
    "Routes (NOT) in service on Friday December 25\n205 Oak\n209 Elm",
    "Christmas Day - Friday December 25th\nNo Service at all\nRoutes (IN) service on Friday December 25\n201 Elm",
    // Lists that qualify a day or lose only part of the service.
    "No Route 5 service on: - Friday, December 25 (Christmas Day) - Sunday, December 27",
    "No bus service on: - Friday, December 25 (Christmas Day) until noon",
    "No bus service on: - Friday, December 25 (Christmas Day) except Route 5",
    "No bus service on: - Friday, December 25 (Christmas Day) Except Route 5",
    "No evening service on Dec. 25 & 26, 2026, and on Jan. 1, 2027.",
    // Names of another operator, a route or a place.
    "CountyLink and Valley Transit will not provide service on Christmas Day. Have a great season.",
    "RiverLink, Route 5, will not provide service on Christmas Day. Have a great season.",
    "RiverLink, Elm Street Station, will be closed on Christmas Day. Have a great season.",
    "RiverLink Customer Center closed Christmas Day. Have a great season.",
    "All CountyLink services closed Friday DEC 25. Have a great season.",
    "There will be no paratransit, streetcar or microtransit service on Friday, Dec. 25. Have a great season.",
    "There will be no bus, express or evening service on Friday, Dec. 25. Have a great season.",
    // Something still runs.
    "No service on December 25. The Elm Street bus will run at the ticket office.",
    "No service on December 25. Navidad - (viernes 25/12): No habra servicio de Valley Transit.",
    "No service on December 25. Routes operating: 5, and 25.",
    "On December 25, bus service will end at 5:00 PM. Routes 119, and 181 will not operate.",
    "Our ticket window and call center will be closed on Friday, December 25.",
  ])("adds nothing for %s", (description) => {
    expect(closedDays(description)).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    [
      "Harbor RiverLink Closed Christmas Day",
      "Harbor RiverLink will be closed on Friday, December 25th, for the Christmas Day holiday. Normal operations will resume on Monday, December 28th.",
      [CHRISTMAS],
    ],
    ["Friday, Dec. 25 Service Alert", "There will be no bus service Friday, Dec. 25.", [CHRISTMAS]],
    [
      "Harbor RiverLink Holiday Service: Service ends at 5:00 PM on Christmas Eve. Harbor RiverLink will not operate service on Christmas Day.",
      "Harbor RiverLink will not operate service on Christmas Day, Dec. 25.",
      [CHRISTMAS],
    ],
    [
      "2026 Holiday closings - County Closed with No Transit Service",
      "Labor Day 9/7/26\nChristmas Eve & Day 12/24/26 and 12/25/26\n[Details](https://www.example.com/news)",
      ["2026-12-24", CHRISTMAS],
    ],
    // The heading or a row covers less than every day without service.
    ["2026 Holiday closings - County offices", "Christmas Day 12/25/26", []],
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
});

describe("a closure worded with offices, a transit centre and its reason", () => {
  const manifest = {
    name: "Fictional Regional Transit",
    shortName: "F-Line",
    modes: ["bus" as const],
    alertInterpretation: dated,
  };
  const text =
    "Happy Holidays! All F-Line services will not be operating, and all offices and the Sampletown Transit Center will be closed on Friday, December 25th, and Friday, January 1st, 2027, in observance of the related holidays.";
  const closuresOf = (overrides: Partial<GenericAlert>) =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: at("2026-12-22T17:00:00Z") },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            ...notice,
            title: "F-Line Holiday Schedules",
            description: text,
            effect: "NO_SERVICE",
            ...overrides,
          },
        ],
      },
      { agencyId: "fictional", now: at("2026-12-22T17:00:00Z"), manifest },
    ).alerts.filter(({ id }) => id.includes("#date-"));

  it("adds a closure for each stated day", () => {
    expect(closuresOf({})).toHaveLength(2);
  });

  it.each([
    ["another publisher's title", { title: "Other Line Holiday Schedules" }],
    ["a route's title", { title: "Route 5 Holiday Schedules" }],
    ["one route", { description: text.replace("All F-Line services", "Route 5 services") }],
  ])("adds none for %s", (_, overrides) => {
    expect(closuresOf(overrides)).toEqual([]);
  });
});

describe("a closure naming two of the agency's services", () => {
  const manifest = {
    name: "Fictional Connect",
    modes: ["bus" as const],
    alertInterpretation: dated,
  };
  const closedDays = (description: string) =>
    interpretSnapshot(
      {
        header: { version: "2.0", timestamp: at("2026-12-22T17:00:00Z") },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [{ ...notice, title: description, description, effect: "UNKNOWN_EFFECT" }],
      },
      { agencyId: "fictional", now: at("2026-12-22T17:00:00Z"), manifest },
    ).alerts.filter(({ id }) => id.includes("#date-"));

  it.each(["Fictional Connect or Fictional Access", "Fictional Connect and Fictional Access"])(
    "reads each day without %s services",
    (services) => {
      expect(
        closedDays(
          `There will be no ${services} services on Christmas Day (12/25/26) or New Year's Day (1/1/27).`,
        ),
      ).toHaveLength(2);
    },
  );

  it.each(["Route 5 or Route 6", "Neighbor Transit or Neighbor Access"])(
    "adds no closure for %s",
    (services) => {
      expect(
        closedDays(`There will be no ${services} services on Christmas Day (12/25/26).`),
      ).toEqual([]);
    },
  );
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
      "holidays before their date",
      "Christmas Eve: Thursday, December 24, Weekend Schedule\nChristmas Day: Friday, December 25, No Service (Customer Service closed)",
      [CHRISTMAS],
    ],
    [
      "a January date with the year just ended",
      "Friday, Dec. 25, 2026: Transit: No service\nFriday, Jan. 1, 2026: Transit: No service",
      [CHRISTMAS, NEW_YEAR],
    ],
    [
      "part of the service on other days",
      "Regular service on December 22nd, 23rd & 24th. No service on December 25th. Sunday level service in Oakton on December 26th, with no service on any other routes. Regular service from January 2nd on.",
      [CHRISTMAS],
    ],
    [
      "fixed routes that stop while paratransit runs",
      "Attention Passengers, there will be no fixed-route service on Friday, Christmas Day, 12/25/26. ADA Paratransit will still operate.",
      [CHRISTMAS],
    ],
    [
      "hours under both eves",
      "Christmas Eve and New Years Eve Elm Valley will be on a reduced schedule. We will be running the same hours as Saturday. We will be in operation from 9:15am until 5pm. There will be no 10X service either day. We will be closed on Christmas Day and New Years Day.",
      [CHRISTMAS, NEW_YEAR],
    ],
    [
      "a service that stays closed",
      "Please note that all Elm Valley services will end at 8:00 PM on Christmas Eve, Thursday, December 24, 2026. All services will remain closed on Christmas Day, Friday, December 25, 2026.",
      [CHRISTMAS],
    ],
    [
      "a return after New Year's Day in numbers",
      "Elm Valley will end service early on New Year's Eve, 12/31/2026. No service will operate on New Year's Day, 1/1/2027. Normal service will resume on Saturday, 1/2/2027.",
      [NEW_YEAR],
    ],
    [
      "offices beside the buses",
      "On Thu, Dec 24, Offices are closed. The final buses will leave Elm Street Station at 6:15pm. On Fri, Dec 25, Offices are closed and buses will not run.",
      [CHRISTMAS],
    ],
  ])("reads %s", (_name, description, days) => {
    expect(read(description)).toMatchObject({ days, isEveryDayRead: true });
  });

  it.each([
    // The schedule belongs to a neighbouring system on the same board.
    season("Dec. 24 regular service\nDec. 25 no service", "Oakton Regional Transit"),
    // Days or wording that leave the closure in doubt.
    season("Dec. 25 no service\nDec. 24-26 regular service"),
    season("Dec. 25 no service on Route 1"),
    season("Christmas Day (Saturday, December 26) : NO Service"),
    "Friday, Dec. 25, 2026: Transit: Route 1 has no service",
    "Saturday, Dec. 25, 2026: Transit: No service",
    "There will be no fixed-route service on Christmas Day. Dial-a-ride will still operate on Elm Street.",
    "We will be closed on Christmas Day. ADA Paratransit will still operate.",
    "We will be closed on Christmas Day. There will be no 10X service either day.",
    "No Elm Street service on Dec 25, 26 in observation of the Christmas holidays.",
    "On Fri, Dec 25, Offices are closed and Route 1 buses will not run.",
    "Route 1 services will remain closed on Christmas Day, Friday, December 25, 2026.",
  ])("adds nothing for %s", (description) => {
    expect(read(description)).toMatchObject({ days: [], isEveryDayRead: false });
  });

  it.each<[string, string[]]>([
    ["Reduced Hours of Service on Christmas Eve, No Service on Christmas Day", [CHRISTMAS]],
    ["December 24: Weekend Schedule. December 25: No Service.", [CHRISTMAS]],
    ["Reduced Hours of Service on Christmas Eve, No Service on Christmas Day on Route 1", []],
    ["Route 1 Reduced Hours on Christmas Eve, No Service on Christmas Day", []],
    ["December 24: Weekend Schedule. December 25: No Route 1 Service.", []],
  ])("reads the title alone: %s", (title, days) => {
    expect(read(undefined, title).days).toEqual(days);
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

  it.each([
    `Dec. 25 service ends early. ${LAST_BUSES} No service Dec. 25 or Jan. 1.`,
    `No service Dec. 25. ${LAST_BUSES}`,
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
    const listed = "There will be no transit service on Dec 25, 26";

    expect(
      read(`${listed} in observation of the Christmas holidays.`, "No Service", period).days,
    ).toEqual([CHRISTMAS, BOXING]);
    // A day apart from the first stays outside the feed's period.
    expect(
      read("No service on December 25. No service on January 1.", "No Service", period).days,
    ).toEqual([CHRISTMAS]);
  });

  it("keeps reading a passed holiday that other sentences still date", () => {
    const text =
      "Friday, Dec. 25, 2026: Transit: No service\nFriday, Jan. 1, 2027: Transit: No service\n*There will be no transit service on Christmas Day and New Years Day.";
    const now = at("2027-01-02T17:00:00Z");

    expect(
      read(text, "Holiday service impacts Dec. 24, 2026 to Jan. 1, 2027", {
        startsAt: 0,
        updatedAt: now,
      }),
    ).toMatchObject({ days: [CHRISTMAS, NEW_YEAR], isEveryDayRead: true });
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

describe("routes that a title stops for a range of days", () => {
  const title =
    "The E1 and E2 routes will not be operating from Monday, Dec. 14, through Tuesday, Dec. 22. The E9 route runs hourly during this period.";
  const periodOf = (description?: string) => {
    const [alert] = snapshotAt(
      at("2026-12-20T17:00:00Z"),
      [{ ...notice, title, description, effect: undefined, startsAt: 0, endsAt: undefined }],
      { titleDateTimezone: "America/New_York" },
    ).alerts;
    return alert!.endsAt;
  };

  it("ends the notice with the last day", () => {
    expect(periodOf("Rides end at 10 p.m. from Monday, Dec. 14, through Tuesday, Dec. 22.")).toBe(
      at("2026-12-23T05:00:00Z"),
    );
  });

  it.each([
    "Rides end at 10 p.m. from Monday, Dec. 14, through Friday, Jan. 8.",
    "The E3 route stops on Dec. 30.",
    "The E3 route stops until further notice.",
  ])("leaves the notice open beside %s", (description) => {
    expect(periodOf(description)).toBeUndefined();
  });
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
    ["No Service Holidays", table(eves, "Offices will be closed on holidays listed below:")],
    [
      "No Service Holidays",
      table(eves, "Route 5 services will not be provided on holidays listed on the table below:"),
    ],
    [
      "No Service Holidays",
      table(eves, "Office services will not be provided on holidays listed on the table below:"),
    ],
    ["No Service Holidays", table(eves, "Services may change on holidays listed below:")],
    ["Office Holidays", table(eves)],
    ["Route 5 No Service Holidays", table(eves)],
    // A weekday or a holiday that doesn't fit its date.
    ["No Service Holidays", table("Christmas Day Thursday, December 25, 2026")],
    ["No Service Holidays", table("Christmas Day Thursday, December 24, 2026")],
    ["No Service Holidays", table(`${eves}\nRoute 5 runs on every holiday`)],
    ["No Service Holidays", table("Christmas Eve (offices only) Thursday, December 24, 2026")],
  ])("adds nothing for the table %s: %s", (title, description) => {
    expect(read(title, description)).toEqual(nothing);
  });

  it.each<[string, string, string[]]>([
    ["12/25/2026 Christmas Day - No Service", LINK, [CHRISTMAS]],
    // Past rows are read, but close nothing now.
    ["07/04/2026 Independence Day - No Service", `09/07/2026 Labor Day - No Service${LINK}`, []],
    ["01/01/2026 New Year's Day - No Service", LINK, []],
  ])("reads the row %s", (title, description, days) => {
    expect(read(title, description.trim())).toEqual({ days, isEveryDayRead: true });
  });

  it.each([
    ["12/25/2026 Christmas Day - Offices Closed", undefined],
    ["12/25/2026 Christmas Day - No Service on Route 5", undefined],
    ["12/24/2026 Christmas Day - No Service", undefined],
    ["05/09/2026 Labor Day - No Service", undefined],
    ["12/25/2026 Christmas Day - No Service", "Route 5 will run"],
  ])("leaves the row %s with %s unread", (title, description) => {
    expect(read(title, description)).toEqual(nothing);
  });

  it("reads closed days between the days a schedule ends early", () => {
    const text =
      "Holiday Schedule:\nThurs, Dec 24, Service ends at 5:15 pm.\nFri, Dec 25, Closed.\nThurs, Dec 31, Service ends at 5:15 pm.\nFri, Jan 1, Closed.";
    expect(read(text.slice(0, 90), text)).toEqual({
      days: [CHRISTMAS, NEW_YEAR],
      isEveryDayRead: true,
    });
  });

  it.each([
    // Without service hours beside it, "closed" may be an office.
    "Holiday Schedule:\nFri, Dec 25, Closed.\nFri, Jan 1, Closed.",
    "Office Holiday Schedule:\nThurs, Dec 24, Service ends at 5:15 pm.\nFri, Dec 25, Closed.",
    "Holiday Schedule:\nThurs, Dec 24, Office closes at 5:15 pm.\nFri, Dec 25, Closed.",
    "Holiday Schedule:\nThurs, Dec 24, Service ends at 5:15 pm.\nThurs, Dec 25, Closed.",
    "Holiday Schedule:\nThurs, Dec 24, Service ends at 5:15 pm.\nFri, Dec 25, Closed.\nLobby hours vary.",
  ])("adds nothing for the schedule %s", (text) => {
    expect(read(text, text)).toEqual(nothing);
  });

  it.each<[string, string, string[]]>([
    [
      "an observed holiday",
      "Please be advised that due to the upcoming holidays we have three stats.\nChristmas Day the 25th, Boxing Day which will be observed Dec 28th and New Year's Day on January 1. There will be no service on these three days.\nRegular transit service will run Dec 29, 30, 31 and full regular services will resume on January 4th.",
      [CHRISTMAS, "2026-12-28", NEW_YEAR],
    ],
    [
      "two days before their loss",
      "Friday December 25, 2026 and Saturday December 26, 2026 there will be no service for Transit or Handydart, as it is a stat holiday",
      [CHRISTMAS, BOXING],
    ],
    [
      "rows under holiday hours",
      "Transit holiday hours:\nDecember 24 , hourly service only 7:00 a.m - 3:44 p.m\nNo express or dial-a-bus\nDecember 25-26 no service\nJanuary 1st No service",
      [CHRISTMAS, BOXING, NEW_YEAR],
    ],
    [
      "the operator's own name for its network",
      "There will be no service for Regular Route on Christmas Day December 25 2026!!\nThere will be no service for the Harbor Connector to Oakton on Christmas Day December 25 2026!!",
      [CHRISTMAS],
    ],
    [
      "a separate service that runs",
      "There will be no Regular Route on New Years Day January 1st 2027!!\nThe Harbor Connector to Oakton will run as usual!!",
      [NEW_YEAR],
    ],
  ])("reads %s", (_name, description, days) => {
    expect(read("No Service", description)).toEqual({ days, isEveryDayRead: true });
  });

  it.each([
    // The count or a date doesn't fit its holidays.
    "Christmas Day the 25th and New Year's Day on January 1. There will be no service on these three days.",
    "Christmas Day the 26th and New Year's Day on January 1. There will be no service on these two days.",
    "Friday December 25, 2026 and Saturday December 26, 2026 there will be no service for Route 5, as it is a stat holiday",
    "Route 5 holiday hours:\nDecember 25-26 no service",
    "Transit holiday hours:\nDecember 25-26 no service on Route 5",
    "There will be no Route 5 on New Years Day January 1st 2027!!",
    // Another service that runs may be part of the network.
    "There will be no Regular Route on New Years Day January 1st 2027!!\nThe Oakton Shuttle will run as usual!!",
  ])("adds nothing for %s", (description) => {
    expect(read("No Service", description)).toEqual(nothing);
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
});

it.each([
  "Christmas Day (Fri Dec 25): No service.",
  "Christmas Day (Fri Dec. 25): No service.",
  "Christmas Day (Friday, December 25): No service.",
])("closes only the day that %s labels", (description) => {
  const closed = (now: string) =>
    read(now, { title: "Holiday service", description, effect: "UNKNOWN_EFFECT" }).filter(
      ([id, lifecycle]) => id?.includes("#date-") && lifecycle === "active",
    );
  expect(closed("2026-12-25T17:00:00Z")).toEqual([["holiday#date-2026-12-25", "active", "severe"]]);
  expect(closed("2026-12-24T17:00:00Z")).toEqual([]);
});
