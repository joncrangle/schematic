import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import { INVENTED_CALENDAR_DATES } from "~/infrastructure/gtfs/schedules/artifacts";
import { createInvocationBudget } from "~/infrastructure/http/InvocationIo";
import type { D1DatabaseBinding } from "~/infrastructure/storage/RuntimeBindings";
import {
  createD1SeedSyncStore,
  syncSeedTopology,
} from "~/infrastructure/storage/surfaceStore/seedSync";
import { agencyRouteDays } from "~/services/agencyRouteDays";
import { makeTestManifest } from "../helpers/agency-fixtures";
import { gtfsZip } from "../helpers/gtfsArchive";
import { createMemoryD1 } from "../helpers/memoryD1";

const WEEKDAYS = "1,1,1,1,1,0,0";
const DAILY = "1,1,1,1,1,1,1";
/** One trip per service: route, service, first departure. */
const feed = (
  trips: readonly (readonly [route: string, service: string, start: string])[],
  calendars: readonly string[],
  files: Record<string, string> = {},
) =>
  gtfsZip({
    "routes.txt": `route_id,agency_id,route_type\n${[...new Set(trips.map(([route]) => route))]
      .map((route) => `${route},${route === "other" ? "neighbour" : "ours"},3\n`)
      .join("")}`,
    "trips.txt": `route_id,service_id,trip_id\n${trips
      .map(([route, service], index) => `${route},${service},t${index}\n`)
      .join("")}`,
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\ns,Stop,43,-79\n",
    "stop_times.txt": `trip_id,stop_id,stop_sequence,departure_time\n${trips
      .map(([, , start], index) => `t${index},s,1,${start}\n`)
      .join("")}`,
    "calendar.txt": `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${calendars.join("\n")}\n`,
    ...files,
  });

const config = {
  id: "fictional",
  routeTypes: new Set([3]),
  routeIdField: "id" as const,
  defaultColor: "#123456",
  defaultTextColor: "#FFFFFF",
  sourceAgencyIds: ["ours"],
  feedIdentities: [{ idNamespace: "a" }, { idNamespace: "b" }],
};
const manifest = { ...makeTestManifest(), id: "fictional" };
const archives = [
  feed(
    [
      ["weekday", "wk", "08:00:00"],
      ["other", "daily", "08:00:00"],
      ["night", "daily", "24:30:00"],
      ["frequent", "daily", "00:00:00"],
      ["frequent-night", "daily", "00:00:00"],
      ["seasonal", "summer", "08:00:00"],
      ["orphan", "unlisted", "08:00:00"],
    ],
    [
      `wk,${WEEKDAYS},20260901,20270131`,
      `daily,${DAILY},20260901,20270131`,
      `summer,${DAILY},20260601,20260930`,
    ],
    {
      "calendar_dates.txt": "service_id,date,exception_type\nwk,20261228,2\nwk,20261226,1\n",
      "frequencies.txt":
        "trip_id,start_time,end_time,headway_secs\nt3,06:00:00,22:00:00,600\nt4,24:10:00,26:00:00,600\n",
    },
  ),
  // The same IDs in a second feed are other routes on other days.
  feed([["weekday", "wk", "08:00:00"]], [`wk,0,0,0,0,0,0,1,20260901,20270131`]),
];

async function seeded(projected = archives) {
  const db = await createMemoryD1();
  const store = createD1SeedSyncStore(db);
  const sync = () =>
    syncSeedTopology({
      config,
      store,
      archives: async () => projected,
      allowInitialSeed: true,
      now: () => Date.parse("2026-12-24T12:00:00Z"),
      log: { warn: () => {} },
    });
  await sync();
  return { db, sync };
}

const read = async (db: D1DatabaseBinding, agency = manifest, budget = createInvocationBudget(1)) =>
  Effect.runPromise(agencyRouteDays(agency, 0, budget, async () => db)());

describe("the stored days each route runs", () => {
  it("reads back each route's own days, and nothing it can't tell", async () => {
    const days = await read((await seeded()).db);
    const week = ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"];
    const runs = (route: string) => week.map((date) => days.get(route)?.(date));

    expect(runs("a:weekday")).toEqual([true, true, true, false, false]);
    expect(runs("b:weekday")).toEqual([false, false, false, true, false]);
    expect(runs("a:frequent")).toEqual([true, true, true, true, true]);
    // Past its calendar, a route's days are unknown rather than none.
    expect(runs("a:seasonal")).toEqual(week.map(() => undefined));
    expect(days.get("a:weekday")!("2027-02-01")).toBeUndefined();
    // Another agency's route, one that leaves after midnight, and one with no calendar.
    expect([...days.keys()].sort()).toEqual(["a:frequent", "a:seasonal", "a:weekday", "b:weekday"]);
  });

  it("lets a recorded closure win over a calendar that lists the day as normal", async () => {
    const url = "https://example.com";
    const days = await read((await seeded()).db, {
      ...manifest,
      alertInterpretation: {
        statedClosures: [
          { date: "2026-12-25", text: "Closed.", url },
          { date: "2026-12-26", text: "No weekday route.", url, routeIds: ["a:weekday"] },
        ],
      },
    });
    const runs = (route: string) =>
      ["2026-12-24", "2026-12-25", "2026-12-26"].map((date) => days.get(route)!(date));

    expect(runs("a:weekday")).toEqual([true, false, false]);
    expect(runs("a:frequent")).toEqual([true, false, true]);
  });

  it("knows no days before the table or the agency's row exists", async () => {
    const { db } = await seeded();
    expect((await read(db, { ...manifest, id: "unseeded" })).size).toBe(0);
    await db.exec("DROP TABLE route_service_days");
    expect((await read(db)).size).toBe(0);
  });

  it("fails, so a later run tries again, when the run's queries are spent", async () => {
    const { db } = await seeded();
    await expect(read(db, manifest, createInvocationBudget(0))).rejects.toThrow();
  });

  it("ignores the calendar we invent for a vendor that has none", async () => {
    const topology = await projectGtfsTopology(
      [feed([["R", "ALL", "08:00:00"]], [`ALL,${DAILY},${INVENTED_CALENDAR_DATES.join(",")}`])],
      { ...config, feedIdentities: undefined },
    );
    expect(topology.route_service_days).toEqual([
      { agency_id: "fictional", days: '{"calendars":[],"routes":{}}' },
    ]);
  });

  it("adds the row to an agency whose feed was applied before days were stored, once", async () => {
    const { db, sync } = await seeded();
    await db.exec("DROP TABLE route_service_days");
    await db.exec(
      "UPDATE seed_topology_meta SET table_hashes_json = json_remove(table_hashes_json, '$.route_service_days')",
    );
    expect(await createD1SeedSyncStore(db).readTable("route_service_days", "fictional")).toEqual(
      [],
    );
    // One row, then the two stamps that record it.
    expect(await sync()).toMatchObject({ outcome: "updated", writes: 3 });
    expect((await read(db)).size).toBe(4);
    expect(await sync()).toEqual({ outcome: "unchanged", writes: 0 });
  });
});
