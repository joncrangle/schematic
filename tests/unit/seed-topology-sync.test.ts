import { expect, it, vi } from "vitest";
import {
  syncSeedTopology,
  type SeedSyncStore,
  type SeedSyncMeta,
  type SeedRow,
  createD1SeedSyncStore,
  reconcileSeedTopology,
  shouldRefreshSeedTopology,
  compareSeedRows,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { hashGtfsArchives, projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { gtfsZip, topologyArchive } from "../helpers/gtfsArchive";
import type { D1DatabaseBinding } from "~/infrastructure/storage/RuntimeBindings";
import { logger } from "~/infrastructure/logging/logger";

const config = {
  id: "sample",
  routeTypes: new Set([3]),
  routeIdField: "id" as const,
  defaultColor: "#123456",
  defaultTextColor: "#FFFFFF",
};

it("matching archive hash costs zero writes and skips projection and table reads", async () => {
  const archives = [new Uint8Array([1, 2, 3])];
  const feedHash = await hashGtfsArchives(archives, config);
  const store: SeedSyncStore = {
    hasTopology: async () => true,
    readLastSync: async () => null,
    recordSync: async () => {},
    readMeta: async () => ({ feedHash, tableHashes: { route_service_days: "stored" } }),
    readTable: vi.fn(async () => []),
    commit: vi.fn(async () => {}),
  };
  expect(await syncSeedTopology({ config, archives: async () => archives, store })).toMatchObject({
    outcome: "unchanged",
    writes: 0,
  });
  expect(store.commit).not.toHaveBeenCalled();
  expect(store.readTable).not.toHaveBeenCalled();
});

it("treats malformed cached hashes as a miss and repairs destination drift", async () => {
  const archives = [topologyArchive()];
  const feedHash = await hashGtfsArchives(archives, config);
  const topology = await projectGtfsTopology(archives, config);
  const store = recordingStore(
    {
      ...topology,
      stops: topology.stops.map((row) => (row.id === "1" ? { ...row, name: "Damaged" } : row)),
    },
    { feedHash, tableHashes: null } as unknown as SeedSyncMeta,
  );

  expect(await syncSeedTopology({ config, archives: async () => archives, store })).toMatchObject({
    outcome: "updated",
    writes: 3,
  });
  expect(store.readTable).toHaveBeenCalledWith("stops", "sample");
  expect(
    vi.mocked(store.commit).mock.calls[0]![0].find((s) => s.sql.startsWith("INSERT INTO stops"))
      ?.values,
  ).toContain("Stop 1");
});

function recordingStore(
  rows: Record<string, readonly SeedRow[]>,
  meta: SeedSyncMeta | null = null,
): SeedSyncStore {
  return {
    hasTopology: async () => true,
    readLastSync: async () => null,
    recordSync: async () => {},
    readMeta: async () => meta,
    readTable: vi.fn(async (table) => [...(rows[table] ?? [])]),
    commit: vi.fn(async () => {}),
  };
}

it("verified reconciliation repairs child rows despite matching table hashes, but writes nothing to an intact destination", async () => {
  const topology = await projectGtfsTopology([topologyArchive()], config);
  const firstStore = recordingStore({});
  await reconcileSeedTopology({
    agencyId: "sample",
    topology,
    feedHash: "same",
    store: firstStore,
  });
  const metadata = vi.mocked(firstStore.commit).mock.calls[0][0].at(-2)!;
  const meta = {
    feedHash: String(metadata.values[1]),
    tableHashes: JSON.parse(String(metadata.values[2])),
  };
  const store = recordingStore(topology, meta);
  const input = { agencyId: "sample", topology, feedHash: "same", store, verifyDestination: true };
  expect(await reconcileSeedTopology(input)).toEqual({ outcome: "unchanged", writes: 0 });
  expect(store.commit).not.toHaveBeenCalled();
  vi.mocked(store.readTable).mockImplementation(async (table) =>
    table === "route_stops" ? topology.route_stops.slice(1) : [...topology[table]],
  );
  expect(await reconcileSeedTopology(input)).toMatchObject({ outcome: "updated", writes: 3 });
  const [statements] = vi.mocked(store.commit).mock.calls[0];
  expect(statements[0]).toMatchObject({
    sql: expect.stringContaining("INSERT INTO route_stops"),
    values: ["sample", "r", 0, 1, "1"],
  });
  expect(statements).toHaveLength(3);
});

it("removes a retired stop by exact keys after the complete replacement is projected", async () => {
  const store = recordingStore(await projectGtfsTopology([topologyArchive()], config));
  expect(
    await syncSeedTopology({
      config,
      archives: async () => [topologyArchive({ removed: true })],
      store,
    }),
  ).toMatchObject({ outcome: "updated", writes: 7 });
  const [statements] = vi.mocked(store.commit).mock.calls[0];
  expect(
    statements
      .filter(
        (s) => s.sql.startsWith("DELETE") && !s.sql.startsWith("DELETE FROM route_trip_terminals"),
      )
      .map((s) => [s.sql, s.values]),
  ).toEqual([
    [
      "DELETE FROM stop_routes WHERE agency_id = ? AND route_id = ? AND stop_id = ?",
      ["sample", "r", "3"],
    ],
    [
      "DELETE FROM route_stops WHERE agency_id = ? AND route_id = ? AND direction_id = ? AND stop_sequence = ?",
      ["sample", "r", 0, 3],
    ],
    ["DELETE FROM stops WHERE agency_id = ? AND id = ?", ["sample", "3"]],
  ]);
});

it("table hashes suppress stable table reads when another stop moves", async () => {
  const firstStore = recordingStore(await projectGtfsTopology([topologyArchive()], config));
  await syncSeedTopology({
    config,
    archives: async () => [topologyArchive({ moved: true })],
    store: firstStore,
  });
  const metadata = vi.mocked(firstStore.commit).mock.calls[0][0].at(-2)!;
  const meta = {
    feedHash: String(metadata.values[1]),
    tableHashes: JSON.parse(String(metadata.values[2])),
  };
  const nextStore = recordingStore(
    await projectGtfsTopology([topologyArchive({ moved: true })], config),
    meta,
  );
  await syncSeedTopology({ config, archives: async () => [topologyArchive()], store: nextStore });
  expect(vi.mocked(nextStore.readTable).mock.calls).toEqual([["stops", "sample"]]);
  expect(vi.mocked(nextStore.commit).mock.calls[0][0]).toHaveLength(3);
});

it("an empty runtime database reports needs-seed without a fetch or commit", async () => {
  const store = recordingStore({});
  store.hasTopology = async () => false;
  const archives = vi.fn(async () => [topologyArchive()]);
  expect(await syncSeedTopology({ config, archives, store })).toEqual({
    outcome: "needs-seed",
    writes: 0,
  });
  expect(archives).not.toHaveBeenCalled();
  expect(store.commit).not.toHaveBeenCalled();
});

it.each([[true, 1000, 1000 + 6 * 86400_000 - 1, false]])(
  "seed freshness is read-only: present=%s, stamp=%s, now=%s",
  async (present, stamp, now, due) => {
    const store = recordingStore({});
    store.hasTopology = async () => present;
    store.readLastSync = vi.fn(async () => stamp);
    expect(await shouldRefreshSeedTopology(store, "sample", now)).toBe(due);
    expect(store.commit).not.toHaveBeenCalled();
    expect(store.readLastSync).toHaveBeenCalledTimes(present ? 1 : 0);
  },
);

it('treats malformed D1 hash metadata {"routes":false} as missing', async () => {
  const statement = {
    bind: () => statement,
    all: async () => ({ success: true, results: [{ name: "seed_topology_meta" }] }),
    first: async () => ({ feed_hash: "feed-hash", table_hashes_json: '{"routes":false}' }),
  };
  const db = { prepare: () => statement } as unknown as D1DatabaseBinding;

  await expect(createD1SeedSyncStore(db).readMeta("sample")).resolves.toBeNull();
});

it("fetch failure leaves storage untouched", async () => {
  const store = recordingStore(await projectGtfsTopology([topologyArchive()], config));
  const archives = async () => {
    throw new Error("upstream down");
  };
  await expect(syncSeedTopology({ config, archives, store })).rejects.toThrow();
  expect(store.commit).not.toHaveBeenCalled();
});

it("bounds a deflated oversized physical CSV header before committing", async () => {
  const huge = "x".repeat(1024 * 1024 + 1);

  const record = `stop_id,stop_name,stop_lat,stop_lon,${huge}\n${"1,Main,43,-79\n"}`;
  const archive = gtfsZip(
    {
      "routes.txt": "route_id,route_type\nr,3\n",
      "trips.txt": "route_id,trip_id\nr,t\n",
      "stop_times.txt": "trip_id,stop_id,stop_sequence\nt,1,1\n",
      "stops.txt": record,
    },
    true,
  );
  const store = recordingStore({});
  await expect(
    syncSeedTopology({ config, store, archives: async () => [archive] }),
  ).rejects.toThrow(/CSV record.*limit/i);
  expect(store.commit).not.toHaveBeenCalled();
});

function malformedStopArchive(
  stopTimes = "t,1,1\n",
  badStop = "101453,University / Queen, Southwest Entrance,43.650639,-79.386841\n",
) {
  return gtfsZip({
    "routes.txt": "route_id,route_type\nr,3\n",
    "trips.txt": "route_id,trip_id\nr,t\n",
    "stop_times.txt": "trip_id,stop_id,stop_sequence\n" + stopTimes,
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\n1,Active,43,-79\n" + badStop,
  });
}

it("rejects malformed referenced row width before committing", async () => {
  const store = recordingStore({});
  await expect(
    syncSeedTopology({
      config,
      store,
      allowInitialSeed: true,
      verifyDestination: true,
      archives: async () => [malformedStopArchive("t,1,1\nt,101453,2\n", undefined)],
    }),
  ).rejects.toThrow("Invalid CSV row in stops.txt");
  expect(store.commit).not.toHaveBeenCalled();
});

it("a failed D1 batch is never retried as sequential writes", async () => {
  const run = vi.fn(),
    batch = vi.fn(async () => {
      throw new Error("batch refused");
    });
  const statement = { bind: () => statement, run };
  const db = { prepare: () => statement, batch } as unknown as D1DatabaseBinding;
  await expect(
    createD1SeedSyncStore(db).commit([
      { sql: "DELETE FROM stops WHERE agency_id = ? AND id = ?", values: ["sample", "1"] },
    ]),
  ).rejects.toThrow("batch refused");
  expect(batch).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it("uses the longest trip for shape-less directions and warns", async () => {
  const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const buildArchive = (tripRows: readonly string[]) =>
    gtfsZip({
      "routes.txt": "route_id,route_type\nr,3\n",
      "trips.txt": "route_id,trip_id,direction_id,trip_headsign\n" + tripRows.join("\n") + "\n",
      "stop_times.txt":
        "trip_id,stop_id,stop_sequence\n" +
        [
          "z-long,z1,1",
          "z-long,z2,2",
          "z-long,z3,3",
          "a-long,a1,1",
          "a-long,a2,2",
          "a-long,a3,3",
          "short,s1,1",
          "short,s2,2",
        ].join("\n") +
        "\n",
      "stops.txt":
        "stop_id,stop_name,stop_lat,stop_lon\n" +
        ["z1", "z2", "z3", "a1", "a2", "a3", "s1", "s2"]
          .map((id) => `${id},${id},43,-79`)
          .join("\n") +
        "\n",
    });

  try {
    const trips = ["r,z-long,0,Town", "r,a-long,0,Town", "r,short,0,Town"];
    const forward = await projectGtfsTopology([buildArchive(trips)], config);
    const reversed = await projectGtfsTopology([buildArchive([...trips].reverse())], config);
    const canonicalStops = (topology: Awaited<ReturnType<typeof projectGtfsTopology>>) =>
      topology.route_stops
        .map(({ stop_sequence, stop_id }) => [Number(stop_sequence), String(stop_id)] as const)
        .sort(([left], [right]) => left - right);

    expect(forward.route_shapes).toEqual([]);
    expect(canonicalStops(forward)).toEqual([
      [1, "a1"],
      [2, "a2"],
      [3, "a3"],
    ]);
    expect(canonicalStops(reversed)).toEqual(canonicalStops(forward));
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("no shape"),
      expect.objectContaining({
        agencyId: "sample",
        routeId: "r",
        directionId: 0,
        tripId: "a-long",
      }),
    );
    expect(warning).toHaveBeenCalledTimes(2);
  } finally {
    warning.mockRestore();
  }
});

it("records a new feed hash whose rows already match, so the feed reads as applied", async () => {
  const topology = await projectGtfsTopology([topologyArchive()], config);
  const store = recordingStore(topology, { feedHash: "previous", tableHashes: {} });
  const input = { agencyId: "sample", topology, store, verifyDestination: true };

  expect(
    await reconcileSeedTopology({ ...input, feedHash: "previous", recordFeedHash: true }),
  ).toEqual({ outcome: "unchanged", writes: 0 });
  expect(await reconcileSeedTopology({ ...input, feedHash: "next", recordFeedHash: true })).toEqual(
    {
      outcome: "updated",
      writes: 2,
      movedStops: [],
    },
  );
  const [statements] = vi.mocked(store.commit).mock.calls[0];
  expect(statements[0]).toMatchObject({
    sql: expect.stringContaining("INSERT INTO seed_topology_meta"),
    values: ["sample", "next", expect.any(String)],
  });
});

it.each(["empty", "missing-stop", "missing-route"])(
  "invalid source projection %s cannot create a destructive plan",
  async (kind) => {
    const before = await projectGtfsTopology([topologyArchive()], config);
    const topology = { ...before };
    if (kind === "empty") topology.routes = [];
    if (kind === "missing-stop")
      topology.route_stops = [{ ...topology.route_stops[0], stop_id: "unknown" }];
    if (kind === "missing-route")
      topology.route_shapes = [{ ...topology.route_shapes[0], route_id: "unknown" }];
    const store = recordingStore(before);
    await expect(
      reconcileSeedTopology({ agencyId: "sample", topology, feedHash: "new", store }),
    ).rejects.toThrow(/Invalid|Missing|Empty/);
    expect(store.commit).not.toHaveBeenCalled();
  },
);

it("the keyed comparator normalizes unordered stop membership and rejects cross-agency rows", () => {
  const stop = { agency_id: "sample", id: "a", lat: 43, lon: -79, routes_json: '["a","b"]' };
  expect(
    compareSeedRows("stops", [stop], [{ ...stop, routes_json: '["b","a","b"]' }], "sample"),
  ).toEqual({ upserts: [], deletes: [] });
  expect(() =>
    compareSeedRows("stops", [{ ...stop, agency_id: "other" }], [stop], "sample"),
  ).toThrow(/Unscoped/);
});
