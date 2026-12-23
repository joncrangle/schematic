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
  ["Buses are not running"],
  ["Elm Transit will not operate"],
  ["GoElm is closed today due to snow"],
  ["All GoElm service except paratransit is suspended"],
  ["All service is suspended Wednesday, December 23 and Thursday, December 24 due to snow"],
  ["All service is suspended from Tuesday through Friday"],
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
])("closes only the stated day of %j", async (text) => {
  const days = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"];
  const ratings = await Promise.all(
    days.map((day) => rate("Holiday Hours", text.replaceAll("\n", "<br>"), `${day}T17:00:00Z`)),
  );
  expect(ratings).toEqual(["degraded", "degraded", "severe", "degraded"]);
});
