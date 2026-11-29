import { describe, expect, it } from "vitest";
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
