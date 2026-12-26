import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InterchangeHub } from "~/domain/map/Interchange";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import type { SeedRow, SeedSyncStore } from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { applyStationData } from "../../scripts/apply-station-data";
import { deriveAgencySeedConfig } from "../../scripts/lib/gtfs-seeder-core";
import {
  createStationDataRefresher,
  mergeInterchangeChanges,
  PLAN_FILE,
  readStationDataPlan,
  STATION_DATA_CATALOG,
  STATION_DATA_MAX_WRITES,
  type StationDataStore,
} from "../../scripts/lib/station-data-refresh";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});

const hub = (id: string, stops: Record<string, readonly string[]>): InterchangeHub => ({
  id,
  endpoints: Object.entries(stops).map(([agencyId, feedStopIds]) => ({
    agencyId,
    stationName: `${agencyId} ${id}`,
    feedStopIds,
  })),
});

describe("mergeInterchangeChanges", () => {
  it("applies the feed's endpoint changes and keeps other agencies' committed endpoints", () => {
    const committed = [hub("central", { rail: ["r1"], bus: ["b1"] })];
    // Both compiles read the rail peer as it is today, not as it was committed.
    const before = [hub("central", { rail: ["r1", "r2"], bus: ["b1"] })];
    const after = [hub("central", { rail: ["r1", "r2"], bus: ["b1", "b2"] })];

    expect(mergeInterchangeChanges(committed, before, after)).toEqual([
      hub("central", { rail: ["r1"], bus: ["b1", "b2"] }),
    ]);
  });

  it("adds hubs the feed creates, drops hubs it removes, and ignores peer-only hubs", () => {
    const kept = hub("kept", { rail: ["r1"], bus: ["b1"] });
    const peerOnly = hub("peer-only", { rail: ["r9"], bus: ["b9"] });
    const created = hub("created", { rail: ["r3"], bus: ["b3"] });

    expect(
      mergeInterchangeChanges(
        [kept, hub("removed", { rail: ["r2"], bus: ["b2"] })],
        [kept, hub("removed", { rail: ["r2"], bus: ["b2"] }), peerOnly],
        [kept, created, peerOnly],
      ),
    ).toEqual([kept, created]);
  });
});

const START = "20261220";
const archive = gtfsZip({
  "routes.txt": "route_id,route_short_name,route_type\nR,1,3\n",
  "trips.txt": "route_id,service_id,trip_id,direction_id\nR,S,T,0\n",
  "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nP,Platform,43,-79\n",
  "stop_times.txt":
    "trip_id,stop_id,stop_sequence,arrival_time,departure_time\nT,P,1,08:00:00,08:00:00\n",
  "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS,1,1,1,1,1,1,1,${START},20270102\n`,
});
const provider = makeTestProvider({
  id: "feed-applied",
  timezone: "America/Toronto",
  staticTopology: {
    source: "nextbus",
    agencySlug: "feed-applied",
    feeds: [{ name: "Feed", url: "https://example.test/feed.zip", cacheFileName: "feed.zip" }],
  },
});
const config = deriveAgencySeedConfig(provider);

describe("createStationDataRefresher", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "station-data-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const commit = (feedHash: string, lastServiceDate = "20261219") => {
    mkdirSync(join(root, "src/generated"), { recursive: true });
    writeFileSync(
      join(root, STATION_DATA_CATALOG),
      JSON.stringify({ agencies: { "feed-applied": { feedHash, lastServiceDate } } }),
    );
  };
  type Options = Partial<Parameters<typeof createStationDataRefresher>[0]>;
  const refresherFor = (store: Partial<StationDataStore> = {}, options: Options = {}) =>
    createStationDataRefresher({
      root,
      workDir: join(root, "work"),
      store: () =>
        ({
          hasTopology: async () => true,
          readMeta: async () => ({ feedHash: "applied", tableHashes: {} }),
          readTable: async () => [],
          ...store,
        }) as StationDataStore,
      // Unit tests have no bun:sqlite; D1 receives the projection's rows.
      project: async (_config, _archives, _path, topology) =>
        Object.entries(topology).map(([table, rows]) => ({
          table,
          rows: (rows as SeedRow[]).map((row) => ({ ...row, agency_id: config.id })),
        })),
      ...options,
    });
  const prepare = async (
    now: string,
    store: Partial<StationDataStore> = {},
    refresher = refresherFor(store),
    target = provider,
  ) => {
    const archives = [Buffer.from(archive)];
    return refresher.prepare({
      provider: target,
      config,
      archives,
      topology: await projectGtfsTopology(archives, config),
      sourceHash: await hashGtfsArchives(archives, config),
      now: Date.parse(now),
    });
  };

  it("leaves a feed alone once main and D1 both record it", async () => {
    const sourceHash = await hashGtfsArchives([archive], config);
    commit(sourceHash);
    const decision = await prepare("2026-12-21T12:00:00Z", {
      readMeta: async () => ({ feedHash: sourceHash, tableHashes: {} }),
    });

    expect(decision.status).toBe("current");
  });

  it("adds service days to a settled agency through D1 alone, a few agencies a run", async () => {
    const applied = await sourceHash();
    commit(applied, "20270102");
    const store = {
      readMeta: async () => ({ feedHash: applied, tableHashes: {} }),
      readServiceDayAgencies: async () => new Set<string>(),
    };
    const refresher = refresherFor(store, { maxFirstRuns: 1 });
    // Even before the feed's first service day, which D1 already follows.
    const decision = await prepare("2026-12-19T12:00:00Z", store, refresher);

    if (decision.status !== "apply") throw new Error(decision.status);
    expect(await decision.apply()).toBe(false);
    decision.record();
    expect(readStationDataPlan(join(root, "work"))).toHaveLength(1);
    expect((await prepare("2026-12-19T12:00:00Z", store, refresher)).status).toBe("current");

    const stored = {
      ...store,
      readServiceDayAgencies: async () => new Set(["feed-applied"]),
    };
    expect((await prepare("2026-12-19T12:00:00Z", stored)).status).toBe("current");
    // A failed read must not hold the agency back.
    const unread = { ...store, readServiceDayAgencies: () => Promise.reject(new Error("busy")) };
    expect((await prepare("2026-12-19T12:00:00Z", unread)).status).toBe("current");
  });

  it("decides a new feed on the night before, by the service day's 03:00 cutoff", async () => {
    commit("applied");
    const decision = await prepare("2026-12-20T07:30:00Z");

    expect(decision).toMatchObject({
      status: "pending",
      effective: "2026-12-20",
      lastServiceDate: "20261219",
    });
  });

  it("raises a D1 that lags main even while the next feed is pending", async () => {
    commit("committed");

    await expect(prepare("2026-12-19T12:00:00Z")).rejects.toThrow(
      /D1 is not on the committed feed/,
    );
  });

  it("defers a feed in effect that does not fit the run's remaining D1 writes", async () => {
    commit("applied", "20270131");
    const refresher = refresherFor({ estimateWrites: () => 600 }, { maxWrites: 1_000 });

    expect((await prepare("2026-12-21T12:00:00Z", {}, refresher)).status).toBe("apply");
    expect(await prepare("2026-12-21T12:00:00Z", {}, refresher)).toMatchObject({
      status: "deferred",
      reason: expect.stringContaining("remaining 400"),
    });
  });

  it("holds back a write no nightly run can take, pointing to a manual seed", async () => {
    commit("applied");

    await expect(
      prepare("2026-12-21T12:00:00Z", { estimateWrites: () => STATION_DATA_MAX_WRITES + 1 }),
    ).rejects.toThrow(/per-run ceiling.*--agency=feed-applied --db=remote/);
  });

  const catalogEntry = () =>
    JSON.parse(readFileSync(join(root, STATION_DATA_CATALOG), "utf8")).agencies["feed-applied"];
  const sourceHash = () => hashGtfsArchives([archive], config);

  it("spreads first regenerations of feeds D1 already holds over several runs", async () => {
    const applied = await sourceHash();
    const store = { readMeta: async () => ({ feedHash: applied, tableHashes: {} }) };
    const refresher = refresherFor(store, { maxFirstRuns: 1 });

    expect((await prepare("2026-12-21T12:00:00Z", store, refresher)).status).toBe("apply");
    expect((await prepare("2026-12-21T12:00:00Z", store, refresher)).status).toBe("current");
  });

  it("admits writes past the Free allowance only under a higher daily cap", async () => {
    commit("applied", "20270131");
    const estimate = { estimateWrites: () => 60_000 };
    const usage = { dailyWrites: async () => 120_000, maxWrites: 200_000 };

    expect((await prepare("2026-12-21T12:00:00Z", {}, refresherFor(estimate, usage))).status).toBe(
      "deferred",
    );
    commit("applied", "20270131");
    expect(
      (
        await prepare(
          "2026-12-21T12:00:00Z",
          {},
          refresherFor(estimate, { ...usage, dailyCap: 1_000_000 }),
        )
      ).status,
    ).toBe("apply");
    commit("applied", "20270131");
    expect(
      await prepare(
        "2026-12-21T12:00:00Z",
        {},
        refresherFor(estimate, { ...usage, dailyCap: 180_000 }),
      ),
    ).toMatchObject({ status: "deferred", reason: expect.stringContaining("remaining 50000") });
  });

  it("queues an agency a run did not reach for the next run", () => {
    commit("applied");
    const refresher = refresherFor();

    refresher.notReached?.("feed-applied", Date.parse("2026-12-21T05:00:00Z"));

    expect(catalogEntry().waiting).toEqual({ feedHash: "", since: "2026-12-21", runs: 0 });
    expect(refresher.due?.(provider, Date.parse("2026-12-21T08:00:00Z"))).toBe("waiting");
  });

  it("reads applied feed hashes once a failed read is retried", async () => {
    const failures = 1;

    commit("applied");
    let calls = 0;
    const readFeedHashes = vi.fn(async () => {
      if (calls++ < failures) throw new RemoteCommandError({ message: "raw", reason: "busy" });
      return new Map([["feed-applied", "applied"]]);
    });
    const readMeta = vi.fn(async () => ({ feedHash: "applied", tableHashes: {} }));
    const refresher = refresherFor({ readFeedHashes, readMeta });

    await prepare("2026-12-21T12:00:00Z", { readFeedHashes, readMeta }, refresher);
    await prepare("2026-12-21T12:00:00Z", { readFeedHashes, readMeta }, refresher);

    expect(readFeedHashes).toHaveBeenCalledTimes(Math.min(failures + 1, 2));
    // planSeedWrite reads the stored meta once per agency either way.
    expect(readMeta.mock.calls.length).toBe(2);
  });

  it("records a pending feed so a morning run applies it once its service day begins", async () => {
    commit("applied");
    const refresher = refresherFor();
    await prepare("2026-12-20T07:30:00Z", {}, refresher);

    const catalog = JSON.parse(readFileSync(join(root, STATION_DATA_CATALOG), "utf8"));
    expect(catalog.agencies["feed-applied"]).toMatchObject({
      feedHash: "applied",
      pending: { effective: START },
    });
    expect(refresher.due?.(provider, Date.parse("2026-12-20T07:30:00Z"))).toBe(false);
    expect(refresher.due?.(provider, Date.parse("2026-12-20T08:30:00Z"))).toBe("pending");
  });

  it("queues only the D1 write when main already holds the feed", async () => {
    commit(await sourceHash(), "20270102");
    const before = catalogEntry();
    const refresher = refresherFor({ estimateWrites: () => 5 });

    const decision = await prepare("2026-12-21T12:00:00Z", {}, refresher);

    if (decision.status !== "apply") throw new Error(decision.status);
    expect(await decision.apply()).toBe(false);
    decision.record();
    expect(catalogEntry()).toEqual(before);
    expect(readStationDataPlan(join(root, "work"))).toMatchObject([
      { agencyId: "feed-applied", estimatedWrites: 5 },
    ]);
  });

  it("finds a D1 behind main, and feeds republished since the nightly run", async () => {
    const morning = "2026-12-21T07:00:00Z";
    const dueAt = async (now: string, applied: string, server: typeof fetch) => {
      commit("committed");
      const refresher = refresherFor(
        { readFeedHashes: async () => new Map([["feed-applied", applied]]) },
        { fetch: server },
      );
      await refresher.findDue?.([provider], Date.parse(now));
      return refresher.due?.(provider, Date.parse(now));
    };
    const dated = (date?: string) =>
      vi.fn(async (_url: unknown, init?: RequestInit) =>
        // BC Transit's servers refuse HEAD.
        init?.method === "HEAD"
          ? new Response(null, { status: 405 })
          : new Response("zip", date ? { headers: { "last-modified": date } } : {}),
      ) as unknown as typeof fetch;
    const republished = "Mon, 21 Dec 2026 06:00:10 GMT";

    expect(await dueAt(morning, "older", dated())).toBe("behind");
    expect(await dueAt(morning, "committed", dated(republished))).toBe("republished");
    expect(await dueAt(morning, "committed", dated("Mon, 21 Dec 2026 03:01:07 GMT"))).toBe(false);
    expect(await dueAt(morning, "committed", dated())).toBe(false);
    expect(await dueAt("2026-12-21T10:00:00Z", "committed", dated())).toBe("republished");
  });

  it("leaves a republished feed that changes no rows, or is not yet in effect, to the nightly run", async () => {
    commit("applied");
    const before = catalogEntry();
    const morning = async (now: string, store: Partial<StationDataStore> = {}) => {
      const archives = [Buffer.from(archive)];
      return refresherFor(store).prepare({
        provider,
        config,
        archives,
        topology: await projectGtfsTopology(archives, config),
        sourceHash: await sourceHash(),
        now: Date.parse(now),
        republished: true,
      });
    };
    const topology = await projectGtfsTopology([Buffer.from(archive)], config);
    const stored = async (table: string) =>
      ((topology as unknown as Record<string, SeedRow[]>)[table] ?? []).map((row) => ({
        ...row,
        agency_id: config.id,
      }));

    expect((await morning("2026-12-19T12:00:00Z")).status).toBe("pending");
    expect((await morning("2026-12-21T12:00:00Z", { readTable: stored })).status).toBe("current");
    expect(catalogEntry()).toEqual(before);
    expect((await morning("2026-12-21T12:00:00Z")).status).toBe("apply");
  });

  it("refuses to bootstrap an agency D1 has never stored", async () => {
    await expect(
      prepare("2026-12-21T12:00:00Z", {
        readMeta: async () => null,
        hasTopology: async () => false,
      }),
    ).rejects.toThrow(/seed this agency manually/);
  });
});

describe("applyStationData", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "station-plan-"));
  });
  afterEach(() => rmSync(workDir, { recursive: true, force: true }));

  const rows: Record<string, SeedRow[]> = {
    routes: [{ agency_id: "feed-applied", id: "R", short_name: "1", route_type: 3 }],
    stops: [
      {
        agency_id: "feed-applied",
        id: "P",
        name: "Platform",
        lat: 43,
        lon: -79,
        routes_json: '["R"]',
      },
    ],
    route_shapes: [],
    route_stops: [],
    stop_routes: [{ agency_id: "feed-applied", route_id: "R", stop_id: "P" }],
  };
  const plan = (...agencyIds: string[]) =>
    writeFileSync(
      join(workDir, PLAN_FILE),
      agencyIds
        .map((agencyId) =>
          JSON.stringify({
            agencyId,
            feedHash: "next",
            sqlitePath: "unused",
            files: [agencyId],
            estimatedWrites: 12,
          }),
        )
        .join("\n"),
    );
  const run = (
    store: SeedSyncStore,
    committed: (files: readonly string[]) => boolean,
    live = true,
  ) => {
    const log = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const caps: number[] = [];
    return applyStationData({
      root: workDir,
      workDir,
      store: (maxWrites) => (caps.push(maxWrites), store),
      committed,
      live: () => live,
      readTables: () =>
        Object.entries(rows).map(([table, tableRows]) => ({ table, rows: tableRows })),
      log,
    }).then((status) => ({ status, log, caps }));
  };
  const store = (): SeedSyncStore => ({
    hasTopology: async () => true,
    readLastSync: async () => null,
    recordSync: async () => {},
    readMeta: async () => null,
    readTable: async () => [],
    commit: vi.fn(async () => {}),
  });

  it("writes D1 only for agencies whose regenerated files are committed", async () => {
    plan("feed-applied", "unpublished");
    const target = store();
    const { status, log, caps } = await run(target, ([file]) => file === "feed-applied");

    expect(status).toBe(0);
    // A write larger than the run admitted is refused.
    expect(caps).toEqual([12]);
    const [statements] = vi.mocked(target.commit).mock.calls[0]!;
    expect(statements.map((statement) => statement.values[0])).toEqual(
      expect.arrayContaining(["feed-applied"]),
    );
    expect(
      statements.find((statement) => statement.sql.includes("seed_topology_meta"))?.values,
    ).toEqual(["feed-applied", "next", expect.any(String)]);
    expect(vi.mocked(target.commit)).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("[station-data:unpublished]"));
  });

  it("waits for production to run HEAD, as after a skipped deploy", async () => {
    plan("feed-applied");
    const target = store();
    const { status, log } = await run(target, () => true, false);

    expect(status).toBe(1);
    expect(target.commit).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("Production does not run HEAD"));
  });

  it("retries a failed Wrangler write", async () => {
    plan("feed-applied");
    const target = store();
    vi.mocked(target.commit).mockRejectedValueOnce(
      new RemoteCommandError({ message: "raw", reason: "Wrangler exit 1: busy" }),
    );
    const { status } = await run(target, () => true);

    expect(status).toBe(0);
    expect(target.commit).toHaveBeenCalledTimes(2);
  });

  it("fails without printing raw Wrangler output", async () => {
    plan("feed-applied");
    const target = store();
    vi.mocked(target.commit).mockRejectedValue(
      new RemoteCommandError({ message: "token=secret-value", reason: "Wrangler exit 1: denied" }),
    );
    const { status, log } = await run(target, () => true);

    expect(status).toBe(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("Wrangler exit 1: denied"));
    expect(JSON.stringify([log.error.mock.calls, log.warn.mock.calls])).not.toContain(
      "secret-value",
    );
  });
});
