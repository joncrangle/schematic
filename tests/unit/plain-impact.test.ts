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
    ["Elm Transit at the Senior Expo", "Elm Transit is tabling at the Senior Expo."],
    ["Elevator notice", "The elevator at Orchard Station is out of service."],
    ["Elevator notice", "Elevator: Orchard Northbound is out of service."],
    ["Elevator out of service at Orchard Station", "Can't enter station: Take the east elevator."],
    [
      "Entrance closure alert: Orchard Station",
      "The Orchard Station entrance at 5th and Vine Streets will be closed until January 8 for escalator replacement work.",
    ],
    ["Parking notice", "The parking garage at Orchard Station will be closed on Friday."],
    ["Office hours", "Our administrative offices will be closed on December 25."],
    ["New stop", "Stops 12 & 14 at Vine St are open for service by Route 5."],
  ])("reads as information: %s", async (title, text) => {
    expect(await rate(title, text)).toBe("normal information");
  });
});

describe("a notice that plainly states a delay or a changed schedule", () => {
  it.each([
    ["Elm Transit Alert", "Expect 30-minute delays starting at 9pm on Sunday-Thursday."],
    ["Single tracking tonight", "Riders should expect delays of 10-15 minutes."],
    ["Route 5", "Route 5 at 3:30 pm is behind schedule due to train blocking road."],
    ["Modified schedule on Dec 24.", "Modified schedule on Dec 24. Weekend schedule on Dec 25."],
    ["New Year's Day", "Elm Transit will operate a Sunday schedule."],
    ["Reduced service", "Buses will operate on a reduced schedule today."],
    ["Fares and delays", "New fares start January 1. Expect delays today."],
  ])("reads as a delay: %s", async (title, text) => {
    expect(await rate(title, text)).toBe("degraded delay");
  });

  it("reads a detour that loses nothing as a detour", async () => {
    expect(await rate("Route 5 detour", "Route 5 will detour via Vine Street.")).toBe(
      "degraded detour",
    );
  });
});

describe("a notice that may be lost service", () => {
  it.each([
    // Harmless wording joined to a loss.
    ["New fares", "New fares start January 1. No trains on Sunday."],
    ["New fares start January 1", "Trains are not moving."],
    ["No trains Sunday", "New fares start January 1."],
    ["Fares", "New fares start January 1 and buses stop at noon."],
    ["Fares", "New fares start January 1. Buses stop December 24."],
    ["Fares", "New fares start January 1. Buses parked all day Sunday."],
    ["Fares", "New fares start January 1. Drivers walk off the job Sunday."],
    ["Fares", "New fares start January 1. Our buses rest on Sunday."],
    ["Holiday parking", "Parking is free on Christmas Day. We are closed on Christmas Day."],
    ["Delays", "Expect delays today. The Red Line is suspended."],
    ["Delays", "Expect delays today. Orchard Station is bypassed."],
    ["Delays", "Expect delays today. Orchard Station will NOT be served."],
    ["Delays", "Expect delays. Shuttle buses replace trains."],
    ["Holiday schedule", "Holiday schedule on December 24, service resumes December 26."],
    ["Holiday schedule", "Holiday schedule this week, next bus Monday."],
    ["Holiday schedule", "Holiday schedule: service starts Monday."],
    ["Holiday schedule", "Weekend schedule on December 24. Last train at 6 pm."],
    // Odd shutdown wording.
    ["Trains are not moving", "Trains are not moving."],
    ["System down", "System down."],
    ["Strike: stay home", "Strike: stay home."],
    ["Everyone go home", "Everything has wound up for the day."],
    ["Notice", "Operations have wound up."],
    // More than the named elevator, entrance or office.
    ["Elevator notice", "The elevator and the station will be closed."],
    ["Elevator notice", "The elevator is out of service and trains are not running."],
    ["Elevator notice", "Elevator at 5th Street - Orchard Station closed."],
    ["Elevator notice", "Elevator: Orchard Station closed."],
    ["Station notice", "All entrances to Orchard Station are closed."],
    ["Station notice", "The only entrance to Orchard Station is closed."],
    ["Station notice", "Orchard Station is closed for elevator repairs."],
    ["Office hours", "Our offices and all bus service will be closed on Friday."],
    ["Elevator out of service at Orchard Station", "Elevator closed. Orchard Station is dark."],
    ["Entrance closed at Orchard Station", "Entrance closed. Trains will pass through."],
    ["Fares", "New fares start January 1. Track work Sunday."],
    ["Fares", "New fares start January 1. Riders should make other plans."],
    ["Holiday schedule", "Sunday schedule with trains until 3 pm."],
    // Detours that lose stops.
    ["Route 5 detour", "Route 5 will detour via Vine Street. Stop 12 will be missed."],
    ["Route 5 detour", "Route 5 will detour via Vine Street. Use stop 14."],
    // Nothing that states an impact.
    ["Service change", "News about service changes beginning Monday."],
    ["New fares start January 1", ""],
    ["Elm Transit Alert", "Click here for details."],
    ["New fares start January 1", "https://elm.example.com/fares"],
    ["New fares start January 1", "[Details](https://elm.example.com/fares)"],
    // Another language.
    ["Nuevas tarifas", "Las nuevas tarifas comienzan el lunes. No hay servicio."],
    ["Nouveaux tarifs", "Le métro est à l'arrêt."],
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

describe("an agency that declares a severe floor", () => {
  it.each([
    ["New fares", "New fares start January 1.", "normal information"],
    ["Delays", "Expect delays of 20 minutes.", "degraded delay"],
    ["Vine Street", "Vine Street is closed at Oak Street.", "severe suspension"],
    ["Notice", "Something else happened.", "severe suspension"],
  ])("lowers only what is plain: %s", async (title, text, expected) => {
    expect(await rate(title, text, floor)).toBe(expected);
  });
});

it("reads the English copy of a notice published in several languages", async () => {
  const copies = [{ text: "Las nuevas tarifas comienzan hoy.", language: "es" }];
  expect(await interpret("UNKNOWN_EFFECT", undefined, undefined, { copies })).toEqual(["normal"]);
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
