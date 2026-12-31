import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import type { TransitMode } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { doesAlertMatchSubscription } from "~/services/notifications/AlertEvaluatorService";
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
  // The days that service runs are none of the days it stops.
  [
    "GoElm will not operate Christmas Day, Dec. 25, but will run with normal weekday service on Christmas Eve and normal Saturday service Dec. 26.",
  ],
  ["Buses will run on December 24, but will not operate on December 25"],
])("closes only the stated day of %j", async (text) => {
  const days = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"];
  const ratings = await Promise.all(
    days.map((day) => rate("Holiday Hours", text.replaceAll("\n", "<br>"), `${day}T17:00:00Z`)),
  );
  expect(ratings).toEqual(["degraded", "degraded", "severe", "degraded"]);
});

/** Whether a title rated degraded by its agency's own rule still reads as a suspension that day. */
function isTitleSevere(title: string, day: string, postedOn: string) {
  const posted = Date.parse(`${postedOn}T14:00:00Z`);
  const now = Date.parse(`${day}T17:00:00Z`);
  return interpretSnapshot(
    {
      header: { version: "test", timestamp: now },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [{ id: "a", title, startsAt: posted, updatedAt: posted }],
    },
    {
      agencyId: "fictional",
      now,
      manifest: {
        name: "Elm Transit",
        timezone: timeZone,
        alertInterpretation: {
          rules: [
            {
              priority: 900,
              match: { textPatterns: ["."] },
              result: { kind: "delay", severity: "degraded" },
            },
          ],
        },
      },
    },
  ).alerts.some(({ lifecycle, severity }) => lifecycle === "active" && severity === "severe");
}

it.each([
  // Sentences that only say service runs give the stop no days.
  ["REMINDER: No bus service on Christmas Day. Service will be reduced on Christmas Eve.", ["25"]],
  [
    "All buses will end at 6pm on Thursday December 24th. // There will be no bus service on Friday December 25th. // Service…",
    ["25"],
  ],
  ["All service suspended today. Holiday schedule December 25.", ["23"]],
  ["All service suspended until further notice. Holiday schedule December 25.", ["23", "24", "25", "26", "27"]],
  [
    "All service suspended December 24. Buses will run on a holiday schedule December 25.",
    ["24"],
  ],
  // Every other sentence may add, end or extend it.
  ["No bus service on December 24. We will also be closed December 25.", ["24", "25"]],
  ["No bus service on December 24. The same holiday schedule applies December 25.", ["24", "25"]],
  ["All service suspended beginning December 24. Service resumes December 27.", ["24", "25", "26"]],
  [
    "All service suspended December 24. The suspension is extended through December 26.",
    ["24", "25", "26"],
  ],
  // Without a day of its own, the stop starts on the last day that service runs.
  ["Buses will end at 6pm December 24. No bus service until further notice.", ["24", "25", "26", "27"]],
])("takes the days of the title %j from the sentences that may stop service", (title, expected) => {
  expect(
    ["23", "24", "25", "26", "27"].filter((day) =>
      isTitleSevere(title, `2026-12-${day}`, "2026-12-23"),
    ),
  ).toEqual(expected);
});

it("closes Canada Day where a numeric date also fits its weekday in January", () => {
  const title = "We are closed Thursday, 1/7/2027.";
  expect(isTitleSevere(title, "2027-07-01", "2027-06-28")).toBe(true);
});

it("reads a long list of days that service runs quickly", () => {
  const days = Array.from({ length: 28 }, (_, day) => `Friday, January ${day + 1}`).join(", ");
  const start = performance.now();
  isTitleSevere(
    `No bus service on December 25. Holiday schedule ${days} at noon.`,
    "2026-12-25",
    "2026-12-23",
  );
  expect(performance.now() - start).toBeLessThan(2000);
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

describe("a loss worded for the routes it lists", () => {
  const interpret = (description: string, day = "2026-12-22") => {
    const now = Date.parse(`${day}T17:00:00Z`);
    const { alerts } = interpretSnapshot(
      {
        header: { version: "test", timestamp: now },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [{ id: "a", title: "Rider alert", description, startsAt: 0, updatedAt: now }],
      },
      {
        agencyId: "fictional",
        now,
        manifest: { name: "Elm Transit", timezone: timeZone },
        schematic: {
          stations: [],
          lines: ["1", "20", "199"].map((id) => ({
            id: `r${id}`,
            name: `Route ${id}`,
            color: "#000000",
            points: [],
          })),
        },
      },
    );
    return alerts.map(({ severity, scope, affectedRouteIds = [] }) =>
      [severity, scope, ...affectedRouteIds].join(" "),
    );
  };

  it("reaches those routes alone, until the day the notice is dated has passed", () => {
    const notice =
      "Tuesday, December 22, 2026\nLimited service resumes today:\nLocal routes: Noon–5pm\nRoutes 20 and 199: No service today\nRegular service is expected to resume Wednesday, December 23.";
    const lost = "severe route r20 r199";
    expect(interpret(notice)).toEqual([lost]);
    expect(interpret(notice, "2026-12-23")).toEqual(["normal route r20 r199"]);
    // A later update may mean a later "today".
    const updated = notice.replace("Limited", "Updated December 23, 2026\nLimited");
    expect(interpret(updated, "2026-12-23")).toEqual([lost]);
  });

  it.each([
    "Routes 1, 20 and 199: No service today",
    "Route 20: No service today\nAll service is suspended.",
    "No service today except Route 20",
    "Route 20: No service today\nOther routes are not running.",
  ])("stays network-wide where more may be lost: %j", (notice) => {
    expect(interpret(notice)).toEqual(["severe network"]);
  });
});

describe("a stop of one mode", () => {
  const today = Date.parse("2026-12-23T17:00:00Z");
  const interpret = (
    modes: readonly TransitMode[],
    description: string,
    selected: Partial<GenericAlert> = {},
    seeded = true,
  ) =>
    interpretSnapshot(
      {
        header: { version: "test", timestamp: today },
        tripUpdates: [],
        vehiclePositions: [],
        alerts: [
          {
            id: "a",
            title: "Service alert",
            description,
            startsAt: today - 1_000,
            updatedAt: today,
            ...selected,
          },
        ],
      },
      {
        agencyId: "fictional",
        now: today,
        manifest: {
          name: "Elm Transit",
          timezone: timeZone,
          modes: [...modes],
          alertInterpretation: { lineIds: ["R", "5"] },
          routeInterpretation: {
            routeTypeRules: [
              { routeType: modes.includes("subway") ? "subway" : "rail", routeIds: ["R"] },
            ],
          },
        },
        knownRouteIds: seeded ? new Set(["R", "5", "12"]) : undefined,
      },
    ).alerts[0];
  const read = (...notice: Parameters<typeof interpret>) => {
    const alert = interpret(...notice);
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
    [
      "a métro stop in French",
      ["subway", "bus"],
      "Aucun service de métro aujourd’hui.",
      "line",
      "R",
    ],
    [
      "a French métro stop beside a lost bus",
      ["subway", "bus"],
      "Aucun service de métro aujourd’hui. Il n’y a pas d’autobus.",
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

  it("reaches a rider of a route the map folds into a stopped line", () => {
    const alert = interpret(["rail", "bus"], "No train service today.")!;
    const reaches = (routeId: string) =>
      doesAlertMatchSubscription(
        alert,
        {
          id: "rider",
          endpoint: "https://push.example.test/rider",
          p256dh: "fictional-key",
          auth: "fictional-auth",
          timezone: timeZone,
          favouriteLines: [],
          favouriteStations: [],
          favouriteSurfaceRoutes: [{ agencyId: "fictional", routeId }],
          commuteSchedules: [],
          createdAt: today,
          updatedAt: today,
        },
        "fictional",
        undefined,
        { alertInterpretation: { routeLineMap: { RX: "R" } } },
      ).matches;
    expect([reaches("RX"), reaches("12")]).toEqual([true, false]);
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
