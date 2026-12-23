import { Effect } from "effect";
import { expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const timeZone = "America/New_York";
const category = "notice-list-unrouted";
/** How a page notice whose routes are unknown is rated, read through the real decoder. */
async function rate(title: string, text = "", now = "2026-12-23T17:00:00Z") {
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
        name: "Elm Transit",
        shortName: "GoElm",
        modes: ["bus"],
        alertInterpretation: {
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
  ["All GoElm service is suspended due to snow"],
  ["All service suspended"],
  ["All bus service has been canceled until further notice."],
  ["All buses are not running"],
  ["All routes are cancelled today because of icy roads"],
  ["Entire system shut down"],
  ["Systemwide suspension of service"],
  ["Service suspended systemwide"],
  ["No bus service today"],
  ["No GoElm service due to winter weather"],
  ["Buses are not running"],
  ["Bus service is suspended until conditions improve"],
  ["Elm Transit will not operate"],
  ["GoElm will not run today"],
  ["GoElm suspends service"],
  ["GoElm is suspending all bus service, effective immediately"],
  ["GoElm is closed today due to snow"],
  ["GoElm and GoOak will not operate due to snow"],
  ["GoElm buses are not operating"],
  ["All service, including paratransit, is suspended"],
  ["All fixed-route and paratransit service is suspended"],
  ["All GoElm service except paratransit is suspended"],
  ["Suspension of all service"],
  ["GoOak, GoPine, and GoElm will not operate today"],
  ["All GoOak, GoPine and GoElm service is suspended"],
  ["All buses have stopped running"],
  ["GoElm has ceased operations due to the storm"],
  ["GoElm will not be providing service today"],
  ["No buses today"],
  ["There will be no bus service provided today"],
  ["All bus and shuttle service is suspended"],
  [
    "Weather alert",
    "Due to snow GoElm will not operate. Riders at Elm Station should seek shelter.",
  ],
  ["Winter storm", "<p>Roads are icy.</p><p>We are suspending all service at 6 p.m.</p>"],
  ["All service is suspended Wednesday, December 23 and Thursday, December 24 due to snow"],
  ["All service is suspended from Tuesday through Friday"],
  ["Service update: December 23", "There is no bus service."],
])("rates %s %s as a network suspension", async (title, text?: string) => {
  expect(await rate(title, text)).toBe("severe");
});

it.each([
  ["Service suspended"],
  ["Route 99 suspended", "No bus service until further notice."],
  ["Route 99 service suspended"],
  ["All Route 99 service is suspended"],
  ["All service on Routes 98 and 99 is suspended"],
  ["Blue Line will not operate"],
  ["Stop 12 closed", "No bus service at this stop. Buses will not run here."],
  ["Elm Station closed", "Buses are not running to the station."],
  ["The 4:15 trip will not operate"],
  ["GoElm will not operate via Oak Street"],
  ["GoElm will not operate on Oak Street"],
  ["GoElm will not operate the shuttle"],
  ["GoElm will not operate after 8 p.m."],
  ["All buses will not run on Oak Street"],
  ["All buses are on detour"],
  ["No bus service on Oak Street"],
  ["No bus service changes"],
  ["All service to the airport is suspended"],
  ["All express service is suspended"],
  ["All paratransit service is suspended"],
  ["Express buses are not running"],
  ["All GoOak service is suspended"],
  ["GoElm offices are closed today"],
  ["Service is not suspended", "All service is running."],
  ["All service was suspended earlier but has resumed"],
  ["If snow falls, all service will be suspended"],
  ["All service will be suspended tomorrow"],
  ["All service except Route 5 is suspended"],
  ["Airport shuttle", "All service is suspended today."],
  ["Harbor service", "All trips are cancelled."],
  ["Express service", "Buses are not running today."],
  ["Trips to the airport", "Please use the shuttle."],
])("keeps %s %s a warning", async (title, text?: string) => {
  expect(await rate(title, text)).toBe("degraded");
});

it.each([
  ["There will be no service Friday, December 25."],
  ["GoElm will not operate on Friday, December 25, 2026."],
  ["All GoElm service is suspended on December 25."],
  ["GoElm will operate:\nSunday service on December 24\nNO SERVICE on December 25"],
  ["December 25\nNo bus service"],
])("closes only the stated day of %j", async (text) => {
  const days = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"];
  const ratings = await Promise.all(
    days.map((day) => rate("Holiday Hours", text.replaceAll("\n", "<br>"), `${day}T17:00:00Z`)),
  );
  expect(ratings).toEqual(["degraded", "degraded", "severe", "degraded"]);
});

it.each([
  ["Elm Transit will not operate today due to weather.", ["2026-12-22"]],
  [
    "Elm Transit will not operate until further notice.",
    ["2026-12-22", "2026-12-23", "2026-12-24"],
  ],
  ["Elm Transit will not operate today or tomorrow due to ice.", ["2026-12-22", "2026-12-23"]],
  ["No bus service after 5:00 PM Christmas Eve.", []],
  ["No service changes today.", []],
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
