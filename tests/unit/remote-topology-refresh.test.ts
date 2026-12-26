import { GTFS_MAX_ARCHIVE_BYTES } from "~/infrastructure/gtfs/archive";
import { expect, it, vi } from "vitest";
import type { AgencyProvider } from "~/agencies";
import { assignTopologyWeekdays } from "~/domain/surface/topologySchedule";
import { refreshRemoteScheduledTopologies } from "../../scripts/lib/remote-topology-refresh";
import { wranglerFailure } from "../../scripts/lib/remote-seed-store";
import { runTopologyRefreshCli } from "../../scripts/refresh-topology";
import { deriveAgencySeedConfig } from "../../scripts/lib/gtfs-seeder-core";
import {
  hashGtfsArchives,
  projectGtfsTopology,
  type GtfsTopology,
} from "~/infrastructure/gtfs/staticTopology";
import { topologyArchive } from "../helpers/gtfsArchive";
import { readFileSync, existsSync } from "node:fs";
import { SURFACE_SCHEMA_STATEMENTS } from "~/infrastructure/storage/surfaceStore/schema";

function provider(id: string): AgencyProvider {
  return {
    manifest: { id, name: id, modes: ["bus"] },
    staticTopology: {
      source: "seed",
      feeds: [{ url: `https://example.test/${id}.zip`, cacheFileName: `${id}.zip` }],
    },
    createTopologySource: () => {
      throw new Error("Remote refresh must not build an app runtime");
    },
  } as unknown as AgencyProvider;
}

function assignedTime(ids: string[], id = ids[0]): number {
  return Date.parse("2026-09-27T04:00:00Z") + assignTopologyWeekdays(ids).get(id)! * 86400_000;
}

const configJson = JSON.stringify({
  d1_databases: [
    {
      binding: "DB_TRANSIT",
      database_name: "transit",
      database_id: "01234567-89ab-4cde-8123-456789abcdef",
    },
  ],
});
const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const DAY_MS = 86400_000;

async function remoteFixture(providers: AgencyProvider[], lastSync: number | null = null) {
  const topology = new Map<string, GtfsTopology>();
  const hashes = new Map<string, string>();
  for (const p of providers) {
    const config = deriveAgencySeedConfig(p);
    topology.set(p.manifest.id, await projectGtfsTopology([topologyArchive()], config));
    hashes.set(p.manifest.id, await hashGtfsArchives([topologyArchive()], config));
  }
  const imports: Array<{ path: string; sql: string }> = [];
  const stamps: string[] = [];
  const runner = vi.fn(async (args: readonly string[]) => {
    expect(args).toContain("--remote");
    expect(args).toContain("--yes");
    expect(args.slice(args.indexOf("--config"), args.indexOf("--config") + 2)).toEqual([
      "--config",
      "/runner/topology.json",
    ]);
    if (args.includes("--file")) {
      const path = args[args.indexOf("--file") + 1];
      imports.push({ path, sql: readFileSync(path, "utf8") });
      return "";
    }
    expect(args).toContain("--json");
    const sql = args[args.indexOf("--command") + 1];
    const stamp = /^INSERT INTO topology_meta .*VALUES \('([^']+)'/.exec(sql)?.[1];
    if (stamp) {
      stamps.push(stamp);
      return JSON.stringify([{ success: true, results: [] }]);
    }
    const id = /agency_id = '([^']+)'/.exec(sql)?.[1];
    const table = /FROM (\w+)/.exec(sql)![1];
    let rows: unknown[];
    if (table === "sqlite_master")
      rows = [
        "routes",
        "stops",
        "route_shapes",
        "route_stops",
        "route_trip_terminals",
        "route_trip_headsigns",
        "stop_routes",
        "topology_meta",
        "seed_topology_meta",
        ...SURFACE_SCHEMA_STATEMENTS.flatMap((sql) => {
          const name = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
          return name ? [name] : [];
        }),
      ].map((name) => ({ name }));
    else if (table === "topology_meta") rows = lastSync === null ? [] : [{ last_sync: lastSync }];
    else if (table === "seed_topology_meta")
      rows = [
        {
          feed_hash: hashes.get(id!),
          table_hashes_json: '{"route_service_days":"stored"}',
        },
      ];
    else rows = [...(topology.get(id!)?.[table] ?? [])];
    return JSON.stringify([{ success: true, results: rows }]);
  });
  return { runner, imports, stamps };
}

it("counts an unchanged feed as synced without an import", async () => {
  const providers = [provider("sample")];
  const { runner, imports, stamps } = await remoteFixture(providers);
  const log = quietLog();
  const result = await refreshRemoteScheduledTopologies({
    configPath: "/runner/topology.json",
    scheduledTime: assignedTime(["sample"]),
    providers: () => providers,
    commandRunner: runner,
    log,
    fetchArchive: async () => topologyArchive({ moved: false }),
  });
  expect(result).toMatchObject({
    failedAgencyIds: [],
    updatedAgencyIds: [],
    unchangedAgencyIds: ["sample"],
  });
  expect(stamps).toEqual(["sample"]);
  expect(imports).toHaveLength(0);
  expect(log.warn.mock.calls).toEqual([]);
});

it.each(["fetch", "write", "download-limit"])(
  "CLI isolates a %s failure and continues sequentially without leaking raw errors",
  async (failure) => {
    const ids = Array.from({ length: 15 }, (_, i) => `sample-${i}`);
    const providers = ids.map(provider);
    const time = assignedTime(ids);
    const due = ids.filter(
      (id) => assignTopologyWeekdays(ids).get(id) === new Date(time).getUTCDay(),
    );
    const { runner, imports } = await remoteFixture(providers, time - 7 * DAY_MS);
    const log = quietLog();
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetchArchive = vi.fn(async (url: string) => {
      const id = url.split("/").at(-1)!.replace(".zip", "");
      events.push(id);
      if (id === due[0]) {
        started();
        await held;
      }
      return topologyArchive({ moved: true });
    });
    const commandRunner = vi.fn(async (args: readonly string[]) => {
      const output = await runner(args);
      if (args.includes("--file") && imports.length === 1 && failure === "write")
        throw new Error("private-transport-secret");
      return output;
    });
    const pull = vi.fn((controller) => controller.close());
    const cancel = vi.fn();
    const fetch = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      const bytes = await fetchArchive(String(url));
      if (failure === "download-limit" && String(url).includes(`/${due[0]}.zip`))
        return new Response(
          new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
          { headers: { "content-length": String(GTFS_MAX_ARCHIVE_BYTES + 1) } },
        );
      return failure === "fetch" && String(url).includes(`/${due[0]}.zip`)
        ? new Response("unavailable", { status: 503 })
        : new Response(new Uint8Array(bytes));
    });
    const now = vi.fn(() => 1234);
    const run = runTopologyRefreshCli(
      ["--config=/runner/topology.json", `--scheduled-time=${new Date(time).toISOString()}`],
      {
        readConfig: async () => configJson,
        now,
        providers: () => providers,
        commandRunner,
        log,
        ...(failure === "write" ? { fetchArchive } : { fetch }),
      },
    );
    await firstStarted;
    expect(events).toEqual([due[0]]);
    release();
    const exitCode = await run;
    expect(exitCode).toBe(failure === "write" ? 1 : 0);
    expect(now).toHaveBeenCalledTimes(1);
    expect(events).toEqual(due);
    expect(log.info).toHaveBeenCalledWith(
      "Remote topology cycle completed",
      expect.objectContaining({
        failedAgencyIds: failure === "write" ? [due[0]] : [],
        sourceFailedAgencyIds: failure === "write" ? [] : [due[0]],
        updatedAgencyIds: due.slice(1),
      }),
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("private-transport-secret");
    const expectedImportedIds = failure === "write" ? due : due.slice(1);
    expect(imports).toHaveLength(expectedImportedIds.length);
    expectedImportedIds.forEach((id, index) =>
      expect(imports[index]?.sql).toContain(`VALUES ('${id}'`),
    );
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(failure === "download-limit" ? 1 : 0);
    for (const entry of imports) expect(existsSync(entry.path)).toBe(false);
  },
);

it("a failed agency schema read does not poison the next agency's remote checks", async () => {
  const ids = Array.from({ length: 15 }, (_, i) => `sample-${i}`);
  const providers = ids.map(provider);
  const time = assignedTime(ids);
  const due = ids.filter(
    (id) => assignTopologyWeekdays(ids).get(id) === new Date(time).getUTCDay(),
  );
  const { runner } = await remoteFixture(providers);
  let fail = true;
  const commandRunner = async (args: readonly string[]) => {
    if (fail) {
      fail = false;
      throw new Error("first schema read unavailable");
    }
    return runner(args);
  };
  const result = await refreshRemoteScheduledTopologies({
    configPath: "/runner/topology.json",
    scheduledTime: time,
    providers: () => providers,
    commandRunner,
    fetchArchive: async () => topologyArchive(),
    log: quietLog(),
  });
  expect(result.failedAgencyIds).toEqual([due[0]]);
  expect(result.unchangedAgencyIds).toEqual(due.slice(1));
});

const fifteen = Array.from({ length: 15 }, (_, i) => `sample-${i}`);

/** One day's cycle in which the named agencies' downloads or commands fail. */
async function cycle(options: {
  age: number | null;
  failing: "first" | "all";
  failure: () => Promise<never>;
}) {
  const providers = fifteen.map(provider);
  const time = assignedTime(fifteen);
  const due = fifteen.filter(
    (id) => assignTopologyWeekdays(fifteen).get(id) === new Date(time).getUTCDay(),
  );
  const { runner } = await remoteFixture(
    providers,
    options.age === null ? null : time - options.age * DAY_MS,
  );
  const log = quietLog();
  const exitCode = await runTopologyRefreshCli(
    ["--config=/runner/topology.json", `--scheduled-time=${new Date(time).toISOString()}`],
    {
      readConfig: async () => configJson,
      providers: () => providers,
      commandRunner: runner,
      log,
      fetchArchive: async (url) =>
        options.failing === "all" || url.endsWith(`/${due[0]}.zip`)
          ? options.failure()
          : topologyArchive(),
    },
  );
  return { exitCode, log, due };
}

const unreachable = () => Promise.reject(new TypeError("https://user:private@example.test"));

it("fails on a Wrangler error however recent the last sync is", async () => {
  const log = quietLog();
  const time = assignedTime(["sample"]);
  const { runner } = await remoteFixture([provider("sample")], time - 7 * DAY_MS);
  const exitCode = await runTopologyRefreshCli(["--config=/runner/topology.json"], {
    readConfig: async () => configJson,
    now: () => time,
    providers: () => [provider("sample")],
    log,
    fetchArchive: async () => topologyArchive(),
    commandRunner: async (args) => {
      if (args.some((arg) => arg.includes("seed_topology_meta WHERE")))
        throw wranglerFailure(1, "", "[ERROR] D1 unavailable", {});
      return runner(args);
    },
  });

  expect(exitCode).toBe(1);
  expect(log.error).toHaveBeenCalledWith(
    expect.stringContaining("agency refresh failed"),
    expect.objectContaining({ errorType: "RemoteCommandError" }),
  );
});

it("fails when every attempted agency's feed fails", async () => {
  const { exitCode, log, due } = await cycle({ age: 7, failing: "all", failure: unreachable });

  expect(exitCode).toBe(1);
  expect(log.info).toHaveBeenCalledWith(
    "Remote topology cycle completed",
    expect.objectContaining({ failedAgencyIds: [], sourceFailedAgencyIds: due }),
  );
});

it.each([["a network failure", unreachable]])(
  "warns and succeeds on %s while the stored topology is recent",
  async (_, failure) => {
    const { exitCode, log, due } = await cycle({ age: 21, failing: "first", failure });

    expect(exitCode).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("publisher feed failed"),
      expect.objectContaining({
        agencyId: due[0],
        reason: expect.stringContaining("network request failed"),
      }),
    );
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("private");
  },
);
