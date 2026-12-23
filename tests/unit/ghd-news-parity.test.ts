import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { extractGhdPageWithParse5 } from "~/infrastructure/realtime/ghdNewsServiceAdvisoriesParse5Extractor";
import {
  decodeGhdNewsServiceAdvisories,
  decodeGhdPage,
} from "~/infrastructure/realtime/ghdNewsServiceAdvisoriesParser";
import type { DecodedFeed } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

/**
 * Recorded GHD Digital advisory pages, shared with the alert-feed daemon.
 *
 * `contract.json` is the one expectation both implementations must satisfy: the
 * Rust suite (`services/alert-feed-daemon/src/parsers/ghd_news.rs`) reads the
 * same three files and the same contract, so a template or rule change that
 * lands in one language and not the other fails CI instead of drifting. These
 * are trimmed copies of the live pages, byte for byte as the operators served
 * them on 2026-09-28; the README in this directory records the source URLs.
 */

const FIXTURE_DIR = join(import.meta.dirname, "../fixtures/ghd-news");

interface ParityAlert {
  readonly id: string;
  readonly title: string;
  readonly routeIds: readonly string[];
  readonly stopIds: readonly string[];
  /** The GTFS-RT effect name, or null when the decoder states none. */
  readonly effect: string | null;
  readonly startsAt: number;
  readonly endsAt: number;
}

interface ParityVariant {
  readonly file: string;
  /**
   * The age the agency that publishes this page actually ships, or `null` when
   * it ships none. One policy per operator, so the contract asserts what is
   * deployed rather than one age that suits nobody.
   */
  readonly maxAgeMinutes: number | null;
  /** Names items that carry no link of their own, so it is part of their identity. */
  readonly pageUrl?: string;
  readonly alerts: readonly ParityAlert[];
}

interface ParityContract {
  readonly timeZone: string;
  /** The fixed clock both implementations decode against, in epoch milliseconds. */
  readonly now: number;
  readonly recognizedEmptyPages: readonly string[];
  readonly unsupportedPages: readonly string[];
  readonly variants: readonly ParityVariant[];
  /** The accordion board decoded at several clocks, pinning its yearless-date rule. */
  readonly accordionClocks: {
    readonly file: string;
    readonly pageUrl: string;
    readonly clocks: readonly { readonly now: number; readonly alerts: readonly ParityAlert[] }[];
  };
}

const contract = JSON.parse(
  readFileSync(join(FIXTURE_DIR, "contract.json"), "utf8"),
) as ParityContract;

/**
 * A fixed clock, so nothing in the expectation can drift with the wall clock. It
 * sits after the newest posting date in these fixtures, which is what makes
 * "anchored to the posting date, not to now" a checkable claim.
 */
const NOW = contract.now;
const SOURCE_URL = "https://example.test/news/service-alerts/";

let worker: Miniflare;
let workerDirectory: string;

beforeAll(async () => {
  workerDirectory = mkdtempSync(join(tmpdir(), "ttc-ghd-rewriter-"));
  const workerEntry = join(workerDirectory, "worker.mjs");
  const source = resolve(
    import.meta.dirname,
    "../../src/infrastructure/realtime/ghdNewsServiceAdvisoriesParser.ts",
  );
  const extractor = resolve(
    import.meta.dirname,
    "../../src/infrastructure/realtime/ghdNewsServiceAdvisoriesHtmlRewriterExtractor.ts",
  );
  const workerSource = `
    import { decodeGhdPage } from ${JSON.stringify(source)};
    import { extractGhdPageWithHTMLRewriter } from ${JSON.stringify(extractor)};
    export default {
      async fetch(request) {
        const input = await request.json();
        if (input.mode === "chunked-extraction") {
          const extracted = await extractGhdPageWithHTMLRewriter(input.html, { inputChunkBytes: 3 });
          return Response.json(extracted);
        }
        try {
          const decoded = await decodeGhdPage({ ...input, hostingTarget: "cloudflare" });
          return Response.json({ ...decoded, parse5Loaded: globalThis.__ghdParse5ExtractorLoaded === true });
        } catch (error) {
          return Response.json({ name: error?.name, message: error?.message }, { status: 422 });
        }
      }
    };
  `;
  await build({
    stdin: {
      contents: workerSource,
      resolveDir: process.cwd(),
      sourcefile: "ghd-worker.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "esm",
    outfile: workerEntry,
    plugins: [
      {
        name: "track-parse5-reference-load",
        setup(build) {
          build.onLoad({ filter: /ghdNewsServiceAdvisoriesParse5Extractor\.ts$/ }, () => ({
            contents: `
              globalThis.__ghdParse5ExtractorLoaded = true;
              export function extractGhdPageWithParse5() {
                throw new Error("Cloudflare decode loaded the parse5 reference extractor");
              }
            `,
            loader: "ts",
          }));
        },
      },
    ],
  });
  worker = new Miniflare(
    convertV4MiniflareOptions({
      script: readFileSync(workerEntry, "utf8"),
      modules: true,
      compatibilityDate: "2026-10-01",
    }),
  );
});

afterAll(async () => {
  await worker?.dispose();
  if (workerDirectory) rmSync(workerDirectory, { recursive: true, force: true });
});

async function decodeFixture(
  variant: ParityVariant,
  hostingTarget: "self-hosted" | "cloudflare" = "self-hosted",
): Promise<readonly ParityAlert[]> {
  const html = readFileSync(join(FIXTURE_DIR, variant.file), "utf8");
  const feed =
    hostingTarget === "self-hosted"
      ? await decodeGhdNewsServiceAdvisories({
          html,
          now: NOW,
          timeZone: contract.timeZone,
          maxAgeMinutes: variant.maxAgeMinutes ?? undefined,
          pageUrl: variant.pageUrl,
        })
      : await decodeGhdPage({
          html,
          hostingTarget,
          pageUrl: variant.pageUrl ?? SOURCE_URL,
          now: NOW,
          timeZone: contract.timeZone,
          maxAgeMinutes: variant.maxAgeMinutes ?? undefined,
        }).then((result) => result.feed);
  return feed.alerts.map((alert) => ({
    id: alert.id,
    title: alert.title.replace(/\s+/gu, " ").trim(),
    routeIds: alert.routeIds ?? [],
    stopIds: alert.affectedStations ?? [],
    effect: alert.effect === undefined ? null : String(alert.effect),
    startsAt: alert.startsAt,
    endsAt: alert.endsAt ?? 0,
  }));
}

function parityProjection(feed: DecodedFeed): readonly ParityAlert[] {
  return feed.alerts.map((alert) => ({
    id: alert.id,
    title: alert.title.replace(/\s+/gu, " ").trim(),
    routeIds: alert.routeIds ?? [],
    stopIds: alert.affectedStations ?? [],
    effect: alert.effect === undefined ? null : String(alert.effect),
    startsAt: alert.startsAt,
    endsAt: alert.endsAt ?? 0,
  }));
}

describe("GHD Digital advisory parity", () => {
  it.each(contract.recognizedEmptyPages)(
    "accepts only the verified empty news-feed state from %s",
    async (file) => {
      const html = readFileSync(join(FIXTURE_DIR, file), "utf8");
      const reference = await decodeGhdPage({
        html,
        hostingTarget: "self-hosted",
        pageUrl: SOURCE_URL,
        now: NOW,
        timeZone: contract.timeZone,
      });

      expect(reference.feed.alerts).toEqual([]);
      expect(reference.pageUrls).toEqual([]);

      const response = await worker.dispatchFetch("https://worker.test/decode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          html,
          pageUrl: SOURCE_URL,
          now: NOW,
          timeZone: contract.timeZone,
        }),
      });
      expect(response.status).toBe(200);
      const streamed = (await response.json()) as {
        readonly feed: DecodedFeed;
        readonly pageUrls: readonly string[];
        readonly parse5Loaded: boolean;
      };
      expect(streamed.feed.alerts).toEqual([]);
      expect(streamed.pageUrls).toEqual([]);
      expect(streamed.parse5Loaded).toBe(false);
    },
  );

  it.each(contract.unsupportedPages)(
    "rejects unknown 200 HTML instead of returning an all-clear: %s",
    async (file) => {
      const html = readFileSync(join(FIXTURE_DIR, file), "utf8");
      await expect(
        decodeGhdNewsServiceAdvisories({ html, now: NOW, timeZone: contract.timeZone }),
      ).rejects.toThrow("Unsupported GHD advisory page");

      const response = await worker.dispatchFetch("https://worker.test/decode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          html,
          pageUrl: SOURCE_URL,
          now: NOW,
          timeZone: contract.timeZone,
        }),
      });
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({
        name: "UnsupportedGhdPageError",
        message: expect.stringContaining("Unsupported GHD advisory page"),
      });
    },
  );

  it("keeps stylesheet and script contents out of the advisory description", async () => {
    const html = `<li class="gs-feed-list-item">
      <a class="gs-feed-list-title" href="/news/posts/diversion.aspx">Detour - Route 407</a>
      <span class="gs-feed-list-description"><style>.detour { color: red; }</style><p>We&rsquo;ve moved the stop &ndash; use platform B.</p><script>track('read');</script></span>
      <span class="gs-feed-list-date">September 28, 2026</span>
    </li>`;
    const feed = await decodeGhdNewsServiceAdvisories({
      html,
      now: NOW,
      timeZone: "America/Toronto",
    });
    expect(feed.alerts[0]?.description).toBe("We’ve moved the stop – use platform B.");
  });
  it.each(contract.variants.map((variant) => [variant.file, variant] as const))(
    "decodes %s to the alerts the alert-feed daemon serves",
    async (_file, variant) => {
      await expect(decodeFixture(variant)).resolves.toEqual(variant.alerts);
    },
  );

  it("keeps entities, block boundaries, and inline text intact across split UTF-8 chunks", async () => {
    const html = `<div class="blogItem"><h2><a class="newsTitle" href="/news/route-58.aspx?x=1&amp;y=2&amp;amp;z=3&amp=4">Route <strong>58</strong> &ndash; King</a></h2><div class="blogItem-contentContainer"><p><strong>Routes affected</strong>: 58 &amp; 59</p><p>We&rsquo;ve moved <em>the stop</em> – use platform B.</p><p>Entity edge: one &amp;amp; two &amp three.</p><p>Ignore <script>window.fake = '<p>wrong</p>';</script>this tracking code.</p><p>Ignore <style>.fake { color: red }</style>these styles.</p></div></div><div class="pagination-container"><a href="?page=2&amp;x=1&amp;amp;y=2&amp=3">2</a><a href="https://outside.test/other">external</a></div>`;
    const expected = JSON.parse(JSON.stringify(extractGhdPageWithParse5(html)));
    const response = await worker.dispatchFetch("https://worker.test/chunked", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "chunked-extraction", html }),
    });
    expect(response.ok).toBe(true);
    await expect(response.json()).resolves.toEqual(expected);
  });

  it.each([
    [
      "omitted paragraph end tags between fields",
      `<div class="blogItem"><h2><a class="newsTitle" href="/news/route-58.aspx">Route 58</a></h2><div class="blogItem-contentContainer"><p>Routes affected: 58<p>Stops: 123</div></div>`,
    ],
    [
      "inline entities split by markup and a literal encoded ampersand",
      `<div class="blogItem"><h2><a class="newsTitle" href="/news/route-58.aspx?x=1&amp;amp;y=2">Route <strong>58</strong> &amp;amp; <em>King</em></a></h2><div class="blogItem-contentContainer"><p>Routes <strong>affected</strong>: 58 &amp; 59</p></div></div>`,
    ],
    [
      "implicit paragraph end closes a content-field capture",
      `<div class="blogItem"><a class="newsTitle">Route 58</a><p class="blogItem-contentContainer">Routes affected: 58<p>Routes affected: 59</div>`,
    ],
    [
      "section start closes a paragraph even though it is not a text block",
      `<div class="blogItem"><a class="newsTitle">Route 58</a><div class="blogItem-contentContainer"><p>Routes affected: 58<section>Stops: 123</section></div></div>`,
    ],
  ] as const)("matches the reference for adversarial markup: %s", async (_name, html) => {
    const expected = extractGhdPageWithParse5(html);
    const response = await worker.dispatchFetch("https://worker.test/adversarial", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "chunked-extraction", html }),
    });
    expect(response.ok).toBe(true);
    await expect(response.json()).resolves.toEqual(expected);
  });

  it("retires an advisory whose title announces that a disruption has ended", async () => {
    const html = `
      <div class="blogItem">
        <a class="newsTitle" href="/alerts/route-58-ended">Emergency detour ended on Route 58</a>
        <div class="blogItem-contentContainer">
          <p>Posted on September 28, 2026</p>
          <p>The emergency detour on Route 58 has ended.</p>
        </div>
      </div>
    `;
    const feed = await decodeGhdNewsServiceAdvisories({
      html,
      now: NOW,
      timeZone: contract.timeZone,
    });
    expect(feed.alerts).toHaveLength(1);
    const alert = feed.alerts[0]!;
    expect(alert.endsAt).toBeLessThanOrEqual(NOW);
    expect(alert.effect).toBeUndefined();
  });

  describe("anchored-accordion board", () => {
    const accordion = contract.variants.find(
      (variant) => variant.file === "thunderbay-anchored-accordion.html",
    )!;
    const accordionHtml = readFileSync(join(FIXTURE_DIR, accordion.file), "utf8");
    const board = (title: string, bodyLine: string) =>
      `<section class="usn_cmp_anchoredaccordion"><div class="anchored-accordion"><p class="tab"><a class="anchored-accordion-item" href="#collapse_1">${title}</a></p><div class="repeatable-content"><div class="text"><p>${bodyLine}</p></div></div></div></section>`;

    it("decodes the recorded board with an expired notice, open-ended notices, and stop scope", async () => {
      const alerts = await decodeFixture(accordion);
      expect(alerts.map((alert) => alert.routeIds)).toEqual([
        ["15"],
        ["12", "16"],
        ["1", "2", "11", "13"],
        ["2", "11", "13"],
      ]);
      // Only the notice that states an end has one, and that end is in the past.
      expect(alerts.map((alert) => alert.endsAt !== 0 && alert.endsAt < NOW)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      // "approximately August 3, 2026" ends at the end of that day in Toronto.
      expect(alerts[3]!.endsAt).toBe(Date.UTC(2026, 7, 4, 3, 59, 59));
      // "approximately four weeks" and "late Fall 2026" are not dates.
      expect(alerts.slice(0, 3).map((alert) => alert.endsAt)).toEqual([0, 0, 0]);
      // "Beginning Monday, October 5" has no year: the nearest one is 2026.
      expect(alerts[0]!.startsAt).toBe(Date.UTC(2026, 9, 5, 4));
      // East End lists streets, not stop ids, so it attributes to routes only.
      expect(alerts[1]!.stopIds).toEqual([]);
    });

    it.each(
      contract.accordionClocks.clocks.map(
        (clock) => [new Date(clock.now).toISOString(), clock] as const,
      ),
    )("decodes the recorded board at %s to the alerts the daemon serves", async (_iso, clock) => {
      const feed = await decodeGhdNewsServiceAdvisories({
        html: accordionHtml,
        now: clock.now,
        timeZone: contract.timeZone,
        pageUrl: contract.accordionClocks.pageUrl,
      });
      expect(parityProjection(feed)).toEqual(clock.alerts);
    });

    it("ends a yearless period on the first occurrence after its start", async () => {
      const feed = await decodeGhdNewsServiceAdvisories({
        html: board("Detour", "From December 28 to January 4"),
        now: Date.UTC(2026, 11, 27, 16),
        timeZone: contract.timeZone,
      });
      expect(feed.alerts[0]!.startsAt).toBe(Date.UTC(2026, 11, 28, 5));
      expect(feed.alerts[0]!.endsAt).toBe(Date.UTC(2027, 0, 5, 4, 59, 59));
    });

    it.each([
      ["Beginning Monday, December 28", Date.UTC(2027, 0, 3, 17), Date.UTC(2026, 11, 28, 5)],
      ["Beginning Monday, January 4", Date.UTC(2026, 11, 28, 17), Date.UTC(2027, 0, 4, 5)],
      ["Beginning Monday, June 22, 2026", Date.UTC(2027, 0, 3, 17), Date.UTC(2026, 5, 22, 4)],
    ])("reads %s against %d with its most recent occurrence", async (line, now, expected) => {
      const feed = await decodeGhdNewsServiceAdvisories({
        html: board("Detour", line),
        now,
        timeZone: contract.timeZone,
      });
      expect(feed.alerts[0]!.startsAt).toBe(expected);
    });

    it("reads route phrases from Routes 12 East End and 16 Balmoral will operate on detour.", async () => {
      const line = "Routes 12 East End and 16 Balmoral will operate on detour.";
      const routeIds = ["12", "16"];

      const feed = await decodeGhdNewsServiceAdvisories({
        html: board("Notice", line),
        now: NOW,
        timeZone: contract.timeZone,
      });
      expect(feed.alerts[0]!.routeIds ?? []).toEqual(routeIds);
    });
  });

  it("reads January, posted on December 31, as the next day's year", async () => {
    const html = `<li class="gs-feed-list-item"><a class="gs-feed-list-title" href="/news/year-boundary">Route 58</a><p class="gs-feed-list-description">When: January 2</p><span class="gs-feed-list-date">December 31</span></li>`;
    const feed = await decodeGhdNewsServiceAdvisories({
      html,
      now: Date.UTC(2026, 0, 1, 2),
      timeZone: "America/Toronto",
    });

    expect(feed.alerts[0]?.updatedAt).toBe(Date.UTC(2025, 11, 31, 5));
    expect(feed.alerts[0]?.startsAt).toBe(Date.UTC(2026, 0, 2, 5));
  });
});
