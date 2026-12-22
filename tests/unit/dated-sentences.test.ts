import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationConfig } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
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
    [
      "says two things about one date",
      { description: `${loss} Buses will not run on January 1, 2027.` },
    ],
    ["runs until a date", { description: "There is no service until January 1, 2027." }],
    ["starts from a date", { description: "Starting January 1, 2027, there will be no service." }],
    ["names the wrong weekday", { description: "No service on Monday, January 1, 2027." }],
    ["names an impossible date", { description: "No service on February 30, 2027." }],
    [
      "leaves days before service resumes unstated",
      { description: `${loss} Service resumes January 4, 2027.` },
    ],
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
      "There will be no service on Christmas Eve or Christmas Day.",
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
      "There will be no service on Christmas Day. Call 555.010.5550.",
      "There will be no service on 12/25/26.",
      "There will be no service on Christmas Day, 12/25/26 - 12/27/26.",
      "There will be no service on January 1 and December 25.",
      "There will be no service on Christmas Day. Service resumes January 2.",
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
      "No habrá servicio de autobús el día de Navidad (25 de diciembre).",
      "No habrá servicio de autobús el jueves 25 de diciembre y el 1 de enero.",
      "No habrá servicio de autobús desde el 25 de diciembre hasta el 1 de enero.",
      "No hay servicio hoy.",
    ].map((copy): [string, Partial<GenericAlert>] => [copy, { description: `${twoDays} ${copy}` }]),
    [
      "a title naming a loss the text leaves out",
      { title: twoDayTitle, description: "There will be no service on Christmas Day." },
    ],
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
});
