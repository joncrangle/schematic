import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { makeD1Reads } from "~/infrastructure/storage/surfaceStore/reads";
import { gtfsZip } from "../helpers/gtfsArchive";
import { createMemoryD1 } from "../helpers/memoryD1";

/**
 * A direction group is stored as one row holding every trip id it owns, rather
 * than one row per trip. That shape reduces the write cost of trip membership, and it is also the only join that
 * resolves direction for a feed publishing no `direction_id`, so a group that
 * loses or gains a trip id silently costs a rider their direction.
 *
 * Fixtures are shaped like real operator feeds: two directions on one route,
 * each with several trips.
 */
const config: GtfsProjectionConfig = {
  id: "test",
  routeTypes: new Set([3]),
  routeIdField: "short_name",
  defaultColor: "#000",
  defaultTextColor: "#fff",
};

const csv = (rows: readonly (readonly string[])[]) =>
  rows.map((row) => row.join(",")).join("\n") + "\n";

const STOPS = csv([
  ["stop_id", "stop_name", "stop_lat", "stop_lon"],
  ["A", "A", "43.5", "-80.5"],
  ["B", "B", "43.6", "-80.5"],
  ["C", "C", "43.7", "-80.5"],
]);

const route = (id: string) =>
  csv([
    ["route_id", "route_type", "route_short_name"],
    [id, "3", id],
  ]);

const shape = (id: string, lats: readonly string[]) =>
  csv([
    ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
    ...lats.map((lat, i) => [id, lat, "-80.5", String(i + 1)]),
  ]);

const stopsFor = (trips: readonly (readonly [string, readonly string[]])[]) =>
  csv([
    ["trip_id", "stop_id", "stop_sequence"],
    ...trips.flatMap(([tripId, stopIds]) =>
      stopIds.map((stopId, i) => [tripId, stopId, String(i + 1)]),
    ),
  ]);

/** One route, two directions, several trips each. */
async function twoDirectionTopology() {
  return projectGtfsTopology(
    [
      gtfsZip({
        "routes.txt": route("1"),
        "trips.txt": csv([
          ["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"],
          ["1", "1", "outbound-1", "Mount Pleasant", "0", "s0"],
          ["1", "1", "outbound-2", "Mount Pleasant", "0", "s0"],
          ["1", "1", "inbound-1", "Longbranch", "1", "s1"],
          ["1", "1", "inbound-2", "Longbranch", "1", "s1"],
        ]),
        "stops.txt": STOPS,
        "stop_times.txt": stopsFor([
          ["outbound-1", ["A", "B"]],
          ["outbound-2", ["A", "B"]],
          ["inbound-1", ["B", "C"]],
          ["inbound-2", ["B", "C"]],
        ]),
        "shapes.txt": [shape("s0", ["43.5", "43.6"]), shape("s1", ["43.6", "43.7"])].join(""),
      }),
    ],
    config,
  );
}

/** The reader as callers see it, over a database holding the projected rows. */
async function readDirections(
  topology: Awaited<ReturnType<typeof twoDirectionTopology>>,
  routeId: string,
  tripIds: readonly string[],
): Promise<Map<string, number>> {
  const db = await createMemoryD1();
  // The table's foreign key onto routes is enforced, and the seeder always
  // writes routes first, so the fixture establishes that same parent row.
  for (const route of topology.routes ?? [])
    await db
      .prepare(
        "INSERT INTO routes (agency_id, id, short_name, long_name, route_type, color, text_color) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        route.agency_id,
        route.id,
        route.short_name,
        route.long_name,
        route.route_type,
        route.color,
        route.text_color,
      )
      .run();
  for (const row of topology.route_direction_trips ?? [])
    await db
      .prepare(
        "INSERT INTO route_direction_trips (agency_id, route_id, direction_id, part, trip_ids) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(row.agency_id, row.route_id, row.direction_id, row.part, row.trip_ids)
      .run();
  return Effect.runPromise(
    makeD1Reads(db, { agencyId: "test" }).readDirectionsForTrips(routeId, tripIds),
  );
}

describe("direction group trip membership", () => {
  it("resolves every trip of both directions from one reader call", async () => {
    // The public seam: callers ask about trips spanning several groups and get
    // each trip's own direction back.
    const topology = await twoDirectionTopology();

    const directions = await readDirections(topology, "1", [
      "outbound-1",
      "inbound-1",
      "outbound-2",
      "inbound-2",
    ]);

    expect(directions.get("outbound-1")).toBe(0);
    expect(directions.get("outbound-2")).toBe(0);
    expect(directions.get("inbound-1")).toBe(1);
    expect(directions.get("inbound-2")).toBe(1);
  });
});
