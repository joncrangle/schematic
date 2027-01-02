import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatRefreshSummary,
  HELD_BACK_EXIT,
  REFUSED_FEEDS_LIMIT,
  refreshAttention,
  refreshExitCode,
  refreshScheduleAssets,
} from "../../scripts/refresh-schedule-assets";
import { createRefreshTimings, measureStage } from "../../scripts/lib/refresh-timings";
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
  options: Partial<Parameters<typeof refreshScheduleAssets>[0]> = {},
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

it("skips a feed behind a limited login unless its logins are counted for everyone", async () => {
  const plain = provider("timetabled", true);
  const auth = {
    type: "token_login",
    loginUrl: "https://example.test/login",
    usernameSecretName: "FEED_EXAMPLE_USERNAME",
    secretName: "FEED_EXAMPLE_PASSWORD",
    responseTokenField: "UserToken",
    tokenField: "token",
    maxLoginsPerDay: 8,
  } as const;
  const behindLogin = {
    ...plain,
    staticTopology: {
      ...plain.staticTopology,
      feeds: [{ name: "GTFS", url: "https://example.test/gtfs", cacheFileName: "gtfs.zip", auth }],
    },
  };
  const read: string[] = [];
  const run = (sharesFeedLogins?: boolean) =>
    refreshScheduleAssets({
      root,
      providers: [behindLogin],
      now: NOW,
      stationData: applied,
      sharesFeedLogins,
      fetchArchives: async ({ id }) => {
        read.push(id);
        return { buffers: [Buffer.from(feed("20261220"))], failures: [] };
      },
    });

  expect((await run()).needsD1).toEqual(["timetabled"]);
  expect(read).toEqual([]);
  expect((await run(true)).needsD1).toBeUndefined();
  expect(read).toEqual(["timetabled"]);
});

it("only warns about an unreadable or cut-off feed and keeps its committed assets", async () => {
  await refresh(both("20261220"));
  const before = committed("timetabled");
  const today = new Date(NOW).toISOString().slice(0, 10).replaceAll("-", "");

  for (const unusable of [
    undefined,
    new TextEncoder().encode("<html>maintenance</html>"),
    feed(today),
  ]) {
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
  ["a week", "20261211", []],
  ["more than a week", "20261210", [{ agencyId: "timetabled", problem: "unreadable" }]],
])("lists an unreachable feed only late: %s after its calendar ended", async (_, end, listed) => {
  const available = { identified: feed("20270630") };

  await refresh(both(end));

  const result = await refresh(available as Record<string, Uint8Array>);

  expect(result.agencies.find((a) => a.agencyId === "timetabled")?.heldBack).toBeDefined();
  expect(refreshAttention(result, true).agencies).toEqual(listed);
  // Held back but not yet listed, it must not read as recovered.
  expect(refreshAttention(result, true).unchecked).toEqual(listed.length ? [] : ["timetabled"]);
  expect(refreshExitCode(result)).toBe(0);
});

it("does not blame this host's network for feeds that arrive broken", async () => {
  await refresh(both("20261220"));
  const broken = new TextEncoder().encode("<html>maintenance</html>");

  const result = await refresh({ timetabled: broken, identified: broken });

  expect(refreshExitCode(result)).toBe(0);
});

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

  it("lists an owned feed unreadable for three weeks, even without service dates", async () => {
    await refresh(both("20270630"));

    const result = await refresh(
      { identified: feed("20270630") },
      { ...applied, feedFailed: () => 21, feedRead: vi.fn() },
    );

    expect(result.agencies.find((a) => a.agencyId === "timetabled")?.heldBack).toContain(
      "unreadable for 21 days",
    );
    expect(refreshAttention(result, true).agencies).toEqual([
      { agencyId: "timetabled", problem: "unreadable" },
    ]);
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

  it("records nothing about a republished feed a morning run cannot read or reach", async () => {
    await refresh(both("20270630"));
    const recorded = { feedFailed: vi.fn(() => 21), notReached: vi.fn(), feedRead: vi.fn() };
    const station = { ...applied, ...recorded, due: () => "republished" as const };

    for (const options of [{}, { deadline: 0 }]) {
      const result = await refresh({ identified: feed("20270630") }, station, {
        stationDataOnly: true,
        ...options,
      });
      expect(refreshExitCode(result)).toBe(0);
    }
    for (const record of Object.values(recorded)) expect(record).not.toHaveBeenCalled();
  });

  it("fails when a run past its deadline did not reach a due feed", async () => {
    const end = "20270630";
    const due = (id: string) => id === "timetabled" && ("pending" as const);

    await refresh(both(end));

    const result = await refresh(
      { timetabled: changedFeed(), identified: feed(end) },
      { ...applied, due: (candidate) => due(candidate.manifest.id) },
      { deadline: 0 },
    );

    expect(result.agencies.find((a) => a.agencyId === "timetabled")?.tolerated).toBeUndefined();
    expect(refreshExitCode(result)).toBe(HELD_BACK_EXIT);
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
});

it.each([["more assets than one refresh may read", manyTrips(9000, 800, 1), "read budget"]])(
  "holds back an agency with %s and publishes the rest",
  async (_, oversized, expected) => {
    await refresh(both("20261220"));
    const before = committed("timetabled");

    const result = await refresh({ timetabled: oversized, identified: manyTrips(2, 4, 1) });

    expect(committed("timetabled")).toEqual(before);
    expect(result.agencies.map((a) => [a.agencyId, a.changed])).toEqual([
      ["identified", ["alert identities"]],
      ["timetabled", []],
    ]);
    expect(refreshAttention(result, true).agencies).toEqual([
      { agencyId: "timetabled", problem: "rejected" },
    ]);
    expect(refreshExitCode(result)).toBe(0);
    const summary = formatRefreshSummary(result).join("\n");
    const [, held] = summary.split("held back");
    expect(held).toContain("timetabled: ");
    expect(held).toContain(expected);
    expect(held).toContain("calendar ends 2026-12-20");
    expect(held).not.toContain("identified");
    // The oversized feeds are megabytes, which takes a loaded runner past the default timeout.
  },
  30_000,
);

it("sums time by stage without waits between them, and ranks agencies without downloads", async () => {
  let now = 0;
  const spend = async (seconds: number) => void (now += seconds * 1_000);
  const timings = createRefreshTimings(() => now);
  for (let index = 1; index <= 12; index++)
    await timings.agency(`agency-${index}`, async () => {
      // The quickest agency has the longest download.
      await measureStage("download", () => spend(13 - index));
      await spend(5);
      await measureStage("projection", async () => {
        await spend(index);
        await measureStage("D1 reads", () => spend(2));
        await measureStage("publishing", async () => {
          await spend(3);
          // Peers' tables are read side by side.
          await Promise.all([1, 1].map((s) => measureStage("D1 reads", () => spend(s))));
        });
      });
    });

  const [totals, heading, ...slowest] = timings.summary();
  expect(totals).toBe(
    "Refresh time: 5m 0s for 12 agencies; projection 1m 18s, D1 reads 48s, publishing 36s; download with waiting 1m 18s",
  );
  expect(heading).toBe("Slowest agencies, downloads aside (10):");
  expect(slowest).toHaveLength(10);
  expect(slowest[0]).toBe(
    "  agency-12: 19s; projection 12s, D1 reads 4s, publishing 3s; download with waiting 1s",
  );
});

it("rechecks the queued writes last, and counts D1 reads made for every agency", async () => {
  let now = 0;
  const timings = createRefreshTimings(() => now);
  const read = (seconds: number) =>
    measureStage("D1 reads", async () => void (now += seconds * 1_000));
  const steps: string[] = [];

  await refresh(
    both("20270630"),
    {
      ...applied,
      findDue: async () => read(4),
      prepare: async ({ config }) => (steps.push(config.id), { status: "current" }),
      finish: async () => (steps.push("finish"), read(3)),
    },
    { stationDataOnly: true, timings },
  );

  expect(steps).toEqual([expect.any(String), expect.any(String), "finish"]);
  expect(timings.summary()[0]).toContain("for 2 agencies; projection 0s, D1 reads 7s,");
});

it.each(["rejected", "shrunk"] as const)("fails when many feeds are %s in one run", (problem) => {
  const rejected = (count: number) => ({
    noFeedRead: false,
    agencies: Array.from({ length: count }, (_, index) => ({
      agencyId: `agency-${index}`,
      readsSchedules: false,
      changed: [],
      heldBack: "broken",
      problem,
    })),
  });

  expect(refreshExitCode(rejected(REFUSED_FEEDS_LIMIT - 1))).toBe(0);
  expect(refreshExitCode(rejected(REFUSED_FEEDS_LIMIT))).toBe(HELD_BACK_EXIT);
});
