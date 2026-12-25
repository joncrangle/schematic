import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import type { TransitMode } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const timeZone = "America/New_York";
const category = "notice-list-unrouted";
/** How a page notice whose routes are unknown is rated, read through the real decoder. */
async function rate(
  title: string,
  text = "",
  now = "2026-12-23T17:00:00Z",
  modes: readonly ("bus" | "ferry")[] = ["bus"],
  name = "Elm Transit",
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
      manifest: {
        name,
        shortName: "GoElm",
        modes: [...modes],
        alertInterpretation: {
          closureNames: ["ETA"],
          datedSentencesTimezone: timeZone,
          rules: [
            {
              priority: 260,
              match: {
                sourceField: "category",
                sourceValue: category,
                wholeServiceStopTimezone: timeZone,
              },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 250,
              match: { sourceField: "category", sourceValue: category },
              result: { kind: "information", severity: "degraded" },
            },
          ],
        },
      },
    }),
  );
  const active = snapshot.alerts.filter(({ lifecycle }) => lifecycle === "active");
  expect(active.every(({ scope }) => scope === "network")).toBe(true);
  return active.some(({ severity }) => severity === "severe") ? "severe" : "degraded";
}

it.each([
  ["Buses are not running"],
  ["Elm Transit will not operate"],
  ["GoElm is closed today due to snow"],
  ["All GoElm service except paratransit is suspended"],
  ["All service is suspended Wednesday, December 23 and Thursday, December 24 due to snow"],
  ["All service is suspended from Tuesday through Friday"],
  ["No service today", "The transit center is closed."],
])("rates %s %s as a network suspension", async (title, text?: string) => {
  expect(await rate(title, text)).toBe("severe");
});

it.each([
  ["Service suspended"],
  ["Blue Line will not operate"],
  ["GoElm will not operate on Oak Street"],
  ["No bus service on Oak Street"],
  ["Express buses are not running"],
  ["Service is not suspended", "All service is running."],
  ["Airport shuttle", "All service is suspended today."],
])("keeps %s %s a warning", async (title, text?: string) => {
  expect(await rate(title, text)).toBe("degraded");
});

it.each([
  ["Elm Transit will not operate today or tomorrow due to ice.", ["2026-12-22", "2026-12-23"]],
  ["No bus service after 5:00 PM Christmas Eve.", []],
  [
    "The last trips from downtown will be at 7:05 pm. There will be no Elm Transit services on Thursday, December 24th. The Hill Railway will be closed.",
    ["2026-12-24"],
  ],
])("rates %j severe only while everything has stopped, for any agency", (description, expected) => {
  const posted = Date.parse("2026-12-22T14:00:00Z");
  const severeOn = (day: string) => {
    const now = Date.parse(`${day}T17:00:00Z`);
    return interpretSnapshot(
      {
        header: { version: "test", timestamp: now },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          { id: "a", title: "Service alert", description, startsAt: posted, updatedAt: posted },
        ],
      },
      { agencyId: "fictional", now, manifest: { name: "Elm Transit", timezone: timeZone } },
    ).alerts.some(({ severity }) => severity === "severe");
  };
  expect(["2026-12-22", "2026-12-23", "2026-12-24"].filter(severeOn)).toEqual(expected);
});

it.each([
  ["GoElm will not operate on Friday, December 25, 2026."],
  ["December 25\nNo bus service"],
  ["No bus service on Christmas."],
  ["All ETA service will be suspended on December 25"],
  ["There will be no ETA service on Friday"],
  ["No buses will operate on Friday, December 25"],
])("closes only the stated day of %j", async (text) => {
  const days = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"];
  const ratings = await Promise.all(
    days.map((day) => rate("Holiday Hours", text.replaceAll("\n", "<br>"), `${day}T17:00:00Z`)),
  );
  expect(ratings).toEqual(["degraded", "degraded", "severe", "degraded"]);
});

it.each([
  ["ETA ferry service will be suspended on December 25"],
  ["ETA paratransit will not operate on December 25"],
  ["ETA offices will be closed on December 25"],
  ["There will be no ETA service on Route 12 on Friday"],
  ["There will be no ETA service on Friday between Elm and Oak"],
  ["Harbor ETA will not operate on December 25"],
  ["All ETA buses will be suspended on December 25"],
])("never reads %j as everything an agency with ferries runs", async (title) => {
  expect(await rate(title, "", "2026-12-25T17:00:00Z", ["bus", "ferry"])).toBe("degraded");
});

it.each([
  [
    "Service has been cancelled for the rest of the day due to road closures.",
    [
      ["Harbor Loop", "Service has been cancelled for the rest of the day."],
      ["Weather alert", "Service has been cancelled today on Oak Street."],
      ["Weather alert", "Saturday service has been cancelled today."],
      ["Weather alert", "Service has been cancelled today. This affects the Harbor Loop."],
    ],
  ],
  [
    "No buses will operate today.",
    [
      ["Weather alert", "No buses will operate today on Oak Street."],
      ["Weather alert", "No buses will operate after 6 pm."],
      ["Weather alert", "No express buses will operate today."],
    ],
  ],
])("reads %j as everything only when nothing smaller is named", async (text, smaller) => {
  const notices = [["Weather alert", text], ...smaller] as const;
  const ratings = await Promise.all(notices.map(([title, body]) => rate(title!, body)));
  expect(ratings).toEqual(["severe", ...smaller.map(() => "degraded")]);
});

it.each([
  ["Elm Line", "Oak Line is closed today."],
  ["Sun Elm", "Sun Elm is closed on Sunday."],
  ["Port St. Elm", "Port St. is closed today."],
  ["Route 130", "No bus service today on Route 130."],
])("never takes the agency name %j for a route, a day or a sentence", async (name, smaller) => {
  const now = "2026-12-23T17:00:00Z";
  const texts = [`${name} is closed today due to weather.`, smaller];
  const ratings = texts.map((text) => rate("Weather alert", text, now, ["bus"], name));
  expect(await Promise.all(ratings)).toEqual(["severe", "degraded"]);
});

describe("a stop of one mode", () => {
  const today = Date.parse("2026-12-23T17:00:00Z");
  const read = (
    modes: readonly TransitMode[],
    description: string,
    selected: Partial<GenericAlert> = {},
    seeded = true,
    now = today,
    name = "Elm Transit",
  ) => {
    const [alert] = interpretSnapshot(
      {
        header: { version: "test", timestamp: now },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "a",
            title: "Service alert",
            description,
            startsAt: today - 1_000,
            updatedAt: now,
            ...selected,
          },
        ],
      },
      {
        agencyId: "fictional",
        now,
        manifest: {
          name,
          timezone: timeZone,
          modes: [...modes],
          alertInterpretation: { lineIds: ["R", "5"] },
          routeInterpretation: { routeTypeRules: [{ routeType: "rail", routeIds: ["R"] }] },
        },
        knownRouteIds: seeded ? new Set(["R", "5", "12"]) : undefined,
      },
    ).alerts;
    return [alert?.severity, alert?.scope, alert?.affectedRouteIds?.join(" ")];
  };

  it.each<[string, readonly TransitMode[], string, string, string?]>([
    ["the only mode", ["rail"], "No train service today.", "network"],
    ["one mode of several", ["rail", "bus"], "There is no train service today.", "line", "R"],
    ["a mode named in Spanish", ["rail", "bus"], "No habrá servicio de tren hoy.", "line", "R"],
    [
      "modes joined in Spanish",
      ["rail", "bus"],
      "No habrá servicio de autobús ni de tren hoy.",
      "network",
    ],
    ["an undrawn mode", ["rail", "bus"], "No bus service today.", "line", "5 12"],
    ["every mode together", ["rail", "bus"], "No bus or rail service today.", "network"],
    ["every mode apart", ["rail", "bus"], "No bus service today. No trains today.", "network"],
    [
      "a mode beside another loss",
      ["rail", "bus"],
      "Train service is suspended today. The Hill Loop is not running.",
      "network",
    ],
    [
      "a mode another replaces",
      ["rail"],
      "No rail service today. Shuttle buses will operate on a regular schedule.",
      "network",
    ],
    [
      "service with no end given",
      ["bus"],
      "No additional service until further notice.",
      "network",
    ],
  ])("rates %s severe where it runs", (_, modes, text, scope, routes) => {
    expect(read(modes, text)).toEqual(["severe", scope, routes]);
  });

  it("stays network-wide while the bus routes are unknown", () => {
    expect(read(["rail", "bus"], "No bus service today.", {}, false)[1]).toBe("network");
  });

  it.each<[readonly TransitMode[], string, string, string?]>([
    [["rail", "bus"], "The LRT is closed today.", "line", "R"],
    [["rail", "bus"], "Le métro sera fermé le mercredi 23 décembre.", "line", "R"],
    [["rail", "bus"], "El metro está cerrado hoy.", "line", "R"],
    [["rail", "bus"], "The trains are closed today. No bus service today.", "network"],
    [["rail", "bus"], "No metro service on Wednesday, December 23.", "line", "R"],
    [["rail", "bus"], "All bus routes will be closed on December 23.", "line", "5 12"],
    [["rail", "bus"], "No metro or bus service on December 23.", "network"],
  ])("rates a closed mode at %j severe where it runs: %s", (modes, text, scope, routes) => {
    expect(read(modes, text)).toEqual(["severe", scope, routes]);
  });

  it.each([
    ["The train station is closed today."],
    ["The train is closed between Oak and Elm today."],
    ["The train was closed today."],
    ["If the train is closed today, take the bus."],
    ["The train will be closed on December 25."],
    ["The train is closed for Christmas."],
    ["The train is closed on Wednesdays."],
    ["Le métro est fermé le mercredi."],
    ["The train is closed today. Service has resumed."],
    ["The ferry is closed today."],
    ["No metro service on December 25."],
    ["No metro service after 8 pm on December 23."],
  ])("leaves %j unrated", (text) => {
    expect(read(["rail", "bus"], text)[0]).toBe("normal");
  });

  it("reads a mode closed for Christmas on the day", () => {
    const christmas = Date.parse("2026-12-25T17:00:00Z");
    expect(
      read(["rail", "bus"], "The train is closed for Christmas.", {}, true, christmas),
    ).toEqual(["severe", "line", "R"]);
  });

  it.each([
    ["No metro service on December 23.", "R"],
    ["All bus routes will be closed on December 23.", "5 12"],
    ["No bus service on December 23.", "5 12"],
  ])("keeps %j to its mode and day where the feed says all service stopped", (text, routes) => {
    const on = (day: string) =>
      read(
        ["rail", "bus"],
        text,
        { effect: "NO_SERVICE", title: "Holiday service" },
        true,
        Date.parse(`${day}T17:00:00Z`),
      );
    expect(on("2026-12-23")).toEqual(["severe", "line", routes]);
    expect(on("2026-12-24")[0]).toBe("normal");
  });

  it("reads Metro as the whole agency where that is its name", () => {
    const text = "No Metro service on December 23.";
    expect(read(["rail", "bus"], text, {}, true, today, "Elm Metro")[1]).toBe("network");
  });

  it.each<[string, Partial<GenericAlert>, string]>([
    ["Route 5: No bus service today.", { routeIds: ["5"] }, "line"],
    ["No bus service at Oak Station today.", { affectedStations: ["oak"] }, "station"],
  ])("rates %j severe only on what it selects", (text, selected, scope) => {
    expect(read(["bus"], text, selected).slice(0, 2)).toEqual(["severe", scope]);
  });

  it.each<[readonly TransitMode[], string, Partial<GenericAlert>?]>([
    [["rail"], "No train service changes today."],
    [["rail"], "No train service today on Oak Street."],
    [["rail"], "No train service today after 8 pm."],
    [["rail"], "No habrá servicio de tren hoy en la calle Oak."],
    [["bus"], "No train service today."],
    [["bus"], "No bus service today at Oak Street stop.", { routeIds: ["5"] }],
    [["bus"], "Buses run hourly. No additional service until further notice."],
  ])("leaves %j %j unrated", (modes, text, selected) => {
    expect(read(modes, text, selected)[0]).toBe("normal");
  });
});

it("reads a stop of the whole agency under each name of every agency that runs more than buses", () => {
  const now = Date.parse("2027-02-10T17:00:00Z");
  const unread = allProviders().flatMap(({ manifest }) => {
    if ((manifest.modes ?? ["bus"]).every((mode) => mode === "bus")) return [];
    const closureNames = manifest.alertInterpretation?.closureNames ?? [];
    return [manifest.name, manifest.shortName, ...closureNames].flatMap((name) => {
      if (!name) return [];
      const title = `${name} is not operating today.`;
      const [alert] = interpretSnapshot(
        {
          header: { version: "test", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [{ id: "a", title, description: title, startsAt: now - 1_000, updatedAt: now }],
        },
        { agencyId: manifest.id, manifest, now },
      ).alerts;
      return alert?.severity === "severe" && alert.scope === "network" ? [] : [title];
    });
  });

  expect(unread).toEqual([]);
}, 30_000);
