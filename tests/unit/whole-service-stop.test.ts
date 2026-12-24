import { Effect } from "effect";
import { expect, it } from "vitest";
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
