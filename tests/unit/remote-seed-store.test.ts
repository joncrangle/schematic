import { expect, it, vi } from "vitest";
import {
  createRemoteSeedSyncStore,
  readD1RowsWrittenToday,
  renderSeedStatement,
  wranglerFailure,
} from "../../scripts/lib/remote-seed-store";
import { describeMissingHubStops } from "../../scripts/check-hub-stops";
import { openMemorySurfaceDb } from "../helpers/memoryD1";
import { assertSqlIdentifier } from "../../scripts/lib/gtfs-seeder-core";
import { SURFACE_SCHEMA_STATEMENTS } from "~/infrastructure/storage/surfaceStore/schema";

it("delta SQL escapes quotes and physical newlines without interpreting data as parameters", () => {
  expect(
    renderSeedStatement({
      sql: "INSERT INTO feed_metadata (agency_id, key, value) VALUES (?, ?, ?)",
      values: ["sample", "key", "what? 'quoted'\nnext"],
    }),
  ).toBe(
    "INSERT INTO feed_metadata (agency_id, key, value) VALUES ('sample', 'key', 'what? ''quoted''' || char(10) || 'next');",
  );
});

it("rejects unknown seed tables before building or running SQL", async () => {
  const runner = vi.fn(async () => "[]");
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: [],
    commandRunner: runner,
  });

  await expect(store.readTable("stops; DROP TABLE routes", "fictional-agency")).rejects.toThrow(
    "Unknown seed table stops; DROP TABLE routes",
  );
  expect(runner).not.toHaveBeenCalled();
});

it("rejects remote command results marked unsuccessful", async () => {
  const runner = vi.fn(async () =>
    JSON.stringify([{ success: false, results: [], error: "denied" }]),
  );
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: [],
    commandRunner: runner,
  });

  await expect(store.readLastSync("fictional-agency")).rejects.toThrow("Remote seed query failed");
  expect(runner).toHaveBeenCalledTimes(1);
});

it("rejects unsafe SQL identifier name-with-dash", () => {
  expect(() => assertSqlIdentifier("name-with-dash")).toThrow(/Unsafe SQL identifier/);
});

it("rejects a remote delta whose table and index writes exceed the batch budget", async () => {
  const runner = vi.fn(async () => "");
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: SURFACE_SCHEMA_STATEMENTS,
    commandRunner: runner,
    maxEstimatedWrites: 2,
  });
  await expect(
    store.commit([
      { sql: "INSERT INTO stops (agency_id, id) VALUES (?, ?)", values: ["sample", "a"] },
    ]),
  ).rejects.toThrow(/estimated.*3.*budget.*2/i);
  expect(runner).not.toHaveBeenCalled();
});

it.each([
  ["declared, before the live tables are read", undefined, 2],
  ["live, while its table still has a rowid", "CREATE TABLE route_stops (id TEXT PRIMARY KEY)", 3],
])("bills a row by the shape %s", async (_case, sql, writes) => {
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: SURFACE_SCHEMA_STATEMENTS,
    commandRunner: async () =>
      JSON.stringify([{ success: true, results: [{ type: "table", name: "route_stops", sql }] }]),
  });
  if (sql) await store.hasTopology("sample");

  expect(
    store.estimateWrites([
      { sql: "INSERT INTO route_stops (agency_id) VALUES (?)", values: ["a"] },
    ]),
  ).toBe(writes);
});

it.each([
  ["a known secret variable", "short-secret"],
  ["a bearer header", "Bearer abc.def"],
  ["a JWT", "eyJhbGciOi.eyJzdWIi.c2ln-bmF0"],
  ["a hex run", "0123456789abcdef0123456789abcdef"],
  ["an API token", "v1Jk_9aQx-Lm3TzR8pWc2NhY5bDf7GsK0eUoI4tA"],
  ["a base64 run", "QWxhZGRpbjpvcGVu/c2VzYW1lMTIzNDU2Nzg5"],
  ["an email address", "someone@example.com"],
])("redacts %s from the reason", (_case, secret) => {
  const { reason } = wranglerFailure(1, "", `rejected ${secret} by CLOUDFLARE_API_TOKEN`, {
    CLOUDFLARE_API_TOKEN: "short-secret",
  });

  expect(reason).toContain("rejected");
  expect(reason).toContain("by CLOUDFLARE_API_TOKEN");
  expect(reason).not.toContain(secret.replace("Bearer ", ""));
});

it("caps the reason without cutting a secret in half", () => {
  const { reason } = wranglerFailure(1, "", `${"word ".repeat(55)}${"a1".repeat(40)}`, {});

  expect(reason).toHaveLength(300);
  expect(reason).not.toContain("a1a1");
});

const usage = (status: number, body: unknown) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(body, { status }),
  );
const readUsage = (fetch: ReturnType<typeof usage>) =>
  readD1RowsWrittenToday({
    apiToken: "token",
    accountId: "account",
    now: Date.parse("2026-12-22T04:00:00Z"),
    fetch: fetch as unknown as typeof globalThis.fetch,
  });
const groups = (...rows: number[]) => ({
  data: {
    viewer: {
      accounts: [{ today: rows.map((rowsWritten) => ({ sum: { rowsWritten } })) }],
    },
  },
  errors: null,
});

it("sums today's D1 row writes across every database", async () => {
  const fetch = usage(200, groups(60_000, 4_000));

  expect(await readUsage(fetch)).toBe(64_000);
  const { query } = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
  expect(query).toContain('date_geq: "2026-12-22", date_leq: "2026-12-22"');
});

it.each([
  ["errors beside partial data", 200, { ...groups(5), errors: [{ message: "partial" }] }],
  ["an account-wide zero", 200, groups(0, 0)],
  ["a failed request", 403, groups(5)],
  ["no account data", 200, { data: { viewer: { accounts: [] } }, errors: null }],
])("refuses to report D1 usage from %s", async (_case, status, body) => {
  await expect(readUsage(usage(status, body))).rejects.toThrow(/D1 usage/);
});

it("rejects an unbudgeted index build over an existing remote table", async () => {
  const runner = vi.fn(async (args: readonly string[]) =>
    JSON.stringify([
      {
        success: true,
        results: args[args.indexOf("--command") + 1].includes("type = 'table'")
          ? [{ name: "stops" }]
          : [],
      },
    ]),
  );
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: SURFACE_SCHEMA_STATEMENTS,
    commandRunner: runner,
  });
  await expect(
    store.commit([
      { sql: "INSERT INTO stops (agency_id, id) VALUES (?, ?)", values: ["sample", "a"] },
    ]),
  ).rejects.toThrow(/Budget this index migration separately/);
  expect(runner.mock.calls.some(([args]) => args.includes("--file"))).toBe(false);
});

it("names the hub stops D1 lacks", async () => {
  const db = await openMemorySurfaceDb();
  db.exec(
    "INSERT INTO stops (agency_id, id, name, lat, lon, routes_json) VALUES ('alpha', '1', 'A', 0, 0, '[]'), ('beta', '2', 'B', 0, 0, '[]')",
  );
  const store = createRemoteSeedSyncStore({
    bindingName: "DB_TRANSIT",
    schema: [],
    commandRunner: async (args) =>
      JSON.stringify([{ success: true, results: db.prepare(args.at(-1)!).all() }]),
  });
  const hub = {
    id: "depot",
    endpoints: [
      { agencyId: "alpha", stationName: "Depot", feedStopIds: ["1", "2"] },
      { agencyId: "beta", stationName: "O'Hare", feedStopIds: ["2"] },
      { agencyId: "beta", stationName: "Kerb", feedStopIds: ["it's gone"] },
    ],
  };
  expect(await describeMissingHubStops([hub], store)).toEqual([
    "depot: alpha 2",
    "depot: beta it's gone",
  ]);
});
