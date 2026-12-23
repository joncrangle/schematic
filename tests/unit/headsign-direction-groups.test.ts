import { describe, expect, it } from "vitest";

import { projectGtfsTopology } from "~/infrastructure/gtfs/staticTopology";
import type { GtfsProjectionConfig } from "~/infrastructure/gtfs/config";
import { gtfsZip } from "../helpers/gtfsArchive";

/**
 * A direction is a way of travel, not a destination.
 *
 * A rider standing at a station waits for the next train going one way and the
 * next going the other. Grouping seeded rows per headsign gave one row per
 * destination instead, so a GO station offered eight rows on a single line and
 * a bus route offered one per branch with the same terminal repeated. Grouping
 * is per `direction_id`, which is what the operator states as the direction of
 * travel; the headsign names the group.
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

describe("feeds that state no direction_id", () => {
  it("splits trips whose shapes run opposite ways into two directions", async () => {
    // One route runs both ways under one name, as an evening routing does, and
    // the feed publishes no direction_id. One group would put northbound and
    // southbound departures in a single row labelled by whichever shape won.
    const topology = await projectGtfsTopology(
      [
        gtfsZip({
          "routes.txt": route("30"),
          "trips.txt": csv([
            ["route_id", "service_id", "trip_id", "trip_headsign", "shape_id"],
            ["30", "1", "up-1", "Uptown", "north"],
            ["30", "1", "up-2", "Uptown", "north"],
            ["30", "1", "down-1", "Downtown", "south"],
          ]),
          "stops.txt": STOPS,
          "stop_times.txt": stopsFor([
            ["up-1", ["A", "C"]],
            ["up-2", ["A", "C"]],
            ["down-1", ["C", "A"]],
          ]),
          "shapes.txt": [
            shape("north", ["43.5", "43.7"]),
            shape("south", ["43.7", "43.5"]).split("\n").slice(1).join("\n"),
          ].join(""),
        }),
      ],
      config,
    );

    const directions = Object.fromEntries(
      (topology.route_direction_trips ?? []).map((row) => [
        row.direction_id,
        JSON.parse(String(row.trip_ids)),
      ]),
    );
    expect(directions).toEqual({ 0: ["up-1", "up-2"], 1: ["down-1"] });
    expect(
      (topology.route_shapes ?? []).map((row) => [row.direction_id, row.headsign]).sort(),
    ).toEqual([
      [0, "Uptown"],
      [1, "Downtown"],
    ]);
  });
});
