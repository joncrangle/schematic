import { describe, expect, it, vi } from "vitest";
import { hashGtfsArchives } from "~/infrastructure/gtfs/staticTopology";
import { scheduleExpiryWarnings } from "~/infrastructure/gtfs/serviceExpiry";
import {
  syncSeedTopology,
  type SeedSyncStore,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { gtfsZip } from "../helpers/gtfsArchive";

const config = {
  id: "sample",
  routeTypes: new Set([3]),
  routeIdField: "id" as const,
  defaultColor: "#123456",
  defaultTextColor: "#FFFFFF",
};
const now = () => Date.parse("2030-06-10T04:00:00Z");

function archive(options: {
  calendar?: readonly (readonly [service: string, end: string])[];
  dates?: readonly (readonly [service: string, date: string, type: 1 | 2])[];
}): Uint8Array {
  return gtfsZip({
    "routes.txt": "route_id,route_type\nbus,3\nboat,4\n",
    "trips.txt": "route_id,trip_id,service_id\nbus,t1,weekly\nboat,t2,sailing\n",
    "stop_times.txt": "trip_id,stop_id,stop_sequence\nt1,1,1\nt2,2,1\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\n1,One,43,-79\n2,Two,43,-79\n",
    ...(options.calendar
      ? {
          "calendar.txt":
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n" +
            options.calendar.map(([id, end]) => `${id},1,1,1,1,1,1,1,20300101,${end}\n`).join(""),
        }
      : {}),
    ...(options.dates
      ? {
          "calendar_dates.txt":
            "service_id,date,exception_type\n" +
            options.dates.map((row) => `${row.join(",")}\n`).join(""),
        }
      : {}),
  });
}

// A matching hash is the case that matters: a publisher that never replaces its feed.
async function refresh(archives: readonly Uint8Array[]) {
  const feedHash = await hashGtfsArchives(archives, config);
  const store: SeedSyncStore = {
    hasTopology: async () => true,
    readLastSync: async () => null,
    recordSync: async () => {},
    readMeta: async () => ({ feedHash, tableHashes: {} }),
    readTable: async () => [],
    commit: async () => {},
  };
  const log = { warn: vi.fn() };
  const result = await syncSeedTopology({
    config,
    store,
    now,
    log,
    archives: async () => archives,
  });
  return { result, warnings: log.warn.mock.calls };
}

describe("topology refresh", () => {
  it.each([
    ["20300531", "Static GTFS calendar has ended", "2030-05-31", -10],
    ["20300610", "Static GTFS calendar ends soon", "2030-06-10", 0],
    ["20300624", "Static GTFS calendar ends soon", "2030-06-24", 14],
  ])("warns for a calendar ending %s", async (end, message, lastServiceDate, daysLeft) => {
    const { warnings } = await refresh([archive({ calendar: [["weekly", end]] })]);
    expect(warnings).toEqual([[message, { agencyId: "sample", lastServiceDate, daysLeft }]]);
  });

  it.each([
    ["the calendar runs past the window", [archive({ calendar: [["weekly", "20300625"]] })]],
    [
      "an added date runs past the window",
      [archive({ calendar: [["weekly", "20300612"]], dates: [["weekly", "20300801", 1]] })],
    ],
    [
      "a later feed runs past the window",
      [archive({ calendar: [["weekly", "20300612"]] }), archive({ calendar: [["weekly", "20300801"]] })],
    ],
    ["the feed publishes no calendar", [archive({})]],
  ])("stays quiet when %s", async (_, archives) => {
    expect((await refresh(archives)).warnings).toEqual([]);
  });

  it.each([
    [
      "a removed date",
      archive({ calendar: [["weekly", "20300612"]], dates: [["weekly", "20300801", 2]] }),
    ],
    [
      "another agency's service",
      archive({
        calendar: [
          ["weekly", "20300612"],
          ["sailing", "20300801"],
        ],
      }),
    ],
  ])("does not let %s extend the last service date", async (_, bytes) => {
    expect((await refresh([bytes])).warnings).toEqual([
      [
        "Static GTFS calendar ends soon",
        { agencyId: "sample", lastServiceDate: "2030-06-12", daysLeft: 2 },
      ],
    ]);
  });

  it("completes the refresh when the calendar cannot be read", async () => {
    const { result, warnings } = await refresh([
      archive({ dates: [["weekly", "20300612", 9 as 1]] }),
    ]);
    expect(result).toEqual({ outcome: "unchanged", writes: 0 });
    expect(warnings).toEqual([
      ["Static GTFS calendar could not be checked for expiry", { agencyId: "sample" }],
    ]);
  });
});

it("reports published schedules that have ended or end soon", () => {
  const agency = (to: string) => ({ serviceDates: { to } });
  expect(
    scheduleExpiryWarnings(
      { lapsed: agency("20300609"), closing: agency("20300611"), current: agency("20301231") },
      now(),
    ),
  ).toEqual([
    "Static GTFS calendar has ended (agency lapsed, last service date 2030-06-09, -1 days left)",
    "Static GTFS calendar ends soon (agency closing, last service date 2030-06-11, 1 days left)",
  ]);
});
