import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InterchangeHub } from "~/domain/map/Interchange";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import type { SqliteDatabaseLike } from "~/infrastructure/storage/RuntimeBindings";
import {
  digestSeedTables,
  type SeedRow,
  type SeedSyncMeta,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { applyStationData } from "../../scripts/apply-station-data";
import {
  deriveAgencySeedConfig,
  TRANSIT_SEED_SCHEMA_STATEMENTS,
} from "../../scripts/lib/gtfs-seeder-core";
import { createRemoteSeedSyncStore } from "../../scripts/lib/remote-seed-store";
import {
  createRemoteStationDataRefresher,
  createStationDataRefresher,
  mergeInterchangeChanges,
  PLAN_FILE,
  readStationDataPlan,
  seedTopology,
  STATION_DATA_CATALOG,
  STATION_DATA_MAX_WRITES,
  type StationDataStore,
} from "../../scripts/lib/station-data-refresh";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";
import { openMemorySurfaceDb } from "../helpers/memoryD1";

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

  describe("when D1 is changed by hand after the run read every agency's hashes", () => {
    /** D1 holds the feed's rows under an older hash, until a manual seed empties its tables; or the reverse. */
    const seededDuringRun = async ({
      startsEmpty = false,
      isListed = true,
      failedReads = 0,
      ...options
    }: Options & { startsEmpty?: boolean; isListed?: boolean; failedReads?: number } = {}) => {
      commit("applied", "20270131");
      const topology = await projectGtfsTopology([Buffer.from(archive)], config);
      const tablesOf = (agencyId: string) =>
        Object.entries(topology).map(([table, rows]) => ({
          table,
          rows: (rows as SeedRow[]).map((row) => ({ ...row, agency_id: agencyId })),
        }));
      const hashesOf = async (agencyId: string) =>
        Object.fromEntries(
          Object.entries(await digestSeedTables(agencyId, seedTopology(tablesOf(agencyId)))).map(
            ([table, { hash }]) => [table, hash],
          ),
        );
      const ids = [config.id, "second"];
      const full = new Map(
        await Promise.all(ids.map(async (id) => [id, await hashesOf(id)] as const)),
      );
      let isSeeded = false;
      const metaOf = (id: string): SeedSyncMeta => ({
        feedHash: isSeeded ? "manual" : "applied",
        tableHashes: isSeeded === startsEmpty ? full.get(id)! : {},
      });
      const readMeta = vi.fn(async (id: string) => metaOf(id));
      const log = { log: vi.fn(), warn: vi.fn() };
      let failuresLeft = failedReads;
      const refresher = refresherFor(
        {
          readMeta,
          readFeedHashes: async () => new Map(ids.map((id) => [id, metaOf(id).feedHash])),
          readMetaForAgencies: async () => {
            if (failuresLeft-- > 0)
              throw new RemoteCommandError({ message: "raw", reason: "busy" });
            return new Map(isListed ? ids.map((id) => [id, metaOf(id)]) : []);
          },
        },
        {
          project: async ({ id }) => tablesOf(id),
          readTables: (_path, id) => tablesOf(id!),
          log,
          ...options,
        },
      );
      const archives = [Buffer.from(archive)];
      const decide = async ({
        id = config.id,
        republished = false,
        now = "2026-12-21T12:00:00Z",
      } = {}) =>
        refresher.prepare({
          provider,
          config: { ...config, id },
          archives,
          topology,
          sourceHash: await sourceHash(),
          now: Date.parse(now),
          republished,
        });
      const queue = async (id?: string) => {
        const decision = await decide({ id });
        if (decision.status !== "apply") throw new Error(decision.status);
        decision.record();
      };
      return {
        decide,
        queue,
        readMeta,
        log,
        finish: () => refresher.finish!(Date.parse("2026-12-21T12:00:00Z")),
        seed: () => void (isSeeded = true),
        admitted: () => readStationDataPlan(join(root, "work")).map((e) => e.estimatedWrites),
        refused: () =>
          log.warn.mock.calls.flat().filter((line: string) => line.includes("will refuse it")),
      };
    };
    /** Writes one agency needs after the seed emptied its tables: every row, and the two hash rows. */
    const FULL_WRITE = 9;

    it("raises admitted writes only while the run's budget lasts", async () => {
      // Room for one of the two raised writes.
      const run = await seededDuringRun({ maxWrites: FULL_WRITE + 2 });
      await run.queue();
      await run.queue("second");
      await run.finish();
      // Only the two hash rows differ, and the one shared read showed that.
      expect(run.admitted()).toEqual([2, 2]);
      expect(run.readMeta).not.toHaveBeenCalled();

      run.seed();
      await run.finish();

      expect(run.admitted()).toEqual([FULL_WRITE, 2]);
      expect(run.refused()).toEqual([expect.stringContaining("[station-data:second]")]);
    });

    it("keeps the pending feeds' reserve when it raises a write", async () => {
      const run = await seededDuringRun({ maxWrites: 100 });
      await run.queue();
      const path = join(root, STATION_DATA_CATALOG);
      const { agencies } = JSON.parse(readFileSync(path, "utf8"));
      agencies.other = {
        feedHash: "applied",
        pending: { feedHash: "due", effective: "20261221", estimatedWrites: 98 },
      };
      writeFileSync(path, JSON.stringify({ agencies }));

      run.seed();
      await run.finish();

      expect(run.admitted()).toEqual([2]);
      expect(run.refused()).toHaveLength(1);
    });

    it.each([
      ["retries a failed shared read", { failedReads: 1 }, 0],
      ["reads each agency's hashes after two failures", { failedReads: 2 }, 1],
      ["reads an agency's hashes when the shared read lacks them", { isListed: false }, 1],
    ])("%s", async (_case, options, ownReads) => {
      const run = await seededDuringRun(options);
      await run.queue();

      expect(run.admitted()).toEqual([2]);
      expect(run.readMeta).toHaveBeenCalledTimes(ownReads);
    });

    it("sizes a pending feed from the agency's own hashes", async () => {
      const run = await seededDuringRun();
      // Reads the shared hashes.
      await run.queue("second");
      run.seed();

      expect((await run.decide({ now: "2026-12-19T12:00:00Z" })).status).toBe("pending");
      expect(catalogEntry().pending.estimatedWrites).toBe(FULL_WRITE);
    });

    it("does not skip a republished feed on the outdated hashes", async () => {
      const run = await seededDuringRun();
      expect((await run.decide({ republished: true })).status).toBe("current");

      run.seed();
      expect((await run.decide({ republished: true })).status).toBe("apply");
    });

    it("does not defer a write that the seed made small enough", async () => {
      const run = await seededDuringRun({ maxWrites: 3, startsEmpty: true });
      expect((await run.decide()).status).toBe("deferred");
      commit("applied", "20270131");

      run.seed();
      expect((await run.decide()).status).toBe("apply");
    });
  });

  it("reads remote D1's schema once for the run, and refuses one that is cut short", async () => {
    const db = await openMemorySurfaceDb();
    const refresherOn = (rows: (all: unknown[]) => unknown[]) => {
      const schemaReads: string[] = [];
      const refresher = createRemoteStationDataRefresher({
        root,
        workDir: join(root, "work"),
        configPath: "unused",
        seedMissing: true,
        log: { log: vi.fn(), warn: vi.fn() },
        project: async ({ id }, _archives, _path, topology) =>
          Object.entries(topology).map(([table, tableRows]) => ({
            table,
            rows: (tableRows as SeedRow[]).map((row) => ({ ...row, agency_id: id })),
          })),
        commandRunner: async (args) => {
          const sql = args.at(-1)!;
          const isSchema = sql.includes("sqlite_master");
          if (isSchema) schemaReads.push(sql);
          const all = db.prepare(sql).all();
          return JSON.stringify([{ success: true, results: isSchema ? rows(all) : all }]);
        },
      });
      const decide = async (id: string) => {
        const archives = [Buffer.from(archive)];
        return refresher.prepare({
          provider,
          config: { ...config, id },
          archives,
          topology: await projectGtfsTopology(archives, config),
          sourceHash: await sourceHash(),
          now: Date.parse("2026-12-21T12:00:00Z"),
        });
      };
      return { decide, schemaReads };
    };

    const complete = refresherOn((all) => all);
    expect((await complete.decide("first")).status).toBe("apply");
    expect((await complete.decide("second")).status).toBe("apply");
    expect(complete.schemaReads).toHaveLength(1);

    await expect(refresherOn((all) => all.slice(0, -1)).decide("first")).rejects.toThrow(
      "Remote schema read is incomplete",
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
});

describe("applyStationData", () => {
  let workDir: string;
  let db: SqliteDatabaseLike;
  const openTransitDb = async () => {
    const opened = await openMemorySurfaceDb();
    opened.exec(`${TRANSIT_SEED_SCHEMA_STATEMENTS.map((sql) => sql.replace(/;$/, "")).join(";")};`);
    return opened;
  };
  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), "station-plan-"));
    db = await openTransitDb();
  });
  afterEach(() => rmSync(workDir, { recursive: true, force: true }));

  const tablesFor = (agencyId: string, stopCount = 1): Record<string, SeedRow[]> => ({
    routes: [
      { id: "R", short_name: "1", long_name: "", route_type: 3, color: "", text_color: "" },
    ].map((row) => ({ agency_id: agencyId, ...row })),
    stops: Array.from({ length: stopCount }, (_, index) => ({
      agency_id: agencyId,
      id: `P${index}`,
      name: "Platform",
      lat: 43,
      lon: -79,
      wheelchair: 0,
      routes_json: '["R"]',
    })),
    route_shapes: [],
    route_stops: [],
    stop_routes: [{ agency_id: agencyId, route_id: "R", stop_id: "P0" }],
    feed_metadata: [{ agency_id: agencyId, key: "stops", value: String(stopCount) }],
  });
  const plan = (agencyIds: readonly string[], admitted: Record<string, number> = {}) =>
    writeFileSync(
      join(workDir, PLAN_FILE),
      agencyIds
        .map((agencyId) =>
          JSON.stringify({
            agencyId,
            feedHash: "next",
            sqlitePath: "unused",
            files: [agencyId],
            estimatedWrites: admitted[agencyId] ?? 12,
          }),
        )
        .join("\n"),
    );
  const failure = () =>
    new RemoteCommandError({ message: "token=secret-value", reason: "Wrangler exit 1: busy" });
  const run = async (
    options: Partial<Parameters<typeof applyStationData>[0]> & {
      /** Throws to fail a Wrangler command before it reaches the database, or returns its reply. */
      readonly onCommand?: (sql: string, isImport: boolean) => string | void;
    } = {},
  ) => {
    const log = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const imports: string[] = [];
    let commands = 0;
    const store = createRemoteSeedSyncStore({
      bindingName: "DB_TRANSIT",
      schema: TRANSIT_SEED_SCHEMA_STATEMENTS,
      requiresTopology: true,
      commandRunner: async (args) => {
        commands++;
        const isImport = args.includes("--file");
        const sql = isImport ? readFileSync(args.at(-1)!, "utf8") : args.at(-1)!;
        if (isImport) imports.push(sql);
        const reply = options.onCommand?.(sql, isImport);
        if (reply !== undefined) return reply;
        if (!isImport) return JSON.stringify([{ success: true, results: db.prepare(sql).all() }]);
        db.exec(`BEGIN;${sql}COMMIT;`);
        return "";
      },
    });
    const status = await applyStationData({
      root: workDir,
      workDir,
      store,
      committed: () => true,
      live: () => true,
      readTables: (_path, agencyId) =>
        Object.entries(tablesFor(agencyId!)).map(([table, rows]) => ({ table, rows })),
      log,
      ...options,
    });
    return { status, log, imports, commands };
  };
  const applied = () =>
    db
      .prepare("SELECT agency_id, feed_hash FROM seed_topology_meta ORDER BY agency_id")
      .all()
      .map((row) => Object.values(row as object).join(" "));
  const stored = (agencyId: string) =>
    db.prepare("SELECT id FROM stops WHERE agency_id = ?").all(agencyId).length;

  it("writes D1 only for agencies whose regenerated files are committed", async () => {
    plan(["feed-applied", "unpublished"]);
    const { status, log } = await run({
      committed: (files) => files.every((file) => file === "feed-applied"),
    });

    expect(status).toBe(0);
    expect(applied()).toEqual(["feed-applied next"]);
    expect(stored("unpublished")).toBe(0);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("[station-data:unpublished]"));
  });

  it("waits for production to run HEAD, as after a skipped deploy", async () => {
    plan(["feed-applied"]);
    const { status, log, commands } = await run({ live: () => false });

    expect(status).toBe(1);
    expect(commands).toBe(0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("Production does not run HEAD"));
  });

  it("writes a night of small agencies in a few commands, a large one by itself", async () => {
    const small = Array.from({ length: 253 }, (_, index) => `small-${index}`);
    plan([...small, "large"], { large: 9_000 });
    const readTables = (_path: string, agencyId?: string) =>
      Object.entries(tablesFor(agencyId!, agencyId === "large" ? 2_000 : 1)).map(
        ([table, rows]) => ({ table, rows }),
      );
    const first = await run({ readTables });

    expect(first.status).toBe(0);
    expect(applied()).toHaveLength(254);
    expect(stored("large")).toBe(2_000);
    expect(first.imports.filter((sql) => sql.includes("'large'"))).toEqual([
      expect.not.stringContaining("'small-"),
    ]);

    db.exec("UPDATE seed_topology_meta SET feed_hash = 'older'");
    plan(small);
    const second = await run();

    // The schema is read once and feed hashes before and after; 50 agencies share an import.
    expect(second.commands).toBe(3 + 6);
    expect(second.log.log.mock.calls.flat()).toEqual(
      small.map((id) => `[station-data:${id}] D1 updated: 2 row mutations`),
    );
    expect(applied().filter((row) => row.endsWith(" next"))).toHaveLength(253);

    const third = await run();
    expect(third.imports).toEqual([]);
    expect(third.log.log).toHaveBeenCalledTimes(253);
  });

  it("writes agencies one at a time when their import fails part way", async () => {
    plan(["first", "rejected", "last"]);
    const { status, log, imports } = await run({
      onCommand: (sql, isImport) => {
        if (!isImport || !sql.includes("'rejected'")) return;
        const lines = sql.split("\n");
        const cut = lines.findIndex(
          (line) => line.includes("INTO seed_topology_meta") && line.includes("'rejected'"),
        );
        db.exec(lines.slice(0, cut).join("\n"));
        throw failure();
      },
    });

    expect(status).toBe(1);
    // The rejected agency's rows arrived without its hash, so the next run repeats it.
    expect(applied()).toEqual(["first next", "last next"]);
    expect(stored("rejected")).toBe(1);
    // The shared import and its one retry, three attempts alone, and "last"; "first" had landed.
    expect(imports).toHaveLength(6);
    // Wrangler reuses the result of a file it has sent before.
    expect(new Set(imports).size).toBe(6);
    expect(log.log.mock.calls.flat()).toEqual([
      "[station-data:first] D1 unchanged: 0 row mutations",
      expect.stringMatching(/^\[station-data:last\] D1 updated: \d+ row mutations$/),
    ]);
    expect(log.error.mock.calls.flat()).toEqual([
      expect.stringContaining("[station-data:rejected] D1 write failed. Wrangler exit 1: busy"),
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("secret-value");
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("secret-value");

    const retried = await run();
    expect(retried.status).toBe(0);
    expect(applied()).toEqual(["first next", "last next", "rejected next"]);
  });

  it("keeps bad data and writes above the admitted size from the other agencies", async () => {
    // The group's total would cover the oversized write.
    plan(["unreadable", "empty", "oversized", "good"], { oversized: 3, good: 1_000 });
    const { status, log } = await run({
      readTables: (_path, agencyId) => {
        if (agencyId === "unreadable") throw new Error("file is not a database");
        const tables = { ...tablesFor(agencyId!), ...(agencyId === "empty" ? { stops: [] } : {}) };
        return Object.entries(tables).map(([table, rows]) => ({ table, rows }));
      },
    });

    expect(status).toBe(1);
    expect(applied()).toEqual(["good next"]);
    expect(stored("oversized")).toBe(0);
    expect(log.error.mock.calls.flat()).toEqual([
      expect.stringContaining("[station-data:unreadable] D1 write failed. file is not a database"),
      expect.stringContaining("[station-data:empty] D1 write failed. Empty source topology"),
      expect.stringMatching(/\[station-data:oversized\].*exceeds import budget 3/),
    ]);
  });

  it.each([
    ["schema", "sqlite_master", 1, 0],
    ["feed hash", "FROM seed_topology_meta WHERE agency_id IN", 3, 1],
    ["table", "LEFT JOIN stops", 3, 1],
  ])("recovers from a failed shared %s read", async (_read, text, failures, fallbacks) => {
    plan(["one", "two"]);
    let left = failures;
    const { status, log } = await run({
      onCommand: (sql) => {
        if (sql.includes(text) && left-- > 0) throw failure();
      },
    });

    expect(status).toBe(0);
    expect(applied()).toEqual(["one next", "two next"]);
    expect(
      log.warn.mock.calls.flat().filter((line: string) => line.includes("one at a time")),
    ).toHaveLength(fallbacks);
  });

  /** Stores agencies with a stop the next feed removes. */
  const storeOlderFeed = async (...agencyIds: string[]) => {
    plan(agencyIds, Object.fromEntries(agencyIds.map((id) => [id, 1_000])));
    await run({
      readTables: (_path, agencyId) =>
        Object.entries(tablesFor(agencyId!, 2)).map(([table, rows]) => ({ table, rows })),
    });
    db.exec("UPDATE seed_topology_meta SET feed_hash = 'older'");
  };
  const reply = (rows: readonly unknown[]) => JSON.stringify([{ success: true, results: rows }]);

  it.each([
    ["an empty reply", "LEFT JOIN stops", () => "[]"],
    ["a reply of no rows", "LEFT JOIN stops", () => reply([])],
    [
      "a reply with a second result",
      "LEFT JOIN stops",
      (sql: string) => {
        const [result] = JSON.parse(reply(db.prepare(sql).all()));
        return JSON.stringify([result, result]);
      },
    ],
    [
      "a reply that is cut short",
      "LEFT JOIN stops",
      (sql: string) => reply(db.prepare(sql).all().slice(1)),
    ],
    ["output that is not JSON", "LEFT JOIN stops", () => "secret-value"],
    ["an empty schema", "sqlite_master", () => reply([])],
    [
      "a schema that is cut short",
      "sqlite_master",
      (sql: string) => reply(db.prepare(sql).all().slice(0, -1)),
    ],
  ])("never takes %s for stored rows", async (_case, text, answer) => {
    await storeOlderFeed("one", "two");
    let left = 1;
    const once = await run({
      onCommand: (sql) => (sql.includes(text) && left-- > 0 ? answer(sql) : undefined),
    });

    expect(once.status).toBe(0);
    expect(stored("one") + stored("two")).toBe(2);
    expect(db.prepare("SELECT DISTINCT value FROM feed_metadata").all()).toHaveLength(1);

    db.exec("DELETE FROM seed_topology_meta");
    await storeOlderFeed("one", "two");
    const always = await run({
      onCommand: (sql) => (sql.includes(text) ? answer(sql) : undefined),
    });

    expect(always.status).toBe(1);
    expect(applied()).toEqual(["one older", "two older"]);
    expect(JSON.stringify([always.log.error.mock.calls, always.log.warn.mock.calls])).not.toContain(
      "secret-value",
    );
  });

  it("shares one import between agencies whose tables did and did not change", async () => {
    plan(["same", "alike"]);
    await run();
    await storeOlderFeed("changed");
    db.exec("UPDATE seed_topology_meta SET feed_hash = 'older'");
    plan(["same", "alike", "changed", "new"]);
    const { status, imports } = await run();

    expect(status).toBe(0);
    expect(applied()).toEqual(["alike next", "changed next", "new next", "same next"]);
    expect(imports).toHaveLength(1);
  });

  it("writes an agency by itself when its recorded rows are gone", async () => {
    await storeOlderFeed("wiped", "two", "three");
    db.exec("DELETE FROM stops WHERE agency_id = 'wiped'");
    const { status, imports } = await run();

    expect(status).toBe(0);
    expect(stored("wiped")).toBe(1);
    expect(imports.map((sql) => sql.includes("'wiped'"))).toEqual([true, false]);
  });

  it("names an agency whose reported import stored nothing", async () => {
    plan(["feed-applied"]);
    const { status, log } = await run({
      onCommand: (_sql, isImport) => (isImport ? "" : undefined),
    });

    expect(status).toBe(1);
    expect(log.error.mock.calls.flat()).toEqual([
      expect.stringContaining("[station-data:feed-applied] D1 does not hold the new feed hash"),
    ]);
  });

  it("reads the stored hashes once more before it names an agency", async () => {
    plan(["one", "two"]);
    let isShort = false;
    const { status, log } = await run({
      onCommand: (sql, isImport) => {
        if (isImport) isShort = true;
        else if (isShort && sql.includes("FROM seed_topology_meta")) {
          isShort = false;
          return reply(db.prepare(sql).all().slice(1));
        }
        return undefined;
      },
    });

    expect(isShort).toBe(false);
    expect(status).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("lists the agencies whose stored hashes could not be read back", async () => {
    plan(["one", "two"]);
    let isWritten = false;
    const { status, log } = await run({
      onCommand: (_sql, isImport) => {
        if (isWritten) throw failure();
        isWritten = isImport;
      },
    });

    expect(status).toBe(1);
    expect(log.error.mock.calls.flat()).toEqual([
      expect.stringMatching(/Wrangler exit 1: busy Unconfirmed writes: one, two$/),
    ]);
  });

  it("stores no feed hash ahead of its rows, wherever an import is cut off", async () => {
    const agencyIds = ["one", "two", "three"];
    let statements = Infinity;
    let hashesSeen = 0;
    for (let cut = 1; cut <= statements; cut++) {
      db = await openTransitDb();
      plan(agencyIds);
      let isCutOff = false;
      await run({
        onCommand: (sql, isImport) => {
          if (isCutOff) throw failure();
          if (!isImport) return;
          isCutOff = true;
          const lines = sql.trimEnd().split("\n");
          const first = lines.findIndex((line) => line.startsWith("INSERT"));
          statements = lines.length - first;
          db.exec(lines.slice(0, first + cut).join("\n"));
          throw failure();
        },
      });
      const hashed = applied().map((row) => row.split(" ")[0]!);
      hashesSeen += hashed.length;
      const complete = agencyIds.filter((id) =>
        ["routes", "stops", "stop_routes", "feed_metadata"].every(
          (table) => db.prepare(`SELECT 1 FROM ${table} WHERE agency_id = ?`).all(id).length === 1,
        ),
      );
      expect(complete).toEqual(expect.arrayContaining(hashed));
    }
    expect(statements).toBe(18);
    expect(hashesSeen).toBeGreaterThan(0);
  });
});
