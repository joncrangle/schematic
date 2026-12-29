vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { describe, afterEach, expect, it, vi } from "vitest";
import {
  dangerouslyRegisterProvider,
  dangerouslyResetProviders,
} from "../../src/agencies/registry";
import {
  deriveAgencySeedConfig,
  fetchFeedArchive,
  FeedFetchError,
  escapeSqlValue,
  type GtfsFeedSource,
  seedAgencySqlite,
} from "../../scripts/lib/gtfs-seeder-core";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { replaceStationIndexInSchematic, runSeeder } from "../../scripts/seed";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { gtfsZip, topologyArchive } from "../helpers/gtfsArchive";
import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { GTFS_MAX_ARCHIVE_BYTES } from "~/infrastructure/gtfs/archive";

describe("GTFS Seeder Core & Configurations", () => {
  it("bounds the explicit archive download before consuming an oversized body", async () => {
    const pull = vi.fn((controller) => controller.close());
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(body, {
            headers: { "content-length": String(GTFS_MAX_ARCHIVE_BYTES + 1) },
          }),
      ),
    );
    vi.stubEnv("DATA_DIR", "/nonexistent-gtfs-limit-test");
    try {
      await expect(
        fetchFeedArchive(
          { url: "https://example.test/gtfs.zip", cacheFileName: "fixture.zip" },
          "sample",
          "https://example.test/explicit.zip",
        ),
      ).rejects.toThrow(/archive.*limit/i);
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("writes the station index as the repository formatter lays it out", () => {
    // Exactly 100 columns: it fits as the last property and breaks once a comma follows it.
    const platformIds = [...Array.from({ length: 10 }, (_, index) => `p${index}0`), "p1000"];
    const inline = `[${platformIds.map((id) => `"${id}"`).join(", ")}]`;
    const updated = replaceStationIndexInSchematic('{\n  "stationIndex": []\n}\n', [
      { id: "a", name: "A", lat: 1, lon: 2, lines: ["L"], platformIds },
      { id: "b", name: "B", lat: 1, lon: 2, lines: [], platformIds, departureRouteIds: ["R"] },
    ]);

    expect(updated).toBe(`{
  "stationIndex": [
    {
      "id": "a",
      "name": "A",
      "lat": 1,
      "lon": 2,
      "lines": ["L"],
      "platformIds": ${inline}
    },
    {
      "id": "b",
      "name": "B",
      "lat": 1,
      "lon": 2,
      "lines": [],
      "platformIds": [
${platformIds.map((id) => `        "${id}"`).join(",\n")}
      ],
      "departureRouteIds": ["R"]
    }
  ]
}
`);
  });

  describe("SQL generation helpers", () => {
    it("escapes SQL values securely", () => {
      expect(escapeSqlValue("King St 'West'")).toBe("'King St ''West'''");
      expect(escapeSqlValue(null)).toBe("NULL");
      expect(escapeSqlValue(undefined)).toBe("NULL");
      expect(escapeSqlValue(42)).toBe("42");
      expect(escapeSqlValue(true)).toBe("1");
      expect(escapeSqlValue(false)).toBe("0");
    });
  });

  describe("unavailable feeds", () => {
    const feed: GtfsFeedSource = {
      name: "Sample",
      url: "https://example.test/gtfs.zip",
      cacheFileName: "sample-gtfs.zip",
    };

    /** The two shapes an outage takes: a rejected request or a non-OK status. */
    const outages = [
      { name: "network failure", download: () => Promise.reject(new TypeError("fetch failed")) },
      {
        name: "non-OK response",
        download: () =>
          Promise.resolve(new Response("unavailable", { status: 503, statusText: "Unavailable" })),
      },
    ];

    /** The freshness HEAD reports a newer archive, so the seeder commits to a GET. */
    function stubDownload(download: () => Promise<Response>) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: unknown, init?: RequestInit) =>
          (init?.method ?? "GET").toUpperCase() === "HEAD"
            ? new Response(null, { status: 200, headers: { "content-length": "999999" } })
            : download(),
        ),
      );
    }

    function captureWarnings(): string[] {
      const warnings: string[] = [];
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      });
      vi.spyOn(console, "log").mockImplementation(() => {});
      return warnings;
    }

    /** A throwaway DATA_DIR so no test reads or writes the real cache. */
    function useTempDataDir(label: string): string {
      const dataDir = mkdtempSync(join(tmpdir(), `seed-${label}-`));
      vi.stubEnv("DATA_DIR", dataDir);
      return dataDir;
    }

    afterEach(() => {
      dangerouslyResetProviders();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it.each(outages)("reports an uncached feed as skipped after a $name", async ({ download }) => {
      const dataDir = useTempDataDir("uncached");
      const warnings = captureWarnings();
      stubDownload(download);

      try {
        await expect(fetchFeedArchive(feed, "sample")).rejects.toBeInstanceOf(FeedFetchError);
        expect(warnings.join("\n")).toContain(`${feed.cacheFileName} download failed`);
        expect(existsSync(join(dataDir, feed.cacheFileName))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    const wholeArchive = new Uint8Array(topologyArchive());
    const cutShort = () => new Response(wholeArchive.slice(0, -30));

    it("asks again for an archive that was cut short", async () => {
      const dataDir = useTempDataDir("cut-short");
      captureWarnings();
      const answers = [cutShort(), new Response(wholeArchive.slice())];
      stubDownload(async () => answers.shift()!);

      try {
        const archive = await fetchFeedArchive(feed, "sample");
        expect(archive.equals(wholeArchive)).toBe(true);
        expect(readFileSync(join(dataDir, feed.cacheFileName)).equals(wholeArchive)).toBe(true);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("keeps the last good archive when every download is cut short", async () => {
      const dataDir = useTempDataDir("always-cut-short");
      const warnings = captureWarnings();
      writeFileSync(join(dataDir, feed.cacheFileName), wholeArchive);
      stubDownload(async () => cutShort());

      try {
        const archive = await fetchFeedArchive(feed, "sample");
        expect(archive.equals(wholeArchive)).toBe(true);
        expect(readFileSync(join(dataDir, feed.cacheFileName)).equals(wholeArchive)).toBe(true);
        expect(warnings.join("\n")).toContain("seeding from the cached");
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("preserves metadata for concurrently downloaded feeds", async () => {
      const dataDir = useTempDataDir("concurrent-meta");
      const feeds = [
        { url: "https://example.test/first.zip", cacheFileName: "first.zip" },
        { url: "https://example.test/second.zip", cacheFileName: "second.zip" },
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          expect(init?.method ?? "GET").toBe("GET");
          const first = String(input).includes("first");
          return new Response(new Uint8Array(topologyArchive()), {
            headers: { etag: first ? '"first-etag"' : '"second-etag"' },
          });
        }),
      );

      await Promise.all(feeds.map((feed) => fetchFeedArchive(feed, "sample")));

      expect(
        JSON.parse(readFileSync(join(dataDir, ".gtfs-cache-meta.json"), "utf8")),
      ).toMatchObject({
        "first.zip": { etag: '"first-etag"' },
        "second.zip": { etag: '"second-etag"' },
      });
    });

    function registerFictionalMultiFeedAgency() {
      const provider = makeTestProvider({
        id: "fictional-multi-feed",
        name: "Fictional Multi-feed Transit",
        staticTopology: {
          source: "seed",
          feeds: [
            {
              name: "Bus feed",
              url: "https://example.test/bus.zip",
              cacheFileName: "fictional-bus.zip",
            },
            {
              name: "Rail feed",
              url: "https://example.test/rail.zip",
              cacheFileName: "fictional-rail.zip",
            },
          ],
        },
      });
      dangerouslyRegisterProvider(provider);
      return deriveAgencySeedConfig(provider);
    }

    function registerFictionalSingleFeedAgency() {
      const provider = makeTestProvider({
        id: "fictional-single-feed",
        name: "Fictional Local Transit",
        staticTopology: {
          source: "seed",
          feeds: [
            {
              name: "Local feed",
              url: "https://example.test/local.zip",
              cacheFileName: "fictional-local.zip",
            },
          ],
        },
      });
      dangerouslyRegisterProvider(provider);
      return deriveAgencySeedConfig(provider);
    }

    it("skips an agency with an empty required GTFS file before seeding other agencies", async () => {
      const incomplete = registerFictionalMultiFeedAgency();
      const healthy = registerFictionalSingleFeedAgency();
      const warnings = captureWarnings();
      const emptyStopTimes = Buffer.from(
        gtfsZip({
          "routes.txt": "route_id,route_type\nr,3\n",
          "trips.txt": "route_id,trip_id\nr,t\n",
          "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nP,Main,43,-79\n",
          "stop_times.txt": "",
        }),
      );
      const complete = Buffer.from(topologyArchive());
      const committed: string[] = [];
      const compileInterchangesStep = vi.fn();
      const result = await runSeeder({
        agencies: [incomplete.id, healthy.id],
        dbTarget: "sqlite",
        fetchArchives: async (config) => ({
          buffers: config.id === incomplete.id ? [complete, emptyStopTimes] : [complete],
          failures: [],
        }),
        seedAgency: async (config, buffers) => {
          await projectGtfsTopology(buffers, config);
          committed.push(config.id);
          return undefined;
        },
        compileInterchangesStep,
      });
      expect(result.skippedAgencyIds).toEqual([incomplete.id]);
      expect(result.seededAgencyIds).toEqual([healthy.id]);
      expect(committed).toEqual([healthy.id]);
      expect(warnings.join("\n")).toContain("stop_times.txt is empty");
      expect(compileInterchangesStep).toHaveBeenCalledWith(
        new Map(),
        [incomplete.id, healthy.id],
        [healthy.id],
      );
    });

    it("rejects a multi-feed SQLite sync before creating its database when archives are missing", async () => {
      const config = registerFictionalMultiFeedAgency();
      const dataDir = useTempDataDir("sync-count-guard");
      const dbPath = join(dataDir, "nested", "transit.db");

      try {
        await expect(
          seedAgencySqlite(config, [Buffer.from("bus archive")], dbPath),
        ).rejects.toThrow(/archive count.*1.*2|2.*declared feeds/i);
        expect(existsSync(join(dataDir, "nested"))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
  describe("feed archive cache freshness", () => {
    const feed: GtfsFeedSource = {
      name: "Sample feed",
      url: "https://example.test/gtfs.zip",
      cacheFileName: "sample-gtfs.zip",
    };
    const cachedArchive = Buffer.from("PK-cached-fictional-feed");
    const downloadedArchive = Buffer.from("PK-downloaded-fictional-feed");
    const dataDirs: string[] = [];

    function createDataDir(label: string): string {
      const dataDir = mkdtempSync(join(tmpdir(), `seed-${label}-`));
      dataDirs.push(dataDir);
      vi.stubEnv("DATA_DIR", dataDir);
      return dataDir;
    }

    function createCache(metadata: Record<string, unknown> = {}): string {
      const dataDir = createDataDir("freshness");
      writeFileSync(join(dataDir, feed.cacheFileName), cachedArchive);
      writeFileSync(
        join(dataDir, ".gtfs-cache-meta.json"),
        JSON.stringify({ [feed.cacheFileName]: metadata }),
      );
      return dataDir;
    }

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
    });

    it.each([
      {
        name: "a 304 response",
        metadata: { etag: '"v1"' },
        head: () => new Response(null, { status: 304 }),
        expected: cachedArchive,
        expectedGetRequests: 0,
      },
      {
        name: "a matching Last-Modified value and content length",
        metadata: { lastModified: "Wed, 15 Jan 2025 12:00:00 GMT" },
        head: () =>
          new Response(null, {
            headers: {
              "last-modified": "Wed, 15 Jan 2025 12:00:00 GMT",
              "content-length": String(cachedArchive.length),
            },
          }),
        expected: cachedArchive,
        expectedGetRequests: 0,
      },
    ])(
      "chooses the cache or download for $name and requests GET the expected number of times",
      async ({ metadata, head, expected, expectedGetRequests }) => {
        createCache(metadata);
        const methods: string[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            const method = (init?.method ?? "GET").toUpperCase();
            methods.push(method);
            return method === "HEAD" ? await head() : new Response(downloadedArchive);
          }),
        );

        expect(await fetchFeedArchive(feed, "fictional-cache-case")).toEqual(expected);
        expect(methods.filter((method) => method === "HEAD")).toHaveLength(1);
        expect(methods.filter((method) => method === "GET")).toHaveLength(expectedGetRequests);
      },
    );

    it("rejects an explicit example.test URL when the response is not OK", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unavailable", { status: 503, statusText: "Unavailable" })),
      );

      await expect(
        fetchFeedArchive(feed, "fictional-explicit-url", "https://example.test/override.zip"),
      ).rejects.toThrow("Failed to download GTFS feed: 503 Unavailable");
      expect(fetch).toHaveBeenCalledWith("https://example.test/override.zip", {
        headers: { Accept: "*/*" },
      });
    });

    it("rejects a missing explicit local path without fetching", async () => {
      const dataDir = createDataDir("missing-local");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        fetchFeedArchive(feed, "fictional-local-path", join(dataDir, "missing.zip")),
      ).rejects.toThrow(/ZIP file not found/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
