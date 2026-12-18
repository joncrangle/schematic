import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  formatRefreshSummary,
  refreshExitCode,
  refreshScheduleAssets,
} from "../../scripts/refresh-schedule-assets";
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

/** Serves each agency the given archive; an agency without one is unreachable. */
const refresh = (archives: Record<string, Uint8Array>) =>
  refreshScheduleAssets({
    root,
    providers,
    now: NOW,
    fetchArchives: async (config) => {
      const archive = archives[config.id];
      if (!archive) throw new Error("HTTP 503");
      return { buffers: [Buffer.from(archive)], failures: [] };
    },
  });
const catalog = (name: string) => readFileSync(join(root, "src/generated", name), "utf8");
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

it("keeps the committed assets of an unreadable feed and refreshes the rest", async () => {
  await refresh(both("20261220"));
  const before = JSON.parse(catalog("gtfs-schedules.json")).agencies.timetabled;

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
      failure: expect.any(String),
      lastServiceDate: "2026-12-20",
    });
    expect(JSON.parse(catalog("gtfs-schedules.json")).agencies.timetabled).toEqual(before);
    expect(refreshExitCode(result)).toBe(0);
  }
  expect(refreshExitCode(await refresh({}))).toBe(1);
});

it("fails the run when a feed no longer fits the schedule asset budget", async () => {
  const calls = Array.from({ length: 30_000 }, (_, i) => `T,P,${i + 1},08:00:00,08:00:00\n`).join(
    "",
  );
  const result = await refresh({
    timetabled: feed("20270630", {
      "stop_times.txt": `trip_id,stop_id,stop_sequence,arrival_time,departure_time\n${calls}`,
    }),
    identified: feed("20270630"),
  });

  expect(result.errors).toEqual([expect.stringContaining("timetabled")]);
  expect(refreshExitCode(result)).toBe(1);
});
