import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeRouteFooterAlertCards } from "~/infrastructure/realtime/routeFooterAlertCardsParser";
import contract from "../fixtures/route-footer-alert-cards/contract.json";

const now = Date.parse("2026-12-21T12:00:00Z");
const decode = (entry: (typeof contract.cases)[number]) =>
  decodeRouteFooterAlertCards(
    entry.html,
    contract.source,
    now,
    contract.timeZone,
    entry.routeNames as Record<string, string[]>,
  );

describe("route footer advisory cards", () => {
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

it("never reads a board as an all-clear and fails an empty page", async () => {
  const run = (html: string) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          {
            type: "web",
            parser: "route-footer-alert-cards",
            url: "https://example.test/alerts",
            coverage: "partial",
            routeNames: { SOUT: ["South Line"] },
          },
        ],
        fetch: (async () => new Response(html)) as typeof fetch,
        now: () => now,
        timeZone: "America/Denver",
      }),
    );
  const [delayed] = contract.cases;
  const snapshot = await run(delayed.html);
  expect(snapshot.freshness).toBe("stale");
  expect(snapshot.alerts.find((alert) => alert.title === "Route Delay")?.affectedRouteIds).toEqual([
    "SOUT",
  ]);
  await expect(
    run(contract.cases.find((entry) => entry.name.includes("no cards"))!.html),
  ).rejects.toThrow();
});
