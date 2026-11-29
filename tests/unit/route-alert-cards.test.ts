import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeRouteAlertCards } from "~/infrastructure/realtime/routeAlertCardsParser";
import contract from "../fixtures/route-alert-cards/contract.json";

const now = Date.parse("2026-11-24T12:00:00Z");
const decode = (entry: (typeof contract.cases)[number]) =>
  decodeRouteAlertCards(
    entry.html,
    contract.source,
    now,
    contract.timeZone,
    "routeNames" in entry ? (entry.routeNames as Record<string, string[]>) : undefined,
  );

describe("route advisory cards", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry);
    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });
});

it("keeps both notices live when they differ only by end", async () => {
  const card = (route: string, end: string) =>
    `<div class="route-alert"><div class="title">Route ${route}</div><p class="description">Pier closed.</p><p class="start-date">Start: Nov 1, 2026 8:00am</p><p class="end-date">End: ${end}</p></div>`;
  const html = `<html><body>${card("7", "Nov 25, 2026 5:00pm")}${card("8", "Nov 30, 2026 5:00pm")}</body></html>`;
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "web", parser: "route-alert-cards", url: "https://example.test/cards" }],
      fetch: (async () => new Response(html)) as typeof fetch,
      now: () => now,
      timeZone: "America/New_York",
    }),
  );
  expect(snapshot.freshness).toBe("live");
  expect(snapshot.alerts.map((alert) => [alert.affectedRouteIds, alert.endsAt])).toEqual([
    [["7"], Date.parse("2026-11-25T22:00:00Z")],
    [["8"], Date.parse("2026-11-30T22:00:00Z")],
  ]);
});
