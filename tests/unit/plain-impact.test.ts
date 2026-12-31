import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationConfig } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const timeZone = "America/New_York";
const plainRules = [
  {
    priority: 510,
    match: { plainImpact: "harmless" },
    result: { kind: "information", severity: "normal" },
  },
  {
    priority: 510,
    match: { plainImpact: "delay" },
    result: { kind: "delay", severity: "degraded" },
  },
  {
    priority: 510,
    match: { plainImpact: "detour" },
    result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
  },
] as const;
const catchAll: AlertInterpretationConfig = {
  rules: [
    ...plainRules,
    {
      priority: 500,
      match: { textPatterns: ["."] },
      result: { kind: "suspension", severity: "severe" },
    },
  ],
};
const floor: AlertInterpretationConfig = { minimumSeverity: "severe", rules: plainRules };

/** How a board that rates everything severe shows one notice, read through the real decoder. */
async function read(
  title: string,
  text: string,
  alertInterpretation = catchAll,
  now = "2026-12-23T17:00:00Z",
) {
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "web",
          parser: "notice-list",
          url: "https://example.test/alerts",
          coverage: "partial",
          noticeList: { items: "data", id: "id", title: "title", description: "text" },
          routeNames: { "5": ["5"] },
        },
      ],
      fetch: (async () =>
        Response.json({ data: [{ id: "a", title, text }] })) as unknown as typeof fetch,
      now: () => Date.parse(now),
      timeZone,
      manifest: { name: "Elm Transit", shortName: "GoElm", modes: ["bus"], alertInterpretation },
    }),
  );
  return snapshot.alerts.filter(({ lifecycle }) => lifecycle === "active");
}
async function rate(...notice: Parameters<typeof read>) {
  const [alert, ...rest] = await read(...notice);
  expect(rest).toEqual([]);
  return `${alert?.severity} ${alert?.serviceChange ?? alert?.kind}`;
}

it.each([
  ["Effective Feb. 11, 2022 until further notice: Route 5 will not serve some stops.", "normal"],
  ["Effective Feb. 11, 2022, extended to January 8, 2027: Route 5 is not running.", "severe"],
  ["Route 5 will not serve stops 1/2 mile from the bridge.", "severe"],
])("rates %j %s on a board that keeps old news", async (text, severity) => {
  const [alert] = await read("Bridge repairs", text, {
    rules: [
      {
        priority: 510,
        match: { outdatedTimezone: timeZone },
        result: { kind: "information", severity: "normal" },
      },
      ...catchAll.rules!,
    ],
  });
  expect(alert?.severity).toBe(severity);
});

/** How an agency with a severe floor shows one GTFS-RT notice. */
async function interpret(
  effect: string,
  title = "New fares",
  text = "New fares start today.",
  {
    now = "2026-12-23T17:00:00Z",
    copies = [],
    config = floor,
  }: {
    readonly now?: string;
    readonly copies?: readonly { readonly text: string; readonly language: string }[];
    readonly config?: AlertInterpretationConfig;
  } = {},
) {
  const entity = {
    id: "a",
    alert: {
      effect,
      header_text: { translation: [{ text: title, language: "en" }] },
      description_text: { translation: [{ text, language: "en" }, ...copies] },
      informed_entity: [{ agency_id: "fictional" }],
    },
  };
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [{ type: "gtfs-rt", format: "json", url: "https://example.test/alerts" }],
      fetch: (async () =>
        Response.json({
          header: { gtfs_realtime_version: "2.0", timestamp: Date.parse(now) / 1000 },
          entity: [entity],
        })) as unknown as typeof fetch,
      now: () => Date.parse(now),
      timeZone,
      manifest: { name: "Elm Transit", alertInterpretation: config },
    }),
  );
  return snapshot.alerts
    .filter(({ lifecycle }) => lifecycle === "active")
    .map(({ severity }) => severity);
}

describe("a notice that is plainly harmless", () => {
  it.each([
    ["New fares", "New fares start January 1. More info: elm.example.com/fares."],
    ["Holiday parking", "Parking is free on Christmas Day."],
    ["We're hiring", "Now hiring. Join our team at the career fair."],
    ["Entrance closed at Orchard Station", "Can't enter station: Take the east elevator."],
    ["New stop", "Stops 12 & 14 at Vine St are open for service by Route 5."],
    ["Transit Alert", "Train 103 bathroom out of service."],
  ])("reads as information: %s", async (title, text) => {
    expect(await rate(title, text)).toBe("normal information");
  });
});

describe("a notice that may be lost service", () => {
  it.each([
    ["No trains Sunday", "New fares start January 1."],
    ["New fares start January 1", "https://elm.example.com/fares"],
    ["Fares", "New fares start January 1. Drivers walk off the job Sunday."],
    ["Transit Alert", "Train 103 is out of service."],
    ["Transit Alert", "Train 103 bathroom out of service. Train 105 will not run."],
  ])("stays severe: %s / %s", async (title, text) => {
    expect(await rate(title, text)).toBe("severe suspension");
  });

  it("stays severe when the published effect says service is lost", async () => {
    expect(await interpret("NO_SERVICE")).toEqual(["severe"]);
    expect(
      await interpret("NO_SERVICE", "Entrance", "The Vine Street entrance is closed."),
    ).toEqual(["severe"]);
    // Here the effect is the elevator's own.
    const elevator = "Elevator out of service at Orchard Station";
    expect(await interpret("NO_SERVICE", elevator, `${elevator}.`)).toEqual(["normal"]);
    expect(await interpret("NO_SERVICE", elevator, "Trains are not running.")).toEqual(["severe"]);
    expect(await interpret("REDUCED_SERVICE")).toEqual(["degraded"]);
    expect(await interpret("UNKNOWN_EFFECT")).toEqual(["normal"]);
  });
});

it("keeps a stated closed day severe on its day", async () => {
  const config = { ...floor, datedSentencesTimezone: timeZone };
  const text =
    "On December 24, 2026, Elm Transit will operate a Saturday schedule. There will be no service on December 25, 2026.";
  const on = (now: string) =>
    interpret("UNKNOWN_EFFECT", "Holiday schedule", text, { now, config });
  expect(await on("2026-12-24T17:00:00Z")).toEqual(["degraded"]);
  expect(await on("2026-12-25T17:00:00Z")).toEqual(["severe"]);
});

describe("a notice that plainly states a delay or a changed schedule", () => {
  it("reads a detour that loses nothing as a detour", async () => {
    expect(await rate("Route 5 detour", "Route 5 will detour via Vine Street.")).toBe(
      "degraded detour",
    );
  });
});

describe("a schedule change at an agency with a severe floor", () => {
  const change = "Service hours will be extended to 9 p.m. on weekdays and Saturdays.";
  const reason = "Provide later evening service.";
  const survey = "Out of 16 respondents, 76.9% reported positive impact from the change.";
  const notice = (parts: { change?: string; reason?: string; survey?: string } = {}) =>
    `Change\n${parts.change ?? change}\nReason\n${parts.reason ?? reason}\nSurvey Results\n${parts.survey ?? survey}`;
  const rate = (body: string, { effect = "UNKNOWN_EFFECT", belowMinimum = true } = {}) =>
    interpret(effect, "Route 5 service change: beginning Sun Jan 3.", body, {
      config: {
        ...floor,
        rules: [
          ...plainRules,
          {
            priority: 520,
            ...(belowMinimum ? { belowMinimum } : {}),
            match: {
              effects: ["UNKNOWN_EFFECT", "OTHER_EFFECT"],
              textPatterns: [
                String.raw`^(?:route 5 service change: beginning sun jan 3\. )+(?:change service hours will be extended to 9 p\.m\. on weekdays and saturdays\. reason provide later evening service\. survey results out of \d+ respondents, [\d.]+% reported positive impact from the change\. ?)+$`,
              ],
            },
            result: { kind: "information", severity: "normal" },
          },
        ],
      },
    });

  it("reads as its rule says only where that rule may go below the floor", async () => {
    expect(await rate(notice())).toEqual(["normal"]);
    expect(await rate(notice(), { belowMinimum: false })).toEqual(["severe"]);
  });

  it("stays severe with a loss anywhere in it or a published loss of service", async () => {
    const loss = "Route 5 will be merged into Route 8.";
    const ratings = await Promise.all([
      rate(notice({ change: `${loss} ${change}` })),
      rate(notice({ change: `${change} ${loss}` })),
      rate(notice({ reason: `${reason} ${loss}` })),
      rate(notice({ survey: `${survey} ${loss}` })),
      rate(notice(), { effect: "NO_SERVICE" }),
    ]);
    expect(ratings).toEqual(Array(5).fill(["severe"]));
  });
});
