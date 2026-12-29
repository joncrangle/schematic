import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import {
  alertError,
  alertFeedAdapters,
  AlertFetchError,
  type AlertFeedContext,
} from "~/infrastructure/realtime/alertFeedAdapters";
import type { AlertSource } from "~/agencies/types";
import { fetchDecodedFeeds } from "~/infrastructure/realtime/fetchDecodedFeeds";
import { DEFAULT_FETCH_ATTEMPTS } from "~/infrastructure/realtime/fetchDecodedFeeds";
import type { HostingTarget } from "~/infrastructure/env/hostingTarget";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
import { logger } from "~/infrastructure/logging/logger";

const NOW = 1_800_000_000_000;
const UNKNOWN_GHD_HTML = readFileSync(
  join(import.meta.dirname, "../fixtures/ghd-news/challenge-interstitial.html"),
  "utf8",
);

describe("alertFeedAdapters", () => {
  const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);
  type FeedRequest = Parameters<AlertFeedContext["fetchDecoded"]>[0];

  /** Stub kernel that executes the adapter's decode against canned bodies. */
  function passThroughCtx(
    bodies: Record<string, string>,
    captured: FeedRequest[] = [],
    hostingTarget?: HostingTarget,
  ): AlertFeedContext {
    const fetchDecoded = ((request: FeedRequest) => {
      captured.push(request);
      const body = bodies[request.url];
      if (body === undefined) {
        return Effect.succeed({
          usable: [],
          firstError: new AlertFetchError({
            agencyId: "test-agency",
            source: request.source,
            message: `No stubbed body for ${request.url}`,
          }),
        });
      }
      return request.decode(textBytes(body)).pipe(
        Effect.match({
          onFailure: (cause) => ({
            usable: [],
            firstError:
              cause instanceof AlertFetchError
                ? cause
                : new AlertFetchError({
                    agencyId: "test-agency",
                    source: request.source,
                    message: cause instanceof Error ? cause.message : String(cause),
                    cause,
                  }),
          }),
          onSuccess: (value) => ({ usable: [value] }),
        }),
      );
    }) as AlertFeedContext["fetchDecoded"];
    return {
      agencyId: "test-agency",
      now: () => NOW,
      timeZone: "America/Toronto",
      hostingTarget,
      fetchDecoded,
    };
  }

  it("reads a declared placeholder header as no header in every language", async () => {
    const url = "https://feeds.example.test/alerts";
    const entity = (id: string, header: string) => ({
      id,
      alert: {
        header_text: {
          translation: [
            { text: header, language: "en" },
            { text: header, language: "es" },
          ],
        },
        description_text: { translation: [{ text: "Line 7 diverted.", language: "en" }] },
      },
    });
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1_000 },
      entity: [entity("stock", "Message"), entity("own", "Message board closed")],
    });

    const result = await Effect.runPromise(
      alertFeedAdapters["gtfs-rt"](
        { type: "gtfs-rt", format: "json", url, placeholderHeaders: ["Message"] },
        passThroughCtx({ [url]: body }),
      ),
    );

    const [stock, own] = result.alerts;
    expect(stock?.title).toBe("Transit Alert");
    expect(stock?.sourceTranslations?.map((translation) => translation.field)).toEqual([
      "description",
    ]);
    expect(own?.title).toBe("Message board closed");
  });

  it("reads a header that is only the route's number as none from a source that repeats notices", async () => {
    const url = "https://feeds.example.test/alerts";
    const entity = (id: string, routeId: string, header = routeId) => ({
      id,
      alert: {
        header_text: { translation: [{ text: header, language: "en" }] },
        description_text: { translation: [{ text: "Buses are on detour.", language: "en" }] },
        active_period: [{ start: NOW / 1_000, end: NOW / 1_000 + 3_600 }],
        informed_entity: [{ route_id: routeId }],
      },
    });
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1_000 },
      entity: [entity("1", "8"), entity("2", "9"), entity("3", "10", "9")],
    });
    const read = async (repeatsPerRoute?: true) => {
      const { alerts } = await Effect.runPromise(
        alertFeedAdapters["gtfs-rt"](
          { type: "gtfs-rt", format: "json", url, repeatsPerRoute },
          passThroughCtx({ [url]: body }),
        ),
      );
      return alerts.map(({ title, routeIds }) => [title, routeIds]);
    };

    expect(await read(true)).toEqual([
      ["Transit Alert", ["8"]],
      ["Transit Alert", ["9"]],
      ["9", ["10"]],
    ]);
    expect(await read()).toEqual([
      ["8", ["8"]],
      ["9", ["9"]],
      ["9", ["10"]],
    ]);
  });

  it("reads a notice on a made-up systemwide route as network-wide", async () => {
    const url = "https://feeds.example.test/alerts";
    const entity = (id: string, routeId: string) => ({
      id,
      alert: {
        header_text: { translation: [{ text: "High winds", language: "en" }] },
        informed_entity: [{ route_id: routeId }],
      },
    });
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1_000 },
      entity: [entity("system", "ALL-ROUTES"), entity("route", "7")],
    });

    const { alerts } = await Effect.runPromise(
      alertFeedAdapters["gtfs-rt"](
        { type: "gtfs-rt", format: "json", url, networkRouteIds: ["ALL-ROUTES"] },
        passThroughCtx({ [url]: body }),
      ),
    );

    expect(alerts.map(({ routeIds }) => routeIds)).toEqual([[], ["7"]]);
    expect(alerts[0]?.targets).toEqual([]);
  });

  it("moves a feed's own stop numbers to the timetable's, widening a notice for an unlisted one", async () => {
    const url = "https://feeds.example.test/alerts";
    const entity = (id: string, informed_entity: readonly object[]) => ({
      id,
      alert: { header_text: { translation: [{ text: "Stop closed" }] }, informed_entity },
    });
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1_000 },
      entity: [
        entity("listed", [{ stop_id: "1000" }]),
        entity("unlisted on a route", [{ route_id: "3", stop_id: "3151" }]),
        entity("unlisted alone", [{ stop_id: "1000" }, { stop_id: "3151" }]),
      ],
    });

    const { alerts } = await Effect.runPromise(
      alertFeedAdapters["gtfs-rt"](
        { type: "gtfs-rt", format: "json", url, stopIdMap: { "1000": "3151" } },
        passThroughCtx({ [url]: body }),
      ),
    );

    expect(
      alerts.map(({ targets, affectedStations, sourceFields }) => ({
        targets,
        affectedStations,
        unlistedStop: sourceFields?.unlistedStop,
      })),
    ).toEqual([
      { targets: [{ stopId: "3151" }], affectedStations: ["3151"], unlistedStop: undefined },
      { targets: [{ routeId: "3" }], affectedStations: [], unlistedStop: undefined },
      { targets: [], affectedStations: [], unlistedStop: true },
    ]);
  });

  it("threads maxAgeMinutes into rss expiry", async () => {
    const publishedAt = "Sat, 29 Aug 2026 10:00:00 GMT";
    const ctx = passThroughCtx({
      "https://alerts.example.test/rss": `<rss version="2.0"><channel><item><guid>alert-1</guid><title>Route service advisory</title><description>Temporary change.</description><pubDate>${publishedAt}</pubDate></item></channel></rss>`,
    });
    const result = await Effect.runPromise(
      alertFeedAdapters.rss(
        { type: "rss", url: "https://alerts.example.test/rss", maxAgeMinutes: 60 },
        ctx,
      ),
    );

    expect(result.alerts).toEqual([
      expect.objectContaining({
        id: "alert-1",
        endsAt: Date.parse(publishedAt) + 60 * 60 * 1_000,
      }),
    ]);
  });

  it("dispatches a service announcement board without inventing stop or route scope", async () => {
    const url = "https://service.example.test/announcements";
    const ctx = passThroughCtx({
      [url]:
        "<main><h2>Service Announcement</h2><p>Service will not stop at Central Stop during construction.</p></main>",
    });

    const result = await Effect.runPromise(
      alertFeedAdapters.web(
        {
          type: "web",
          url,
          parser: "service-announcement-board",
        },
        ctx,
      ),
    );

    expect(result.alerts).toEqual([
      expect.objectContaining({
        title: "Service will not stop at Central Stop during construction.",
        startsAt: 0,
        routeIds: [],
      }),
    ]);
    expect(result.alerts[0]).not.toHaveProperty("targets");
    expect(result.alerts[0]).not.toHaveProperty("affectedStations");
    expect(result.alerts[0]).not.toHaveProperty("effect");
  });

  it("requests web advisories using rider locale, agency locale, then English fallbacks", async () => {
    const captured: FeedRequest[] = [];
    const url = "https://news.example.test/serviceadvisories";
    const ctx = {
      ...passThroughCtx(
        {
          [url]: readFileSync(
            join(import.meta.dirname, "../fixtures/ghd-news/govstack-empty-newsfeed.html"),
            "utf8",
          ),
        },
        captured,
      ),
      locale: "fr-CA" as const,
      agencyLocale: "en-CA",
    };

    await Effect.runPromise(
      alertFeedAdapters.web({ type: "web", url, parser: "ghd-news-service-advisories" }, ctx),
    );

    expect(new Headers(captured[0]?.headers).get("Accept-Language")).toBe(
      "fr-CA,fr;q=0.9,en-CA;q=0.8,en;q=0.7",
    );
  });

  it("keeps the pages that read when one subpage does not, and says the feed is partial", async () => {
    // One unreadable page is that page's problem, not the board's: the cards the
    // other pages carry are real advisories, and discarding them would leave a
    // rider looking at an empty detour board because page 2 500'd. The feed is
    // flagged partial so the caller can present it as the short read it is.
    const indexUrl = "https://news.example.test/serviceadvisories";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const ctx = passThroughCtx({
      [indexUrl]: `
        <div class="blogItem"><div class="blogItem-contentContainer">
          <h2><a class="newsTitle" href="https://news.example.test/news/route-1.aspx">Route 1</a></h2>
          <p><strong>Routes affected</strong>: Route 1</p>
        </div></div>
        <div class="pagination-container">
          <a href="/serviceadvisories?page=2">2</a>
          <a href="/serviceadvisories?page=3">3</a>
        </div>`,
      [`${indexUrl}?page=3`]: `
        <div class="blogItem"><div class="blogItem-contentContainer">
          <h2><a class="newsTitle" href="https://news.example.test/news/route-3.aspx">Route 3</a></h2>
          <p><strong>Routes affected</strong>: Route 3</p>
        </div></div>`,
    });

    try {
      const result = await Effect.runPromise(
        alertFeedAdapters.web(
          {
            type: "web",
            url: indexUrl,
            parser: "ghd-news-service-advisories",
            maxAgeMinutes: 4320,
          },
          ctx,
        ),
      );

      expect(result.alerts.map((alert) => alert.id)).toEqual([
        "https://news.example.test/news/route-1.aspx",
        "https://news.example.test/news/route-3.aspx",
      ]);
      expect(result.partial).toBe(true);
      // The page that failed is named by its path and nothing more: a query string
      // is where a credential or an operator filter would be written down. The
      // reason follows the dash and is whatever the transport already redacted.
      expect(warn).toHaveBeenCalledOnce();
      const [summary] = warn.mock.calls[0]![0]!.split(" — ");
      expect(summary).toContain(indexUrl);
      expect(summary).not.toContain("?");
    } finally {
      warn.mockRestore();
    }
  });

  it("fails the source when the first page does not read", async () => {
    // The one failure that must escalate: with no page read there is nothing to
    // show, and an empty board presented as a clean one is the false all-clear
    // the staleness plumbing exists to prevent.
    const indexUrl = "https://news.example.test/serviceadvisories";
    const ctx = passThroughCtx({});

    const error = await Effect.runPromise(
      Effect.flip(
        alertFeedAdapters.web(
          {
            type: "web",
            url: indexUrl,
            parser: "ghd-news-service-advisories",
            maxAgeMinutes: 4320,
          },
          ctx,
        ),
      ),
    );

    expect(error).toMatchObject({
      source: indexUrl,
      message: expect.stringContaining(`No stubbed body for ${indexUrl}`),
    });
  });

  it("fails the first page when HTTP 200 contains a challenge instead of a recognized board", async () => {
    const indexUrl = "https://news.example.test/serviceadvisories";
    const ctx = passThroughCtx({ [indexUrl]: UNKNOWN_GHD_HTML });

    const error = await Effect.runPromise(
      Effect.flip(
        alertFeedAdapters.web(
          {
            type: "web",
            url: indexUrl,
            parser: "ghd-news-service-advisories",
            maxAgeMinutes: 4320,
          },
          ctx,
        ),
      ),
    );

    expect(error).toBeInstanceOf(AlertFetchError);
    expect(error).toMatchObject({
      source: indexUrl,
      cause: {
        name: "UnsupportedGhdPageError",
        message: expect.stringContaining("Unsupported GHD advisory page"),
      },
    });
  });

  /** A board of chained next-links, one advisory per page. */
  function chainedBoard(indexUrl: string, pages: number): Record<string, string> {
    const card = (name: string) => `
      <div class="blogItem"><div class="blogItem-contentContainer">
        <h2><a class="newsTitle" href="https://news.example.test/news/${name}.aspx">${name}</a></h2>
        <p><strong>Routes affected</strong>: ${name}</p>
      </div></div>`;
    const bodies: Record<string, string> = {};
    for (let page = 1; page <= pages; page += 1) {
      const url = page === 1 ? indexUrl : `${indexUrl}?page=${page}`;
      const next =
        page < pages
          ? `<div class="pagination-container"><a href="/serviceadvisories?page=${page + 1}">${page + 1}</a></div>`
          : "";
      bodies[url] = `${card(`Route ${page}`)}${next}`;
    }
    return bodies;
  }

  const webSource = (url: string): AlertSource => ({
    type: "web",
    url,
    parser: "ghd-news-service-advisories",
    maxAgeMinutes: 4320,
  });

  it("caps a Cloudflare crawl at three pages and reports the cut as partial", async () => {
    const indexUrl = "https://news.example.test/serviceadvisories";
    const captured: FeedRequest[] = [];
    const ctx = passThroughCtx(chainedBoard(indexUrl, 5), captured, "cloudflare");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    try {
      const result = await Effect.runPromise(alertFeedAdapters.web(webSource(indexUrl), ctx));

      // Every page read cleanly, yet the board is longer than the ceiling: the
      // unread remainder makes this a short read, never a complete one.
      expect(captured.map((request) => request.url)).toEqual([
        indexUrl,
        `${indexUrl}?page=2`,
        `${indexUrl}?page=3`,
      ]);
      expect(result.alerts.map((alert) => alert.id)).toEqual([
        "https://news.example.test/news/Route 1.aspx",
        "https://news.example.test/news/Route 2.aspx",
        "https://news.example.test/news/Route 3.aspx",
      ]);
      expect(result.partial).toBe(true);
      // The cut is logged, not silent: agency, board, pages read vs unread.
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toContain("test-agency advisory crawl stopped");
      expect(warn.mock.calls[0]?.[0]).toContain("3-page ceiling");
      expect(warn.mock.calls[0]?.[0]).toContain(indexUrl);
      expect(warn.mock.calls[0]?.[0]).toContain("read 3");
    } finally {
      warn.mockRestore();
    }
  });

  describe("conditional fetch across feed types", () => {
    /**
     * Production wiring with an injectable store: the real kernel, the real
     * adapter decodes, and a scripted upstream answering 200+ETag then 304.
     */
    function conditionalKernelCtx(
      fetchImpl: typeof globalThis.fetch,
      cache: Cache,
      now: () => number,
    ): AlertFeedContext {
      return {
        agencyId: "test-agency",
        now,
        timeZone: "America/Toronto",
        hostingTarget: "cloudflare",
        fetchDecoded: (request) =>
          fetchDecodedFeeds(
            [
              {
                ...request,
                mapError: (cause) =>
                  cause instanceof AlertFetchError
                    ? cause
                    : alertError(
                        { agencyId: "test-agency" },
                        request.source,
                        cause instanceof Error ? cause.message : String(cause),
                        cause,
                      ),
              },
            ],
            {
              fetch: fetchImpl,
              attempts: request.attempts ?? DEFAULT_FETCH_ATTEMPTS,
              retryDelayMs: 0,
              conditionalStore: { cache, now },
            },
          ),
      };
    }

    function scriptedBoard(first: Response): {
      fetch: typeof fetch;
      secondSendsValidator: () => string | null;
    } {
      let calls = 0;
      let validator: string | null = null;
      const fetch: typeof globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        calls += 1;
        if (calls === 1) return first;
        validator = new Headers(init?.headers).get("If-None-Match");
        return new Response(null, { status: 304 });
      }) as typeof fetch;
      return { fetch, secondSendsValidator: () => validator };
    }

    it("starts an undated notice at the current read, though its board is unchanged", async () => {
      const fake = createFakeConditionalCache();
      const nowRef = { now: NOW + 7 };
      const indexUrl = "https://news.example.test/serviceadvisories";
      const body = `
        <div class="blogItem"><div class="blogItem-contentContainer">
          <h2><a class="newsTitle" href="https://news.example.test/news/route-1.aspx">Route 1</a></h2>
          <p><strong>Routes affected</strong>: Route 1</p>
        </div></div>`;
      const { fetch, secondSendsValidator } = scriptedBoard(
        new Response(body, { status: 200, headers: { ETag: '"web-1"' } }),
      );
      const ctx = conditionalKernelCtx(fetch, fake.cache, () => nowRef.now);

      const first = await Effect.runPromise(alertFeedAdapters.web(webSource(indexUrl), ctx));
      expect(first.alerts.map((alert) => alert.id)).toEqual([
        "https://news.example.test/news/route-1.aspx",
      ]);
      expect(first.alerts[0]?.startsAt).toBe(NOW + 7);

      nowRef.now = NOW + 60_007;
      const second = await Effect.runPromise(alertFeedAdapters.web(webSource(indexUrl), ctx));

      expect(secondSendsValidator()).toBe('"web-1"');
      expect(second.alerts).toMatchObject([{ id: first.alerts[0]?.id, startsAt: NOW + 60_007 }]);
      expect(second.header.timestamp).toBe(NOW + 60_007);
    });
  });
});
