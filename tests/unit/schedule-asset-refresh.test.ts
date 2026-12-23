import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatRefreshSummary,
  HELD_BACK_EXIT,
  refreshExitCode,
  refreshScheduleAssets,
} from "../../scripts/refresh-schedule-assets";
import { MAX_REFRESH_ASSET_READS } from "~/infrastructure/gtfs/schedules/artifacts";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import type {
  StationDataDecision,
  StationDataRefresher,
} from "../../scripts/lib/station-data-refresh";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";

const NOW = Date.parse("2026-12-18T09:00:00Z");

function feed(end: string, extra: Record<string, string> = {}): Uint8Array {
  return gtfsZip({
    "routes.txt": "route_id,route_short_name,route_type\nR,1,3\n",
    "trips.txt": "route_id,service_id,trip_id,direction_id\nR,S,T,0\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nP,Platform,43,-79\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,arrival_time,departure_time\nT,P,1,08:00:00,08:00:00\n",
    "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS,1,1,1,1,1,1,1,20260101,${end}\n`,
    ...extra,
  });
}

const provider = (id: string, readsSchedules: boolean) =>
  makeTestProvider({
    id,
    modes: ["bus"],
    stationService: { routeType: "bus" },
    realtime: {
      feeds: [
        {
          kind: "trip_updates",
          url: "https://example.test/trips",
          format: "protobuf",
          ...(readsSchedules ? { predictionTimeSource: "static-with-delay" as const } : {}),
        },
      ],
    },
  });

const providers = [provider("timetabled", true), provider("identified", false)];
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "schedule-refresh-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** D1 already holds every feed these cases serve. */
const applied: StationDataRefresher = {
  owns: () => true,
  prepare: async () => ({ status: "current" }),
};

/** Serves each agency the given archive; an agency without one is unreachable. */
const refresh = (
  archives: Record<string, Uint8Array>,
  stationData: StationDataRefresher = applied,
  options: { stationDataOnly?: boolean; deadline?: number } = {},
) =>
  refreshScheduleAssets({
    root,
    providers,
    now: NOW,
    stationData,
    ...options,
    fetchArchives: async (config) => {
      const archive = archives[config.id];
      if (!archive) throw new Error("HTTP 503");
      return { buffers: [Buffer.from(archive)], failures: [] };
    },
  });
const catalog = (name: string) => readFileSync(join(root, "src/generated", name), "utf8");
/** One agency's catalog entries and asset file contents, as committed. */
const committed = (id: string) =>
  ["gtfs-schedules", "alert-identities"].map((kind) => {
    const directory = join(root, "public/generated", kind, id);
    return {
      entry: JSON.stringify(JSON.parse(catalog(`${kind}.json`)).agencies[id]),
      files: readdirSync(directory)
        .sort()
        .map((name) => [name, readFileSync(join(directory, name), "utf8")]),
    };
  });
const both = (end: string, extra?: Record<string, string>) => ({
  timetabled: feed(end, extra),
  identified: feed(end, extra),
});

it("reports a change only when a feed changes what gets published", async () => {
  const first = await refresh(both("20261220"));
  expect(first.agencies.map((a) => [a.agencyId, a.changed])).toEqual([
    ["identified", ["alert identities"]],
    ["timetabled", ["schedule packs", "alert identities"]],
  ]);
  const published = [catalog("gtfs-schedules.json"), catalog("alert-identities.json")];

  const repackaged = await refresh(both("20261220", { "feed_info.txt": "rebuilt" }));
  expect(repackaged.agencies.flatMap((a) => a.changed)).toEqual([]);
  expect([catalog("gtfs-schedules.json"), catalog("alert-identities.json")]).toEqual(published);

  const extended = await refresh(both("20270630"));
  expect(extended.agencies.find((a) => a.agencyId === "timetabled")).toMatchObject({
    changed: ["schedule packs"],
    lastServiceDate: "2027-06-30",
  });
  expect(extended.agencies.find((a) => a.agencyId === "timetabled")?.expiry).toBeUndefined();
});

it("separates a calendar the operator has not replaced from one this run rebuilt", async () => {
  await refresh({ timetabled: feed("20261220"), identified: feed("20270630") });
  const unchanged = await refresh({
    timetabled: feed("20261220"),
    identified: feed("20261201"),
  });

  const summary = formatRefreshSummary(unchanged).join("\n");
  const [, notPublished] = summary.split("Operator has not published a newer calendar");
  expect(notPublished).toContain("timetabled");
  expect(notPublished).toContain("identified");
  expect(unchanged.agencies.find((a) => a.agencyId === "identified")?.expiry).toContain("ended");
});

it("only warns about an unreadable feed and keeps its committed assets", async () => {
  await refresh(both("20261220"));
  const before = committed("timetabled");

  for (const unusable of [undefined, new TextEncoder().encode("<html>maintenance</html>")]) {
    const result = await refresh({
      ...(unusable ? { timetabled: unusable } : {}),
      identified: feed("20270630", {
        "trips.txt": "route_id,service_id,trip_id\nR,S,N\n",
        "stop_times.txt": "trip_id,stop_id,stop_sequence\nN,P,1\n",
      }),
    });
    expect(result.agencies.find((a) => a.agencyId === "timetabled")).toMatchObject({
      changed: [],
      heldBack: expect.any(String),
      lastServiceDate: "2026-12-20",
    });
    expect(committed("timetabled")).toEqual(before);
    expect(refreshExitCode(result)).toBe(0);
    expect(formatRefreshSummary(result).join("\n")).toContain("WARNING: held back");
  }
});

it.each([
  ["its committed calendar has ended", "20261217", { identified: feed("20270630") }],
  ["no agency's feed can be read", "20261220", {}],
])("fails on an unreachable feed when %s", async (_, end, available) => {
  await refresh(both(end));

  const result = await refresh(available as Record<string, Uint8Array>);

  expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
});

it("does not blame this host's network for feeds that arrive broken", async () => {
  await refresh(both("20261220"));
  const broken = new TextEncoder().encode("<html>maintenance</html>");

  const result = await refresh({ timetabled: broken, identified: broken });

  expect(refreshExitCode(result)).toBe(0);
});

/** A feed with `count` trips whose ids are `width` characters long. */
function manyTrips(count: number, width: number, calls: number): Uint8Array {
  const ids = Array.from({ length: count }, (_, i) => String(i).padStart(width, "t"));
  const times = ids.flatMap((id) =>
    Array.from({ length: calls }, (_, i) => `${id},P,${i + 1},08:00:00,08:00:00\n`),
  );
  return feed("20270630", {
    "trips.txt": `route_id,service_id,trip_id,direction_id\n${ids.map((id) => `R,S,${id},0\n`).join("")}`,
    "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${times.join("")}`,
  });
}

it("fits a large agency's packs and trip partitions within one refresh's reads", async () => {
  // At the preferred sizes this feed needs thirty-two trip partitions beside its packs.
  const result = await refresh({ timetabled: manyTrips(2000, 800, 1) });

  expect(result.agencies.find((a) => a.agencyId === "timetabled")?.heldBack).toBeUndefined();
  const { packs } = JSON.parse(catalog("gtfs-schedules.json")).agencies.timetabled;
  const { tripBuckets } = JSON.parse(catalog("alert-identities.json")).agencies.timetabled;
  expect(packs.length + tripBuckets).toBeLessThanOrEqual(MAX_REFRESH_ASSET_READS);
});

it.each([
  ["a trip too large for one pack", manyTrips(1, 1, 30_000), "Static trip cannot fit"],
  ["more assets than one refresh may read", manyTrips(9000, 800, 1), "read budget"],
])("holds back an agency with %s and publishes the rest", async (_, oversized, expected) => {
  await refresh(both("20261220"));
  const before = committed("timetabled");

  const result = await refresh({ timetabled: oversized, identified: manyTrips(2, 4, 1) });

  expect(committed("timetabled")).toEqual(before);
  expect(result.agencies.map((a) => [a.agencyId, a.changed])).toEqual([
    ["identified", ["alert identities"]],
    ["timetabled", []],
  ]);
  expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
  const summary = formatRefreshSummary(result).join("\n");
  const [, held] = summary.split("held back");
  expect(held).toContain("timetabled: ");
  expect(held).toContain(expected);
  expect(held).toContain("calendar ends 2026-12-20");
  expect(held).not.toContain("identified");
  // The oversized feeds are megabytes, which takes a loaded runner past the default timeout.
}, 30_000);

describe("station data", () => {
  const stationFile = () => join(root, "station.json");
  const owning = (decision: () => StationDataDecision): StationDataRefresher => ({
    owns: (candidate) => candidate.manifest.id === "timetabled",
    prepare: async () => decision(),
  });
  const changedFeed = () =>
    feed("20270630", {
      "trips.txt": "route_id,service_id,trip_id,direction_id\nR,S,N,0\n",
      "stop_times.txt":
        "trip_id,stop_id,stop_sequence,arrival_time,departure_time\nN,P,1,08:00:00,08:00:00\n",
    });

  it("keeps its committed assets, and their expiry warning, until the feed takes effect", async () => {
    await refresh(both("20261220"));
    const before = committed("timetabled");

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed("20261220") },
      owning(() => ({ status: "pending", effective: "2026-12-21", lastServiceDate: "20261220" })),
    );

    expect(committed("timetabled")).toEqual(before);
    expect(result.agencies.find((a) => a.agencyId === "timetabled")).toMatchObject({
      changed: [],
      pending: "2026-12-21",
      expiry: expect.stringContaining("ends soon"),
    });
    expect(refreshExitCode(result)).toBe(0);
    expect(formatRefreshSummary(result).join("\n")).toContain(
      "timetabled: takes effect 2026-12-21; current last service date 2026-12-20 (Static GTFS calendar ends soon",
    );
  });

  it("keeps the committed assets of a feed in effect deferred by the D1 budget, without failing", async () => {
    await refresh(both("20261220"));
    const before = committed("timetabled");

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed("20261220") },
      owning(() => ({ status: "deferred", reason: "D1 write of 900 rows does not fit" })),
    );

    expect(committed("timetabled")).toEqual(before);
    expect(refreshExitCode(result)).toBe(0);
    expect(formatRefreshSummary(result).join("\n")).toContain(
      "timetabled: D1 write of 900 rows does not fit",
    );
  });

  it("refreshes only agencies with a due pending feed in a morning run", async () => {
    const prepare = vi.fn(async () => ({ status: "current" }) as const);

    const result = await refresh(
      both("20261220"),
      {
        owns: () => true,
        due: (candidate) => candidate.manifest.id === "timetabled" && "pending",
        prepare,
      },
      { stationDataOnly: true },
    );

    expect(result.agencies.map((a) => a.agencyId)).toEqual(["timetabled"]);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "a pending feed now in effect before a waiting one",
      { identified: "pending", timetabled: "waiting" },
    ],
    ["a waiting feed before the rest of the queue", { identified: "waiting" }],
  ] as const)("prepares %s", async (_case, queued: Record<string, "pending" | "waiting">) => {
    const order: string[] = [];

    await refresh(both("20261220"), {
      owns: () => true,
      due: (candidate) => queued[candidate.manifest.id] ?? false,
      prepare: async ({ config }) => {
        order.push(config.id);
        return { status: "current" };
      },
    });

    expect(order).toEqual(["identified", "timetabled"]);
  });

  it("fails once an owned feed has been unreadable for three weeks, even without service dates", async () => {
    await refresh(both("20270630"));

    const result = await refresh(
      { identified: feed("20270630") },
      { ...applied, feedFailed: () => 21, feedRead: vi.fn() },
    );

    expect(result.agencies.find((a) => a.agencyId === "timetabled")?.heldBack).toContain(
      "unreadable for 21 days",
    );
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
  });

  it("queues the agencies a run past its deadline did not reach, and only warns", async () => {
    await refresh(both("20270630"));
    const before = committed("timetabled");
    const notReached = vi.fn();

    const result = await refresh(
      { timetabled: changedFeed(), identified: changedFeed() },
      { ...applied, notReached },
      { deadline: 0 },
    );

    expect(committed("timetabled")).toEqual(before);
    expect(result.agencies.every((a) => a.notReached && a.tolerated)).toBe(true);
    expect(notReached.mock.calls.map(([id]) => id).sort()).toEqual(["identified", "timetabled"]);
    expect(refreshExitCode(result)).toBe(0);
    expect(formatRefreshSummary(result).join("\n")).toContain(
      "not reached before the run's deadline",
    );
  });

  it.each([
    ["a due feed", "20270630", (id: string) => id === "timetabled" && ("pending" as const)],
    ["a calendar about to end", "20261220", () => false as const],
  ])("fails when a run past its deadline did not reach %s", async (_case, end, due) => {
    await refresh(both(end));

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed(end) },
      { ...applied, due: (candidate) => due(candidate.manifest.id) },
      { deadline: 0 },
    );

    expect(result.agencies.find((a) => a.agencyId === "timetabled")?.tolerated).toBeUndefined();
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
  });

  it("logs the day's D1 usage once each run, even with nothing due", async () => {
    const start = vi.fn(async () => {});

    await refresh(
      both("20270630"),
      { ...applied, start, due: () => false },
      { stationDataOnly: true },
    );

    expect(start).toHaveBeenCalledOnce();
  });

  it("reports a failed D1 read by its redacted reason only", async () => {
    await refresh(both("20261220"));

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed("20261220") },
      owning(() => {
        throw new RemoteCommandError({
          message: "Wrangler exited with code 1\nstderr:\nAuthorization: Bearer secret-token-value",
          reason: "Wrangler exit 1: [redacted]",
        });
      }),
    );

    const summary = formatRefreshSummary(result).join("\n");
    expect(summary).toContain("Wrangler exit 1: [redacted]");
    expect(summary).not.toContain("secret-token-value");
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
  });

  it("skips an agency that needs station data when D1 is not configured", async () => {
    const skipped = makeTestProvider({
      id: "feed-applied",
      staticTopology: {
        source: "nextbus",
        agencySlug: "feed-applied",
        feeds: [{ name: "Feed", url: "https://example.test/feed.zip", cacheFileName: "f.zip" }],
      },
    });
    const fetchArchives = vi.fn(async () => ({
      buffers: [Buffer.from(feed("20261220"))],
      failures: [],
    }));

    const result = await refreshScheduleAssets({
      root,
      providers: [skipped],
      now: NOW,
      fetchArchives,
    });

    expect(fetchArchives).not.toHaveBeenCalled();
    expect(result.agencies).toEqual([]);
    expect(formatRefreshSummary(result).join("\n")).toContain("station data needs --d1-config");
  });

  it("publishes station data with the alert identities and queues the D1 write", async () => {
    await refresh(both("20261220"));
    writeFileSync(stationFile(), "old");
    const record = vi.fn();

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed("20261220") },
      owning(() => ({
        status: "apply",
        files: [stationFile()],
        apply: async () => (writeFileSync(stationFile(), "new"), true),
        record,
      })),
    );

    expect(result.agencies.find((a) => a.agencyId === "timetabled")?.changed).toEqual(
      expect.arrayContaining(["alert identities", "station data"]),
    );
    expect(readFileSync(stationFile(), "utf8")).toBe("new");
    expect(record).toHaveBeenCalledOnce();
  });

  it("restores the station files and assets together when applying fails", async () => {
    await refresh(both("20261220"));
    writeFileSync(stationFile(), "old");
    const before = committed("timetabled");
    const record = vi.fn();

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed("20261220") },
      owning(() => ({
        status: "apply",
        files: [stationFile()],
        apply: async () => {
          writeFileSync(stationFile(), "partial");
          throw new Error("interchange compile failed");
        },
        record,
      })),
    );

    expect(readFileSync(stationFile(), "utf8")).toBe("old");
    expect(committed("timetabled")).toEqual(before);
    expect(record).not.toHaveBeenCalled();
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
  });
});
