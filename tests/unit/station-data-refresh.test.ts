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
  STATION_DATA_CATALOG,
  STATION_DATA_FALLBACK_WRITES,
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

  it("tells apart two endpoints of one agency by station rather than position", () => {
    const stop = (agencyId: string, stationName: string, feedStopIds: string[]) => ({
      agencyId,
      stationName,
      feedStopIds,
    });
    const shaped = (...endpoints: ReturnType<typeof stop>[]): InterchangeHub => ({
      id: "loop",
      endpoints,
    });
    // The feed drops the north kerb; the south kerb keeps its committed stops.
    const committed = shaped(
      stop("rail", "Loop", ["r1"]),
      stop("bus", "North", ["n1"]),
      stop("bus", "South", ["s1"]),
    );
    const before = shaped(
      stop("rail", "Loop", ["r1", "r2"]),
      stop("bus", "North", ["n1"]),
      stop("bus", "South", ["s1", "s2"]),
    );
    const after = shaped(stop("rail", "Loop", ["r1", "r2"]), stop("bus", "South", ["s1", "s2"]));

    expect(mergeInterchangeChanges([committed], [before], [after])).toEqual([
      shaped(stop("rail", "Loop", ["r1"]), stop("bus", "South", ["s1"])),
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

  it.each([
    ["the night before, by the service day's 03:00 cutoff", "2026-12-20T07:30:00Z", "pending"],
    ["its first service day", "2026-12-20T08:30:00Z", "apply"],
  ])("decides a new feed on %s", async (_case, now, status) => {
    commit("applied");
    const decision = await prepare(now);

    expect(decision).toMatchObject(
      status === "pending"
        ? { status, effective: "2026-12-20", lastServiceDate: "20261219" }
        : { status },
    );
  });

  it("raises a D1 that lags main even while the next feed is pending", async () => {
    commit("committed");

    await expect(prepare("2026-12-19T12:00:00Z")).rejects.toThrow(
      /D1 is not on the committed feed/,
    );
  });

  it("refuses to bootstrap an agency D1 has never stored", async () => {
    await expect(
      prepare("2026-12-21T12:00:00Z", {
        readMeta: async () => null,
        hasTopology: async () => false,
      }),
    ).rejects.toThrow(/seed this agency manually/);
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

  it("records a deferred feed for the next run, then raises it when that run defers it too", async () => {
    commit("applied", "20270131");
    const run = () => refresherFor({ estimateWrites: () => 600 }, { maxWrites: 100 });

    const first = run();
    expect(await prepare("2026-12-21T12:00:00Z", {}, first)).toMatchObject({
      status: "deferred",
      lastServiceDate: "20270131",
    });
    expect(catalogEntry().waiting).toEqual({
      feedHash: await sourceHash(),
      since: "2026-12-21",
      runs: 1,
    });
    // A morning run selects it before anything else.
    expect(first.due?.(provider, Date.parse("2026-12-22T08:00:00Z"))).toBe("waiting");

    await expect(prepare("2026-12-22T08:00:00Z", {}, run())).rejects.toThrow(
      /deferred 2 runs since 2026-12-21/,
    );
  });

  it("raises a deferral at once when the committed calendar ends within days", async () => {
    commit("applied", "20261222");

    await expect(
      prepare(
        "2026-12-21T12:00:00Z",
        {},
        refresherFor({ estimateWrites: () => 600 }, { maxWrites: 100 }),
      ),
    ).rejects.toThrow(/committed calendar ends 2026-12-22/);
  });

  it.each([
    ["what the account's writes today leave", async () => 66_000, "remaining 4000"],
    [
      "a cautious amount when that cannot be read",
      async () => {
        throw new Error("D1 usage query returned HTTP 403");
      },
      `remaining ${STATION_DATA_FALLBACK_WRITES}`,
    ],
  ])("admits %s", async (_case, dailyWrites, remaining) => {
    commit("applied", "20270131");
    const refresher = refresherFor({ estimateWrites: () => 12_000 }, { dailyWrites });

    expect(await prepare("2026-12-21T12:00:00Z", {}, refresher)).toMatchObject({
      status: "deferred",
      reason: expect.stringContaining(remaining),
    });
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

  const catalogOf = (agencies: Record<string, unknown>) => {
    mkdirSync(join(root, "src/generated"), { recursive: true });
    writeFileSync(join(root, STATION_DATA_CATALOG), JSON.stringify({ agencies }));
  };

  it("keeps a due pending feed's writes from a waiting feed admitted earlier in the morning", async () => {
    // 50,000 written today leaves 20,000; TTC's feed, due today, needs 15,000.
    const ttcPending = { feedHash: "next", effective: "20261221", estimatedWrites: 15_000 };
    const usage = { dailyWrites: async () => 50_000 };
    catalogOf({
      "feed-applied": {
        feedHash: "applied",
        lastServiceDate: "20270131",
        waiting: { feedHash: "older", since: "2026-12-21", runs: 1 },
      },
      ttc: { feedHash: "applied", pending: ttcPending },
    });

    // 07:00: the waiting feed needs 12,000 and may take only 5,000.
    await expect(
      prepare("2026-12-21T07:00:00Z", {}, refresherFor({ estimateWrites: () => 12_000 }, usage)),
    ).rejects.toThrow(/remaining 5000 \(15000 kept for pending feeds due today\)/);

    // 08:00: TTC's turn, as the agency this fixture feeds, finds its 15,000 intact.
    catalogOf({
      "feed-applied": { feedHash: "applied", lastServiceDate: "20270131", pending: ttcPending },
      x: { waiting: { feedHash: "older", since: "2026-12-21", runs: 2 } },
    });
    expect(
      (
        await prepare(
          "2026-12-21T08:00:00Z",
          {},
          refresherFor({ estimateWrites: () => 15_000 }, usage),
        )
      ).status,
    ).toBe("apply");
  });

  it("raises a feed waiting since an earlier day, though its publisher re-zipped it since", async () => {
    catalogOf({
      "feed-applied": {
        feedHash: "applied",
        lastServiceDate: "20270131",
        waiting: { feedHash: "yesterday's zip", since: "2026-12-19", runs: 0 },
      },
    });

    await expect(
      prepare(
        "2026-12-21T12:00:00Z",
        {},
        refresherFor({ estimateWrites: () => 600 }, { maxWrites: 100 }),
      ),
    ).rejects.toThrow(/deferred 1 runs since 2026-12-19/);
  });

  it("queues an agency a run did not reach for the next run", () => {
    commit("applied");
    const refresher = refresherFor();

    refresher.notReached?.("feed-applied", Date.parse("2026-12-21T05:00:00Z"));

    expect(catalogEntry().waiting).toEqual({ feedHash: "", since: "2026-12-21", runs: 0 });
    expect(refresher.due?.(provider, Date.parse("2026-12-21T08:00:00Z"))).toBe("waiting");
  });

  it("records the D1 write a pending feed will need", async () => {
    commit("applied");
    await prepare("2026-12-20T07:30:00Z", { estimateWrites: () => 3_210 });

    expect(catalogEntry().pending).toMatchObject({ effective: START, estimatedWrites: 3_210 });
  });

  it.each([
    ["once a failed read is retried", 1, "readFeedHashes"],
    ["agency by agency when the retry fails too", 2, "readMeta"],
  ])("reads applied feed hashes %s", async (_case, failures, used) => {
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
    expect(readMeta.mock.calls.length).toBe(used === "readMeta" ? 4 : 2);
  });

  it("holds back an agency whose manifest indexes need a manual seed when its feed changes", async () => {
    commit("applied");
    const indexed = makeTestProvider({
      id: "feed-applied",
      timezone: "America/Toronto",
      staticTopology: {
        source: "nextbus",
        agencySlug: "feed-applied",
        feeds: [
          {
            name: "Feed",
            url: "https://example.test/feed.zip",
            cacheFileName: "feed.zip",
            passio: { userId: "1", timeZone: "America/Toronto" },
          },
        ],
      },
    });

    await expect(prepare("2026-12-21T12:00:00Z", {}, undefined, indexed)).rejects.toThrow(
      /manual seed.*--agency=feed-applied --db=remote/,
    );
  });

  it("dates the first unreadable feed and clears it once the feed reads again", async () => {
    commit("applied");
    const refresher = refresherFor();

    expect(refresher.feedFailed?.("feed-applied", Date.parse("2026-12-01T04:00:00Z"))).toBe(0);
    expect(refresher.feedFailed?.("feed-applied", Date.parse("2026-12-22T04:00:00Z"))).toBe(21);
    refresher.feedRead?.("feed-applied");
    expect(catalogEntry()).toEqual({ feedHash: "applied", lastServiceDate: "20261219" });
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

  it("points a write over the nightly ceiling to a manual seed", async () => {
    plan("feed-applied");
    const target = store();
    vi.mocked(target.commit).mockRejectedValue(new Error("Remote seed estimated 79000 writes"));
    const { status, log } = await run(target, () => true);

    expect(status).toBe(1);
    expect(target.commit).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("bun scripts/seed.ts --agency=feed-applied --db=remote"),
    );
  });
});
