import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { fetchAgencyAlerts, AlertFetchError } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { isAlertSourceActive } from "~/infrastructure/realtime/alertSourceActivity";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
import { logger } from "~/infrastructure/logging/logger";
import type { AlertSource } from "~/agencies/types";
import type { AlertFeedAdapter } from "~/infrastructure/realtime/alertFeedAdapters";
import type { DecodedFeed } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeMessage,
  encodeString,
} from "../helpers/gtfs-rt-binary";
import { makeStationSchematic, makeTestManifest } from "../helpers/agency-fixtures";

const { adapterStubs } = vi.hoisted(() => ({
  adapterStubs: new Map<AlertSource["type"], AlertFeedAdapter>(),
}));

// Delegating mock: per-test stubs override, everything else runs the real
// adapters — one canonical home for the fetchAgencyAlerts seam.
vi.mock("~/infrastructure/realtime/alertFeedAdapters", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("~/infrastructure/realtime/alertFeedAdapters")>();
  const dispatch =
    (type: AlertSource["type"]): AlertFeedAdapter =>
    (source, ctx) =>
      (adapterStubs.get(type) ?? original.alertFeedAdapters[type])(source, ctx);
  return {
    ...original,
    alertFeedAdapters: {
      "gtfs-rt": dispatch("gtfs-rt"),
      json: dispatch("json"),
      rss: dispatch("rss"),
      web: dispatch("web"),
    },
  };
});

const NOW = 1_800_000_000_000;
const UNKNOWN_GHD_HTML = readFileSync(
  join(import.meta.dirname, "../fixtures/ghd-news/challenge-interstitial.html"),
  "utf8",
);

/** A server repeating one body, which may answer "not modified" to a validator it sent. */
const repeating = (body: BodyInit, hasValidators: boolean) =>
  (async (_url, init) =>
    new Headers(init?.headers).has("If-None-Match")
      ? new Response(null, { status: 304 })
      : new Response(body, {
          headers: hasValidators ? { ETag: '"same"' } : {},
        })) satisfies typeof globalThis.fetch;
const repeatedAnswers = [
  { answer: "in full", hasValidators: false },
  { answer: "not modified", hasValidators: true },
];

beforeEach(() => {
  adapterStubs.clear();
});

afterEach(() => void vi.useRealTimers());

describe("fetchAgencyAlerts (Core alert-source seam)", () => {
  const readableAlert = encodeAlertEntity({
    id: "readable",
    effect: 1,
    selectors: [{ routeId: "A" }],
  });

  it("keeps a successfully read empty TransLoc announcements board live on cloudflare", async () => {
    const hostingTarget = "cloudflare";

    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          {
            type: "json",
            parser: "transloc-messages",
            url: `https://sample.test/${hostingTarget}/announcements`,
          },
        ],
        fetch: vi.fn(async () => Response.json([])),
        now: () => NOW,
        timeZone: "America/Whitehorse",
        hostingTarget,
      }),
    );
    expect(snapshot).toMatchObject({ freshness: "live", alerts: [] });
  });

  it("judges a trip's canonical route against the seed, not the raw exclude list", async () => {
    const entities = [
      { id: "trip", selectors: [{ tripId: "our-trip" }] },
      { id: "raw", selectors: [{ routeId: "A" }] },
    ];
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1000 },
      entity: entities.map(({ id, selectors }) => ({
        id,
        alert: {
          effect: 1,
          informed_entity: selectors.map((selector) =>
            "tripId" in selector
              ? { trip: { trip_id: selector.tripId } }
              : { route_id: selector.routeId },
          ),
        },
      })),
    });
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [{ type: "gtfs-rt", url: "https://sample.test/canonical.json", format: "json" }],
        includedRouteIds: ["B"],
        excludedRouteIds: ["A"],
        getSourceAgencyScope: () =>
          Effect.succeed({ routeIds: new Set(["A"]), stopIds: new Set<string>() }),
        getRoutesForTrips: () =>
          Effect.succeed(new Map([["our-trip", { routeId: "A", directionId: 0 }]])),
        fetch: vi.fn(async () => new Response(body)),
        now: () => NOW,
        timeZone: "UTC",
        hostingTarget: "self-hosted",
      }),
    );
    expect(snapshot.alerts).toMatchObject([{ id: "trip", affectedRouteIds: ["A"] }]);
  });

  it.each([
    ["only an excluded route", "", ["90-SAM"]],
    ["a wider loss beside it", " All other service is also suspended.", undefined],
    ["a listed route beside it", " Route 5 will not be operating either.", undefined],
    ["a number that a listed route shares", "", undefined, "90A-SAM"],
  ])("bounds a notice that names no selector by its words: %s", async (...row) => {
    const [, rest, routeIds, listed = "5-SAM"] = row;
    const text = `Due to snow, route 90 Lake/Hill is cancelled today.${rest} Sample Transit thanks you for your patience.`;
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        manifest: makeTestManifest({ name: "Sample Transit" }),
        excludedRouteIds: ["90-SAM"],
        stationIndex: makeStationSchematic(["Hub"], listed).stationIndex,
        sources: [
          {
            type: "json",
            parser: "rendered-advisory-board",
            url: `https://sample.test/board?${encodeURIComponent(row.join())}`,
          },
        ],
        fetch: vi.fn(async () =>
          Response.json([
            {
              uniqueId: "1",
              alertDescriptions: [{ text }],
              alertEntityAffecteds: [],
              alertPeriods: [],
              renderedAlert: {
                message: { header: "", description: text },
                effect: { token: "NO_SERVICE", displayText: "No Service" },
              },
            },
          ]),
        ),
        now: () => NOW,
        timeZone: "America/Vancouver",
      }),
    );
    expect(snapshot.alerts).toEqual([
      expect.objectContaining({
        severity: "severe",
        scope: routeIds ? "route" : "network",
        affectedRouteIds: routeIds,
      }),
    ]);
  });

  it("keeps an unchanged shared feed stale after a failed trip lookup dropped a trip", async () => {
    const fake = createFakeConditionalCache();
    const bytes = encodeFeed(NOW / 1000, [
      encodeAlertEntity({ id: "unknown-trip", selectors: [{ tripId: "new-trip" }], effect: 1 }),
    ]);
    const fetch = repeating(new Uint8Array(bytes), true);
    const read = () =>
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources: [{ type: "gtfs-rt", url: "https://sample.test/shared" }],
          sourceAgencyIds: ["operator-a"],
          getSourceAgencyScope: () =>
            Effect.succeed({ routeIds: new Set(["A"]), stopIds: new Set<string>() }),
          getRoutesForTrips: () => Effect.fail(new Error("Static asset unavailable")),
          fetch,
          now: () => NOW,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
          conditionalCache: fake.cache,
        }),
      );
    const snapshots = [await read(), await read()];
    expect(snapshots.map((snapshot) => snapshot.freshness)).toEqual(["stale", "stale"]);
  });

  it.each(repeatedAnswers)(
    "names a trip's route as soon as its lookup recovers, though the feed answers $answer",
    async ({ hasValidators }) => {
      const bytes = encodeFeed(NOW / 1000, [
        encodeAlertEntity({ id: "trip", selectors: [{ tripId: "our-trip" }], effect: 1 }),
      ]);
      const getRoutesForTrips = vi
        .fn()
        .mockReturnValueOnce(Effect.fail(new Error("Static asset unavailable")))
        .mockReturnValue(Effect.succeed(new Map([["our-trip", { routeId: "A", directionId: 0 }]])));
      const sources: AlertSource[] = [{ type: "gtfs-rt", url: "https://sample.test/repeating" }];
      const { cache } = createFakeConditionalCache();
      const read = () =>
        Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: "sample",
            sources,
            getRoutesForTrips,
            fetch: repeating(new Uint8Array(bytes), hasValidators),
            now: () => NOW,
            timeZone: "UTC",
            hostingTarget: "cloudflare",
            conditionalCache: cache,
            keepFailedPages: true,
          }),
        );
      await read();
      expect((await read()).alerts).toMatchObject([{ id: "trip", affectedRouteIds: ["A"] }]);
    },
  );

  it("dates an undated stop of service today once a feed stamped before midnight repeats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { cache } = createFakeConditionalCache();
    const sources: AlertSource[] = [{ type: "gtfs-rt", url: "https://sample.test/undated" }];
    const read = (at: string) => {
      vi.setSystemTime(Date.parse(at));
      const stamp = Date.now() / 1_000 - 12;
      const body = encodeFeed(stamp, [
        encodeAlertEntity({
          id: "stop",
          effect: 8,
          selectors: [{ routeId: "A" }],
          headline: "No bus service.",
        }),
      ]);
      return Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources,
          manifest: makeTestManifest({ timezone: "UTC" }),
          fetch: async () => new Response(new Uint8Array(body)),
          now: Date.now,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
          conditionalCache: cache,
        }),
      );
    };
    // Only a severe notice pushes.
    expect((await read("2026-12-26T00:00:03Z")).alerts).toMatchObject([{ severity: "normal" }]);
    expect((await read("2026-12-26T00:01:03Z")).alerts).toMatchObject([{ severity: "severe" }]);
  });

  it("dates an undated stop of service today though its feed is not modified since yesterday", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { cache } = createFakeConditionalCache();
    const sources: AlertSource[] = [{ type: "gtfs-rt", url: "https://sample.test/unmodified" }];
    const read = (at: string) => {
      vi.setSystemTime(Date.parse(at));
      const body = encodeFeed(Date.now() / 1_000 - 2, [
        encodeAlertEntity({
          id: "stop",
          effect: 8,
          selectors: [{ routeId: "A" }],
          headline: "No bus service.",
        }),
      ]);
      return Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources,
          manifest: makeTestManifest({ timezone: "UTC" }),
          fetch: repeating(new Uint8Array(body), true),
          now: Date.now,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
          conditionalCache: cache,
        }),
      );
    };
    await read("2026-12-25T23:59:30Z");
    expect((await read("2026-12-26T00:00:30Z")).alerts).toMatchObject([{ severity: "severe" }]);
  });

  it.each(repeatedAnswers)(
    "keeps a detour that is still listed past its end, though the list answers $answer",
    async ({ hasValidators }) => {
      let now = Date.parse("2026-03-03T14:04:00Z");
      const { cache } = createFakeConditionalCache();
      const body = JSON.stringify([{ id: 1, title: "Detour", end: "20260303 14:05" }]);
      const sources: AlertSource[] = [
        {
          type: "web",
          parser: "notice-list",
          url: "https://sample.test/detours",
          coverage: "partial",
          noticeList: { id: "id", title: "title", end: "end" },
        },
      ];
      const read = () =>
        Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: "sample",
            sources,
            fetch: repeating(body, hasValidators),
            now: () => now,
            timeZone: "UTC",
            hostingTarget: "cloudflare",
            conditionalCache: cache,
            keepFailedPages: true,
          }),
        );
      expect((await read()).alerts).toMatchObject([{ lifecycle: "active" }]);
      now += 2 * 60_000;
      expect((await read()).alerts).toMatchObject([{ lifecycle: "active" }]);
    },
  );

  it("starts a notice on its second though the board was read earlier that minute", async () => {
    let now = Date.parse("2026-03-03T12:00:00Z");
    const startsAt = now + 20_000;
    const body = JSON.stringify({
      header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
      entity: [
        {
          id: "closure",
          alert: {
            effect: 1,
            active_period: [{ start: startsAt / 1000 }],
            informed_entity: [{ route_id: "A" }],
          },
        },
      ],
    });
    const sources: AlertSource[] = [
      { type: "gtfs-rt", url: "https://sample.test/mid-minute.json", format: "json" },
    ];
    const read = () =>
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources,
          fetch: async () => new Response(body),
          now: () => now,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
          keepFailedPages: true,
        }),
      );
    expect((await read()).alerts).toMatchObject([{ lifecycle: "upcoming" }]);
    now = startsAt;
    expect((await read()).alerts).toMatchObject([{ lifecycle: "active" }]);
  });

  it.each([
    { bound: "start", before: "upcoming", after: "active" },
    { bound: "end", before: "active", after: "expired" },
  ])(
    "passes a closure's $bound on its second though the feed's clock already read it",
    async ({ bound, before, after }) => {
      const stamp = Date.parse("2026-03-03T14:05:30Z");
      let now = stamp - 993;
      const body = encodeFeed(stamp / 1_000, [
        encodeAlertEntity({
          id: "closure",
          effect: 1,
          selectors: [{ routeId: "A" }],
          ...(bound === "start" ? { startSec: stamp / 1_000 } : { endSec: stamp / 1_000 }),
        }),
      ]);
      const sources: AlertSource[] = [{ type: "gtfs-rt", url: "https://sample.test/ahead" }];
      const read = () =>
        Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: "sample",
            sources,
            fetch: async () => new Response(new Uint8Array(body)),
            now: () => now,
            timeZone: "UTC",
            hostingTarget: "cloudflare",
            keepFailedPages: true,
          }),
        );
      expect((await read()).alerts).toMatchObject([{ lifecycle: before }]);
      now = stamp + 1_007;
      expect((await read()).alerts).toMatchObject([{ lifecycle: after }]);
    },
  );

  it.each([
    { label: "a malformed record", body: '[{"message":"Malformed"}]', status: 200 },
    { label: "an empty object", body: "{}", status: 200 },
    { label: "null", body: "null", status: 200 },
    { label: "a non-array object", body: '{"message":"Detour"}', status: 200 },
    { label: "truncated JSON", body: '[{"id":0,"message":"Detour"', status: 200 },
    { label: "an empty array on HTTP 500", body: "[]", status: 500 },
    { label: "an empty array on HTTP 404", body: "[]", status: 404 },
  ])("rejects $label instead of returning a quiet broadcast board", async ({ body, status }) => {
    await expect(
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional-transit",
          sources: [
            { type: "json", parser: "mapstrat-broadcast", url: "https://sample.test/broadcast" },
          ],
          fetch: vi.fn<typeof globalThis.fetch>(async () => new Response(body, { status })),
          now: () => NOW,
          hostingTarget: "cloudflare",
          timeZone: "America/Toronto",
        }),
      ),
    ).rejects.toBeInstanceOf(AlertFetchError);
  });

  it("never quotes a broken alert document, which can name staff, in its error", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources: [{ type: "json", parser: "gtfs-alert-list", url: "https://sample.test/list" }],
          fetch: async () => new Response('[{"userEmail":writer@example.test}]'),
          now: () => NOW,
          timeZone: "UTC",
        }),
      ),
    );
    expect(`${error.message} ${String(error.cause)}`).not.toContain("writer");
  });

  it("falls back to an available required language variant without marking the snapshot incomplete", async () => {
    const body = readFileSync(
      join(import.meta.dirname, "../fixtures/rss-proxy/issue326-english.xml"),
      "utf8",
    );
    const sources: AlertSource[] = (["en", "fr"] as const).map((language) => ({
      type: "rss",
      url: `https://placeholder.example.test/updates-${language}.xml`,
      language,
      languageGroup: "updates",
      expiryPolicy: "feed-presence",
      runtimes: ["cloudflare"],
      baseUrlSecretName: `FEED_${language.toUpperCase()}_PROXY_BASE`,
      requiredForCompleteness: true,
    }));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "fictional-transit",
        sources,
        fetch,
        now: () => Date.parse("2026-10-10T14:00:00Z"),
        timeZone: "America/Toronto",
        hostingTarget: "cloudflare",
        locale: "fr-CA",
        manifest: { locale: "en-CA" },
        getSecret: (name) =>
          name === "FEED_EN_PROXY_BASE" ? "https://proxy.example.test/feeds" : undefined,
      }),
    );

    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://proxy.example.test/feeds/updates-en.xml",
    );
    expect(snapshot.freshness).toBe("live");
  });

  it("preserves declared article identity through the fr-CA RSS adapter path", async () => {
    const sources: AlertSource[] = (["en", "fr"] as const).map((language) => ({
      type: "rss",
      url: `https://operator.example.test/${language}/updates.xml`,
      language,
      languageGroup: "service-updates",
      expiryPolicy: "feed-presence",
      routeIdsFromTitle: true,
      incidentIdentityPattern: "/articles/(\\d+)(?:[/?#]|$)",
      runtimes: ["self-hosted"],
    }));
    const fixture = (language: string) =>
      readFileSync(
        join(import.meta.dirname, `../fixtures/rss-proxy/issue326-${language}.xml`),
        "utf8",
      );
    const fetch = vi.fn<typeof globalThis.fetch>(
      async (input) => new Response(fixture(String(input).includes("/fr/") ? "french" : "english")),
    );
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "fictional-transit",
        sources,
        fetch,
        now: () => Date.parse("2026-10-10T14:00:00Z"),
        timeZone: "America/Toronto",
        hostingTarget: "self-hosted",
        locale: "fr-CA",
      }),
    );

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts[0]?.incidentIdentity).toEqual({
      namespace: "service-updates",
      value: "1042",
    });
    expect(snapshot.alerts[0]?.title).toContain("Circuit 42");
  });

  const boardText = "No service between North Terminal and Middle stations.";
  const boardEntity = (id: string, selector: Uint8Array | undefined, text = boardText) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, id),
        encodeMessage(
          5,
          concatBuffers(
            ...(selector ? [encodeMessage(5, selector)] : []),
            encodeMessage(
              11,
              encodeMessage(1, concatBuffers(encodeString(1, text), encodeString(2, "en"))),
            ),
          ),
        ),
      ),
    );
  const rssBoard = (items: string) =>
    `<?xml version="1.0"?><rss version="2.0"><channel>${items}</channel></rss>`;
  const readBoard = (sources: AlertSource[], respond: (url: string) => Response) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "fictional-transit",
        sources,
        // Station names here are what lets wording narrow a notice to a span.
        schematic: makeStationSchematic(["North Terminal", "Middle", "South Terminal"], "A"),
        manifest: {
          alertInterpretation: {
            lineIds: ["A"],
            rules: [
              {
                match: { sourceField: "advisoryBoard", sourceValue: true },
                result: { kind: "suspension", severity: "severe" },
              },
            ],
          },
        },
        fetch: async (input) => respond(String(input)),
        now: () => NOW,
        timeZone: "UTC",
        hostingTarget: "self-hosted",
      }),
    );
  const gtfsBoard: AlertSource = {
    type: "gtfs-rt",
    url: "https://sample.test/board",
    advisoryBoard: true,
  };
  const rssBoardSource: AlertSource = {
    type: "rss",
    url: "https://sample.test/planned",
    expiryPolicy: "feed-presence",
    advisoryBoard: true,
  };

  it("keeps every text of advisory-board RSS items that share an id", async () => {
    const item = (body: string) =>
      `<item><guid>article-1</guid><title>Schedule change</title><description>${body}</description></item>`;
    const snapshot = await readBoard(
      [rssBoardSource],
      () =>
        new Response(
          rssBoard(
            item("Watch the explainer.") +
              item("Trains stop running at 9 pm.") +
              item("Watch the explainer."),
          ),
        ),
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]?.description).toBe(
      "Watch the explainer.\n\nTrains stop running at 9 pm.",
    );
  });

  it("keeps textless advisory-board notices with placeholder titles apart", async () => {
    // With no header the title is the placeholder, which another notice would otherwise absorb.
    const textless = (id: string) =>
      encodeMessage(2, concatBuffers(encodeString(1, id), encodeMessage(5, new Uint8Array())));
    const snapshot = await readBoard(
      [gtfsBoard],
      () =>
        new Response(
          new Uint8Array(
            encodeFeed(NOW / 1_000, [
              boardEntity("n1", undefined),
              textless("bare"),
              textless("other"),
            ]),
          ),
        ),
    );

    expect(snapshot.alerts.map((alert) => alert.id)).toEqual(["n1", "bare", "other"]);
  });

  const supplement: AlertSource = {
    ...rssBoardSource,
    coverage: "partial",
    partialOnFailure: true,
  };

  describe("a publisher that runs only some routes", () => {
    const publisher = (path: string, routeIds: [string, ...string[]]): AlertSource => ({
      type: "web",
      parser: "notice-blocks",
      url: `https://sample.test/${path}`,
      coverage: "partial",
      partialOnFailure: true,
      retireWhileFailed: true,
      publisherRouteIds: routeIds,
      noticeBlocks: { block: ".card", emptyTexts: ["No alerts."] },
    });
    const page = (body: string) => new Response(`<html><body>${body}</body></html>`);
    const sources = [publisher("coast", ["C"]), publisher("valley", ["V", "W"])];

    it("keeps the other publisher's notices when one says it has none", async () => {
      const coast = () => page("<p>No alerts.</p>");

      const snapshot = await readBoard(sources, (url) =>
        url.endsWith("/coast") ? coast() : page(`<div class="card"><h2>Late trains</h2></div>`),
      );

      expect(snapshot).toMatchObject({
        freshness: "stale",
        partialRead: true,
        alerts: [{ title: "Late trains", affectedRouteIds: ["V", "W"] }],
      });
    });
  });

  it("reads as failed when the source a supplement adds to fails", async () => {
    const { added, down }: { failure: string; added: AlertSource; down: string } = {
      failure: "the source a supplement adds to fails",
      added: supplement,
      down: "/board",
    };

    const snapshot = await readBoard([gtfsBoard, added], (url) => {
      if (url.endsWith(down)) return new Response(null, { status: 500 });
      return url.endsWith("/board")
        ? new Response(new Uint8Array(encodeFeed(NOW / 1_000, [boardEntity("n1", undefined)])))
        : new Response(rssBoard(""));
    });

    expect(snapshot.freshness).toBe("stale");
    expect(snapshot.partialRead).toBeUndefined();
  });

  describe("an empty standing-alert feed beside an authoritative board", () => {
    const board = (extra: Partial<Extract<AlertSource, { type: "json" }>> = {}): AlertSource => ({
      type: "json",
      parser: "generic-alert-feed",
      url: "https://sample.test/board",
      authoritative: true,
      ...extra,
    });
    const standing: AlertSource = {
      type: "gtfs-rt",
      url: "https://sample.test/standing",
      emptyIsStale: true,
    };
    const read = (sources: AlertSource[], respond: (url: string) => Response) =>
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources,
          fetch: async (input) => respond(String(input)),
          now: () => NOW,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
        }),
      );
    const stale = { headers: { Warning: '110 - "Response is Stale"' } };
    const emptyStub = (init?: ResponseInit) =>
      new Response(new Uint8Array(encodeFeed(NOW / 1_000, [])), init);
    const boardWith = (listed: readonly unknown[], init?: ResponseInit) =>
      new Response(JSON.stringify(listed), init);
    const down = () => new Response(null, { status: 500 });
    const at = (path: string, ok: Response, other: Response) => (url: string) =>
      url.endsWith(path) ? ok : other;

    it.each<[string, readonly unknown[]]>([["lists nothing", []]])(
      "reads live when the board %s",
      async (_, listed) => {
        const snapshot = await read([standing, board()], (url) =>
          url.endsWith("/board") ? boardWith(listed) : emptyStub(),
        );

        expect(snapshot.freshness).toBe("live");
        expect(snapshot.partialRead).toBeUndefined();
        expect(snapshot.emptyBoard).toBeUndefined();
        expect(snapshot.alerts).toHaveLength(listed.length);
      },
    );

    it.each<[string, (url: string) => Response, AlertSource[]]>([
      ["the board fails", at("/board", down(), emptyStub()), [standing, board()]],
      [
        "a proxy serves the board's last good copy",
        at("/board", boardWith([], stale), emptyStub()),
        [standing, board()],
      ],
      [
        "the board drops an entity",
        at(
          "/board",
          new Response(
            JSON.stringify({
              header: { version: "2.0", timestamp: NOW },
              tripUpdates: [],
              vehiclePositions: [],
              alerts: [],
              droppedEntities: 1,
            }),
          ),
          emptyStub(),
        ),
        [standing, board({ parser: "normalized-alert-feed" })],
      ],
      ["the standing feed fails", at("/standing", down(), boardWith([])), [standing, board()]],
      [
        "a proxy serves the standing feed's last good copy",
        at("/standing", emptyStub(stale), boardWith([])),
        [standing, board()],
      ],
      [
        "the board is not declared authoritative",
        at("/board", boardWith([]), emptyStub()),
        [standing, board({ authoritative: undefined })],
      ],
      [
        "another standing feed beside it is down",
        (url) =>
          url.endsWith("/other") ? down() : url.endsWith("/board") ? boardWith([]) : emptyStub(),
        [standing, { ...standing, url: "https://sample.test/other" }, board()],
      ],
      [
        "a second authoritative board fails",
        (url) =>
          url.endsWith("/second") ? down() : url.endsWith("/board") ? boardWith([]) : emptyStub(),
        [standing, board(), board({ url: "https://sample.test/second" })],
      ],
    ])("reads stale when %s", async (_, respond, sources) => {
      const snapshot = await read(sources, respond);

      expect(snapshot.freshness).toBe("stale");
    });
  });

  it.each([200, 204])(
    "treats a zero-byte GTFS-RT body on HTTP %i as a failed read",
    async (status) => {
      const read = (urls: string[]) =>
        fetchAgencyAlerts({
          agencyId: "fictional-transit",
          sources: urls.map((url) => ({ type: "gtfs-rt" as const, url })),
          fetch: async (input) =>
            String(input).endsWith("/blank")
              ? new Response(null, { status })
              : new Response(new Uint8Array(encodeFeed(NOW / 1_000, [])).buffer),
          now: () => NOW,
          timeZone: "UTC",
          hostingTarget: "self-hosted",
        });

      const alone = await Effect.runPromise(Effect.flip(read(["https://example.test/blank"])));
      const beside = await Effect.runPromise(
        read(["https://example.test/blank", "https://example.test/quiet"]),
      );

      expect(alone).toBeInstanceOf(AlertFetchError);
      expect(beside.freshness).toBe("stale");
    },
  );

  it.each([
    {
      label: "daily quota",
      message: "D1_ERROR: account daily rows read limit reached",
      failureClass: "d1-daily-quota",
    },
    {
      label: "query time limit",
      message: "D1_ERROR: exceeded query time limit",
      failureClass: "d1-limit",
    },
    {
      label: "schema failure",
      message: "D1_ERROR: no such table: routes",
      failureClass: "storage-schema",
    },
  ])(
    "logs $label without printing its URL, query, or error text",
    async ({ message, failureClass }) => {
      const secretUrl = "https://alerts.example.test/feed?token=private-alert-token";
      adapterStubs.set("json", () =>
        Effect.fail(
          new AlertFetchError({
            agencyId: "fictional-transit",
            source: secretUrl,
            message: "request failed with private-alert-token",
            cause: new Error(`${message} private-alert-token`),
          }),
        ),
      );
      adapterStubs.set("rss", () =>
        Effect.succeed({
          header: { version: "2.0", timestamp: NOW },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [],
        } satisfies DecodedFeed),
      );
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional-transit",
          sources: [
            { type: "json", url: secretUrl, parser: "generic-alert-feed" },
            { type: "rss", url: "https://alerts.example.test/notices.xml", maxAgeMinutes: 60 },
          ],
          fetch: vi.fn() as unknown as typeof fetch,
          now: () => NOW,
          timeZone: "UTC",
        }),
      );

      expect(snapshot.freshness).toBe("stale");
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("alert source failed"),
        expect.objectContaining({
          agencyId: "fictional-transit",
          sourceType: "json",
          failureClass,
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private-alert-token");
      warn.mockRestore();
    },
  );

  it("does not resolve a base URL secret outside the FEED_ namespace", async () => {
    const source = {
      type: "gtfs-rt",
      url: "https://alerts.example.test/feed",
      baseUrlSecretName: "VAPID_PRIVATE_KEY",
    } satisfies AlertSource;
    const getSecret = vi.fn(() => "private-vapid-value");
    const fetch = vi.fn();

    expect(isAlertSourceActive(source, "self-hosted", getSecret)).toBe(false);
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "fictional-transit",
        sources: [source],
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => NOW,
        timeZone: "UTC",
        hostingTarget: "self-hosted",
        getSecret,
      }),
    );

    expect(snapshot.freshness).toBe("unavailable");
    expect(getSecret).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks a snapshot stale when a successful 200 web response is a GHD challenge page", async () => {
    const bytes = encodeFeed(NOW / 1_000, []);
    const body = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const fetch = vi.fn(async (input: RequestInfo | URL) =>
      input.toString().includes("/drt-web")
        ? new Response(UNKNOWN_GHD_HTML)
        : new Response(body.slice(0)),
    );

    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "drt",
        sources: [
          { type: "gtfs-rt", url: "https://feeds.example.test/drt-rt" },
          {
            type: "web",
            url: "https://feeds.example.test/drt-web",
            parser: "ghd-news-service-advisories",
            maxAgeMinutes: 20_160,
          },
        ],
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => NOW,
        timeZone: "America/Toronto",
        hostingTarget: "cloudflare",
      }),
    );

    expect(snapshot.freshness).toBe("stale");
    expect(snapshot.alerts).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fails with the first rejection when every source rejects", async () => {
    adapterStubs.set("json", () =>
      Effect.fail(
        new AlertFetchError({ agencyId: "ttc", source: "https://mock.test/json", message: "down" }),
      ),
    );
    adapterStubs.set("rss", () =>
      Effect.fail(
        new AlertFetchError({ agencyId: "ttc", source: "https://mock.test/rss", message: "down" }),
      ),
    );

    const error = await Effect.runPromise(
      Effect.flip(
        fetchAgencyAlerts({
          agencyId: "ttc",
          sources: [
            { type: "json", url: "https://mock.test/json", parser: "generic-alert-feed" },
            { type: "rss", url: "https://mock.test/rss", maxAgeMinutes: 60 },
          ],
          fetch: vi.fn() as unknown as typeof fetch,
          now: () => NOW,
          timeZone: "America/Toronto",
        }),
      ),
    );

    expect(error).toBeInstanceOf(AlertFetchError);
    expect(error).toMatchObject({ source: "https://mock.test/json", message: "down" });
  });

  it("serves a mixed agency stale when its slow crawl truncates at the ceiling", async () => {
    // The fast source succeeds but the board is longer than the Cloudflare
    // ceiling: the surviving pages are worth showing, yet the snapshot must
    // stay stale so the evaluator preserves history instead of dispatching a
    // short read as the whole board.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const gtfsStub = vi.fn(() =>
        Effect.succeed({
          header: { version: "2.0", timestamp: NOW },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [{ id: "fast-1", title: "Fast Alert 1", startsAt: NOW, updatedAt: NOW }],
        }),
      );
      adapterStubs.set("gtfs-rt", gtfsStub);
      const indexUrl = "https://example.test/grt-web";
      const card = (name: string, next?: number) => `
        <div class="blogItem"><div class="blogItem-contentContainer">
          <h2><a class="newsTitle" href="https://example.test/news/${name}.aspx">${name}</a></h2>
          <p><strong>Routes affected</strong>: ${name}</p>
        </div></div>${
          next === undefined
            ? ""
            : `<div class="pagination-container"><a href="/grt-web?page=${next}">${next}</a></div>`
        }`;
      const bodies: Record<string, string> = {
        [indexUrl]: card("Route 1", 2),
        [`${indexUrl}?page=2`]: card("Route 2", 3),
        [`${indexUrl}?page=3`]: card("Route 3", 4),
        [`${indexUrl}?page=4`]: card("Route 4", 5),
        [`${indexUrl}?page=5`]: card("Route 5"),
      };
      const fetchedUrls: string[] = [];
      const mockFetch = vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        const body = bodies[url];
        return body === undefined
          ? new Response(null, { status: 404 })
          : new Response(body, { status: 200 });
      });

      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "grt",
          sources: [
            { type: "gtfs-rt", url: "https://example.test/grt-gtfs" },
            {
              type: "web",
              url: indexUrl,
              parser: "ghd-news-service-advisories",
            },
          ],
          fetch: mockFetch as unknown as typeof fetch,
          now: () => NOW,
          timeZone: "America/Toronto",
          hostingTarget: "cloudflare",
        }),
      );

      expect(gtfsStub).toHaveBeenCalledOnce();
      expect(fetchedUrls.filter((url) => url.startsWith(indexUrl))).toEqual([
        indexUrl,
        `${indexUrl}?page=2`,
        `${indexUrl}?page=3`,
      ]);
      expect(snapshot.freshness).toBe("stale");
      expect(snapshot.alerts.map((alert) => alert.id)).toContain("fast-1");
    } finally {
      warn.mockRestore();
    }
  });

  it("spends a single attempt on a slow source on Cloudflare and fails honestly", async () => {
    const mockFetch = vi.fn(async () => new Response("upstream", { status: 500 }));

    const error = await Effect.runPromise(
      Effect.flip(
        fetchAgencyAlerts({
          agencyId: "drt",
          sources: [
            {
              type: "web",
              url: "https://example.test/drt",
              parser: "ghd-news-service-advisories",
            },
          ],
          fetch: mockFetch as unknown as typeof fetch,
          now: () => NOW,
          timeZone: "America/Toronto",
          hostingTarget: "cloudflare",
        }),
      ),
    );

    expect(error).toBeInstanceOf(AlertFetchError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("reuses recent opposite-cadence observations and fetches on a cold or expired cache", async () => {
    const fake = createFakeConditionalCache();
    let now = NOW;
    const urls: string[] = [];
    const sources: AlertSource[] = [
      { type: "json", url: "https://example.test/fast", parser: "generic-alert-feed" },
      { type: "rss", url: "https://example.test/slow", expiryPolicy: "feed-presence" },
    ];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(
        url.endsWith("fast")
          ? JSON.stringify([{ id: "fast", title: "Service suspended" }])
          : "<rss><channel><item><guid>slow</guid><title>Line 2 suspended</title></item></channel></rss>",
      );
    });
    const cycle = (sourceTypes: AlertSource["type"][]) =>
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources,
          fetch: fetchImpl as typeof fetch,
          now: () => now,
          timeZone: "UTC",
          hostingTarget: "cloudflare",
          conditionalCache: fake.cache,
          sourceTypes,
        }),
      );
    const cold = await cycle(["json", "gtfs-rt"]);
    expect(cold.freshness).toBe("live");
    expect([...urls].sort()).toEqual([sources[0]!.url, sources[1]!.url].sort());
    const slow = await cycle(["web", "rss"]);
    expect(slow.freshness).toBe("live");
    expect(slow.alerts.map((alert) => alert.id)).toEqual(["fast", "slow"]);
    expect([...urls].sort()).toEqual([sources[0]!.url, sources[1]!.url, sources[1]!.url].sort());
    now += 60_000;
    const fast = await cycle(["json", "gtfs-rt"]);
    expect(fast.freshness).toBe("live");
    expect(fast.alerts.map((alert) => alert.id)).toEqual(["fast", "slow"]);
    expect([...urls].sort()).toEqual(
      [sources[0]!.url, sources[1]!.url, sources[1]!.url, sources[0]!.url].sort(),
    );
    now += 16 * 60_000 + 1;
    expect((await cycle(["json", "gtfs-rt"])).freshness).toBe("live");
    expect(urls.filter((url) => url.endsWith("slow"))).toHaveLength(3);
  });

  it.each<{ notice: string; source: AlertSource; body: BodyInit }>([
    ...[
      {
        notice: "RSS notice dated ahead",
        dates: "<pubDate>Sat, 05 Feb 2028 00:00:00 GMT</pubDate>",
      },
      {
        notice: "RSS notice with an end already past",
        dates: "<endDate>Mon, 05 Jan 2026 00:00:00 GMT</endDate>",
      },
    ].map(({ notice, dates }) => ({
      notice,
      source: rssBoardSource,
      body: rssBoard(
        `<item><title>Weekend work</title><description>${boardText}</description>${dates}</item>`,
      ),
    })),
  ])(
    "lets one rule rate an advisory-board $notice severe and systemwide now",
    async ({ source, body }) => {
      const snapshot = await readBoard([source], () => new Response(body));

      expect(snapshot.alerts).toEqual([
        expect.objectContaining({ scope: "network", severity: "severe", lifecycle: "active" }),
      ]);
      expect(snapshot.alerts[0]?.startsAt).toBeLessThanOrEqual(NOW);
      expect(snapshot.alerts[0]?.endsAt).toBeUndefined();
      expect(snapshot.alerts[0]?.affectedRouteIds ?? []).toEqual([]);
      expect(snapshot.alerts[0]?.affectedStations ?? []).toEqual([]);
    },
  );

  it.each([
    {
      order: "with an alert of the wrong wire type",
      body: encodeFeed(NOW / 1000, [readableAlert, encodeMessage(2, new Uint8Array([0x28, 0x01]))]),
    },
  ])(
    "reads a feed with a dropped entity $order as partial until it recovers",
    async ({ order, body }) => {
      const fetchFeed = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(new Uint8Array(body), { headers: { ETag: '"a"' } }))
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
        .mockResolvedValueOnce(
          new Response(new Uint8Array(encodeFeed(NOW / 1000, [readableAlert]))),
        );
      const { cache } = createFakeConditionalCache();
      const read = () =>
        Effect.runPromise(
          fetchAgencyAlerts({
            agencyId: "sample",
            sources: [{ type: "gtfs-rt", url: `https://sample.test/dropped/${order}` }],
            fetch: fetchFeed,
            conditionalCache: cache,
            now: () => NOW,
            timeZone: "UTC",
            hostingTarget: "self-hosted",
          }),
        );

      for (const snapshot of [await read(), await read()]) {
        expect(snapshot.freshness).toBe("stale");
        expect(snapshot.partialRead).toBe(true);
        expect(snapshot.partialCoverage).toBeUndefined();
        expect(snapshot.alerts.map((alert) => alert.id)).toEqual(["readable"]);
      }
      const recovered = await read();
      expect(recovered.freshness).toBe("live");
      expect(recovered.partialRead).toBeUndefined();
    },
  );

  it.each([{ includedRouteIds: undefined }])(
    "rejects another operator's selector from a shared JSON alert feed, include=$includedRouteIds",
    async ({ includedRouteIds }) => {
      const body = JSON.stringify({
        header: { gtfs_realtime_version: "2.0", timestamp: NOW / 1000 },
        entity: ["operator-a", "operator-b"].map((agencyId) => ({
          id: agencyId,
          alert: { effect: 1, informed_entity: [{ agency_id: agencyId, route_id: "A" }] },
        })),
      });
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources: [{ type: "gtfs-rt", url: "https://sample.test/shared.json", format: "json" }],
          sourceAgencyIds: ["operator-a"],
          includedRouteIds,
          getSourceAgencyScope: () =>
            Effect.succeed({ routeIds: new Set(["A"]), stopIds: new Set<string>() }),
          fetch: vi.fn(async () => new Response(body)),
          now: () => NOW,
          timeZone: "UTC",
          hostingTarget: "self-hosted",
        }),
      );
      expect(snapshot.alerts.map((alert) => alert.id)).toEqual(["operator-a"]);
    },
  );

  it("fails honestly when baseUrlSecretName contains a malformed URL", async () => {
    const sources: AlertSource[] = [
      {
        type: "gtfs-rt",
        url: "https://alerts.example.com/yrt.pb",
        baseUrlSecretName: "FEED_ALERT_PROXY_BASE_URL",
      },
    ];

    const error = await Effect.runPromise(
      Effect.flip(
        fetchAgencyAlerts({
          agencyId: "yrt",
          sources,
          fetch: vi.fn() as unknown as typeof fetch,
          now: () => NOW,
          timeZone: "America/Toronto",
          getSecret: (name) =>
            name === "FEED_ALERT_PROXY_BASE_URL" ? "ht!tp://malformed-url" : undefined,
        }),
      ),
    );

    expect(error.message).toContain("Invalid base URL secret FEED_ALERT_PROXY_BASE_URL");
    expect(JSON.stringify(error)).not.toContain("ht!tp://malformed-url");
  });
});

it("discovers new holiday details and reports failed article reads honestly: false", async () => {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "../fixtures/ghd-news/linked-article.json"), "utf8"),
  );
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
    String(input).endsWith("/holiday")
      ? new Response(fixture.article, {
          status: 200,
        })
      : new Response(fixture.board),
  );
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "web",
          parser: "ghd-news-service-advisories",
          url: "https://sample.test/board",
          maxAgeMinutes: 1440,
        },
      ],
      fetch,
      now: () => Date.parse("2026-10-12T16:00:00Z"),
      hostingTarget: "cloudflare",
      timeZone: "America/Toronto",
      manifest: {
        alertInterpretation: {
          lineIds: ["A", "B"],
          routeNames: { A: ["no City Transit service"], B: ["no City Transit service"] },
          rules: [
            {
              match: { textIncludes: ["no City Transit service"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
    }),
  );
  expect(snapshot.freshness).toBe("live");
  expect(
    snapshot.alerts
      .filter((a) => a.severity === "severe")
      .map(({ affectedLineIds, startsAt, endsAt }) => ({ affectedLineIds, startsAt, endsAt })),
  ).toEqual([{ affectedLineIds: ["A", "B"], startsAt: fixture.startsAt, endsAt: fixture.endsAt }]);
  expect(fetch.mock.calls.map(([url]) => String(url))).toContain("https://sample.test/holiday");
});

it("gives an RSS source its own request deadline", async () => {
  const read = fetchAgencyAlerts({
    agencyId: "sample",
    sources: [
      { type: "rss", url: "https://example.com/feed", maxAgeMinutes: 60, requestTimeoutMs: 20 },
    ],
    fetch: ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch,
    now: () => Date.now(),
    timeZone: "UTC",
    hostingTarget: "cloudflare",
  });
  await expect(Effect.runPromise(read)).rejects.toThrow("Timed out after 20ms");
});
