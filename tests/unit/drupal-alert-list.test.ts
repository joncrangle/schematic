import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeDrupalAlertList } from "~/infrastructure/realtime/drupalAlertListParser";
import contract from "../fixtures/drupal-alert-list/contract.json";

const now = Date.parse("2026-03-03T12:00:00Z");
const decode = (html: string) => decodeDrupalAlertList(html, contract.source, now);

describe("Drupal alert list", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

const emptyFeed = JSON.stringify({
  Header: { GtfsRealtimeVersion: "1.0", Timestamp: now / 1000 },
  Entities: [],
});
const read = (page: string) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "gtfs-rt",
          url: "https://transit.example.test/alerts.json",
          format: "json",
          jsonKeys: "pascal-case",
        },
        { type: "web", parser: "drupal-alert-list", url: contract.source },
      ],
      fetch: (async (url: unknown) =>
        new Response(String(url).endsWith(".json") ? emptyFeed : page)) as typeof fetch,
      now: () => now,
      timeZone: "America/Los_Angeles",
    }),
  );

it.each([
  { board: contract.cases[0]!.html, freshness: "live", alerts: 0 },
  { board: contract.cases[1]!.html, freshness: "live", alerts: 2 },
  { board: "<html><body></body></html>", freshness: "stale", alerts: 0 },
])(
  "reads an empty alert feed beside the page as $freshness with $alerts notices",
  async ({ board, freshness, alerts }) => {
    const snapshot = await read(board);

    expect([snapshot.freshness, snapshot.alerts.length]).toEqual([freshness, alerts]);
  },
);
