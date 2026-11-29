import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeWordpressServiceNews } from "~/infrastructure/realtime/wordpressServiceNewsParser";

interface Case {
  readonly name: string;
  readonly url: string;
  readonly html: string;
  readonly partial?: boolean;
  readonly notices?: readonly Partial<GenericAlert>[];
  readonly pageUrls?: readonly string[];
  readonly archiveUrl?: string;
  readonly error?: boolean;
}

const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/wordpress-service-news/contract.json", import.meta.url),
    "utf8",
  ),
) as {
  readonly timeZone: string;
  readonly archiveUrl: string;
  readonly now: number;
  readonly maxAgeMinutes: number;
  readonly routeNames: Readonly<Record<string, readonly string[]>>;
  readonly cases: readonly Case[];
};
const decode = (entry: Case) =>
  decodeWordpressServiceNews(entry.html, entry.url, contract.now, {
    ...contract,
    archiveUrl: entry.archiveUrl ?? contract.archiveUrl,
  });

describe("WordPress service news", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const { feed, pageUrls } = decode(entry);

    expect({ partial: feed.partial ?? false, alerts: feed.alerts, pageUrls }).toEqual({
      partial: entry.partial,
      alerts: entry.notices!.map((notice) => ({
        ...notice,
        ...(notice.category ? { sourceFields: { category: notice.category } } : {}),
        updatedAt: contract.now,
      })),
      pageUrls: entry.pageUrls,
    });
  });

  it.each(contract.cases.filter((entry) => entry.error))("rejects: $name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });

  const post = (heading: string) =>
    `<article class="type-post hentry">${heading}<time class="entry-date" datetime="2026-11-10T09:00:00-08:00"></time><div class="entry-content"><p>Route 9 will detour on November 20.</p></div></article>`;
  const page = (heading: string) => `<html><body>${post(heading)}</body></html>`;
  const article = page('<h1 class="entry-title">Route 9 Detour</h1>');

  it.each([
    {
      name: "a complete article",
      status: 200,
      body: article,
      freshness: "live",
      titles: ["Route 9 Detour"],
    },
    { name: "an unavailable article", status: 503, body: article, freshness: "stale", titles: [] },
    {
      name: "a truncated article",
      status: 200,
      body: article.slice(0, article.indexOf("on November")),
      freshness: "stale",
      titles: [],
    },
  ])(
    "reports $freshness for $name",
    async ({ status, body, freshness, titles }) => {
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          timeZone: contract.timeZone,
          now: () => contract.now,
          sources: [
            { type: "web", parser: "wordpress-service-news", url: "https://example.test/news/" },
          ],
          fetch: (async (input) =>
            String(input).endsWith("/detour/")
              ? new Response(body, { status })
              : new Response(
                  page('<h2 class="entry-title"><a href="detour/">Route 9 Detour</a></h2>'),
                )) as typeof fetch,
        }),
      );

      expect(snapshot.freshness).toBe(freshness);
      expect(snapshot.alerts.map((alert) => alert.title)).toEqual(titles);
    },
  );
});
