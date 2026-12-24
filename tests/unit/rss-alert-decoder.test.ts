import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeRssAlertFeed } from "~/infrastructure/realtime/rssAlertDecoder";

const NOW = 1_750_000_000_000;
const PUBLISHED_AT = "Sat, 29 Aug 2026 10:00:00 GMT";

function rssItem(inner: string): string {
  return `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><guid>alert-1</guid><pubDate>${PUBLISHED_AT}</pubDate>${inner}</item></channel></rss>`;
}

function decode(xml: string, options?: { titleFromDescription: boolean }) {
  return decodeRssAlertFeed(xml, { now: NOW, maxAgeMinutes: 60, ...options });
}

describe("decodeRssAlertFeed HTML stripping", () => {
  const fixtureDirectory = join(import.meta.dirname, "../fixtures/rss-proxy");
  const contract: { valid: string[]; invalid: string[] } = JSON.parse(
    readFileSync(join(fixtureDirectory, "contract.json"), "utf8"),
  );
  it.each(contract.invalid)("rejects incomplete or unsupported RSS documents: %s", (file) => {
    expect(() => decode(readFileSync(join(fixtureDirectory, file), "utf8"))).toThrow();
  });
  it.each(contract.valid)("accepts the shared forwarding contract: %s", (file) => {
    const feed = decode(readFileSync(join(fixtureDirectory, file), "utf8"));
    expect(feed.header.version).toBe("rss");
    expect(feed.partial).toBeUndefined();
  });
  it("keeps feed-present postings active regardless of age while honoring explicit expiry", () => {
    const xml = `<rss><channel>
      <item><title>Standing notice</title><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item>
      <item><title>Ended notice</title><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><endDate>Tue, 02 Jan 2024 00:00:00 GMT</endDate></item>
    </channel></rss>`;
    const feed = decodeRssAlertFeed(xml, { now: NOW, expiryPolicy: "feed-presence" });
    expect(feed.alerts[0]?.endsAt).toBeUndefined();
    expect(feed.alerts[1]?.endsAt).toBe(Date.parse("2024-01-02T00:00:00Z"));
  });

  it("keeps an expired end when the start is inferred with a publication date after expiry", () => {
    const publication = "<pubDate>Wed, 01 Jan 2025 00:00:00 GMT</pubDate>";

    const end = Date.parse("Tue, 02 Jan 2024 00:00:00 GMT");
    const xml = `<rss><channel><item><title>Expired notice</title>${publication}<endDate>Tue, 02 Jan 2024 00:00:00 GMT</endDate></item></channel></rss>`;
    const alert = decodeRssAlertFeed(xml, { now: NOW, expiryPolicy: "feed-presence" }).alerts[0];

    expect(alert).toMatchObject({ startsAt: end, endsAt: end });
  });
  it("attributes only explicit route and line lists in titles when requested", () => {
    const feed = decodeRssAlertFeed(
      rssItem(
        `<title>Detour: Routes 42, 43 and 44B near Highway 417</title><description>Stop 9001 closed on October 7.</description>`,
      ),
      { now: NOW, maxAgeMinutes: 60, routeIdsFromTitle: true },
    );
    expect(feed.alerts[0]?.routeIds).toEqual(["42", "43", "44B"]);
  });

  it("joins the routes a title names to an incomplete route category", () => {
    const xml = `<rss><channel>
      <item><title>Detour: Routes 57, 61, 62, 63, 74, 75, 87 during nightly Kichi Zībī Mīkan closures</title><category>routes-57, 61, 62, 63, 87</category></item>
      <item><title>Routes 10 &amp; 12 detour</title></item>
      <item><title>Routes 5, 6, and 7 detour</title></item>
      <item><title>24 December service changes: all routes</title></item>
      <item><title>12 Juniper: Cancelled trip</title></item>
    </channel></rss>`;
    const feed = decodeRssAlertFeed(xml, {
      now: NOW,
      expiryPolicy: "feed-presence",
      routeCategoryPrefix: "routes-",
      routeIdsFromTitle: true,
    });
    expect(feed.alerts.map((alert) => alert.routeIds)).toEqual([
      ["57", "61", "62", "63", "87", "74", "75"],
      ["10", "12"],
      ["5", "6", "7"],
      undefined,
      ["12"],
    ]);
  });

  it("reads explicit French circuit and itinerary lists without treating incidental numbers as routes", () => {
    const feed = decodeRssAlertFeed(
      `<rss><channel>
        <item><title>Déviation : Circuits 11, 57, 58, 81 et 691 en direction est</title></item>
        <item><title>Déviation : Itinéraire 162 et 163 pendant les travaux</title></item>
        <item><title>Service de bus affecté: Centre-ville 417</title></item>
      </channel></rss>`,
      { now: NOW, expiryPolicy: "feed-presence", routeIdsFromTitle: true },
    );

    expect(feed.alerts.map((alert) => alert.routeIds)).toEqual([
      ["11", "57", "58", "81", "691"],
      ["162", "163"],
      undefined,
    ]);
  });

  it("rejects title-less entries instead of proving an empty feed", () => {
    expect(() =>
      decode(
        rssItem(
          `<description><![CDATA[<p><strong>Lifted title</strong> body text.</p>]]></description>`,
        ),
      ),
    ).toThrow();
  });

  it("titles a title-less entry from its description only when the source asks", () => {
    const feed = decode(
      rssItem(`<description>12/22/26&#xA;All buses now meet at the Transit Center.</description>`),
      { titleFromDescription: true },
    );

    expect(feed.alerts[0]?.title).toBe("All buses now meet at the Transit Center.");
  });
});
