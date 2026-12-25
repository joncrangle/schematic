import type { StaticGtfsFeed } from "~/agencies/types";
import { requestTripSparkJson } from "../realtime/tripspark/tripsparkHttp";
import { writeStoredArchive } from "./archiveWriter";

type Fields = Readonly<Record<string, unknown>>;

function record(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid TripSpark record");
  return value as Fields;
}
function rows(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid TripSpark array");
  return value;
}
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
function required(value: unknown, name: string): string {
  const found = text(value);
  if (!found) throw new Error(`Missing TripSpark ${name}`);
  return found;
}
function coordinate(value: unknown, limit: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit)
    throw new Error("Invalid TripSpark coordinate");
  return value;
}
const color = (value: unknown) => /^#([0-9a-f]{6})$/iu.exec(text(value))?.[1] ?? "";

const csv = (lines: readonly (readonly (string | number)[])[]) =>
  lines
    .map((line) => line.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(","))
    .join("\n") + "\n";

/**
 * Builds an archive from a rider site's own routes, for an operator that publishes no GTFS. Each
 * pattern is one untimed trip: topology only, never a departure. The site's keys change whenever
 * its timetable is published, so routes are known by their number and stops by their public code.
 */
export async function buildTripSparkArchive(options: {
  readonly feed: Pick<StaticGtfsFeed, "url" | "name"> & {
    readonly tripspark: NonNullable<StaticGtfsFeed["tripspark"]>;
  };
  readonly fetch: typeof fetch;
}): Promise<Uint8Array> {
  const { feed } = options;
  const site = { url: feed.url, sessionTokenArgument: feed.tripspark.sessionTokenArgument };
  const request = (path: string, body: Record<string, unknown> | URLSearchParams) =>
    requestTripSparkJson(site, path, { fetch: options.fetch }, body);

  const base = record(await request("/RouteMap/GetBaseData/", {}));
  const routes = new Map<string, readonly (string | number)[]>();
  const patterns = new Map<string, { routeId: string; direction: number; destination: string }>();
  // Newer sites ask by pattern and older ones by route; each ignores the other's keys.
  const wanted = new URLSearchParams();
  for (const value of rows(base.routes)) {
    const route = record(value),
      routeId = required(route.shortName, "route number");
    if (routes.has(routeId)) throw new Error(`TripSpark lists route ${routeId} twice`);
    wanted.append("routeKeys", required(route.key, "route key"));
    const directions = rows(route.directionList).map(record);
    if (directions.length > 2)
      throw new Error(`TripSpark route ${routeId} has over two directions`);
    directions.forEach((direction, index) => {
      for (const entry of rows(direction.patternList)) {
        const key = required(record(entry).key, "pattern key");
        wanted.append("patternKeys", key);
        patterns.set(key, { routeId, direction: index, destination: text(direction.destination) });
      }
    });
    routes.set(routeId, [
      routeId,
      "1",
      routeId,
      text(route.name),
      3,
      color(directions[0]?.lineColor),
      color(directions[0]?.textColor),
    ]);
  }

  const stops = new Map<string, readonly (string | number)[]>();
  const trips: (string | number)[][] = [],
    calls: (string | number)[][] = [],
    shapes: (string | number)[][] = [];
  const paths = rows(await request("/RouteMap/GetPatternPaths/", wanted))
    .map(record)
    // Older sites group the paths by route.
    .flatMap((path) =>
      path.patternPaths === undefined ? [path] : rows(path.patternPaths).map(record),
    );
  for (const path of paths) {
    const key = required(path.patternKey, "pattern key"),
      pattern = patterns.get(key);
    if (!pattern) throw new Error("TripSpark drew a pattern no route lists");
    // One left at the end was never drawn, and its route would lose those stops unnoticed.
    patterns.delete(key);
    const { routeId, direction } = pattern,
      called: { readonly code: string; readonly name: string }[] = [],
      line: (readonly [number, number])[] = [];
    for (const value of rows(path.patternPoints)) {
      const point = record(value),
        lat = coordinate(point.latitude, 90),
        lon = coordinate(point.longitude, 180);
      line.push([lat, lon]);
      if (point.stop == null) continue;
      const stop = record(point.stop),
        code = required(stop.stopCode, "stop code"),
        name = required(stop.name, "stop name");
      if (!stops.has(code)) stops.set(code, [code, code, name, lat, lon]);
      called.push({ code, name });
    }
    if (called.length < 2)
      throw new Error(`TripSpark route ${routeId} has a pattern without stops`);
    // Named by its stops, so republishing the same network leaves the archive unchanged.
    const last = called.at(-1)!,
      isLoop = called[0]!.code === last.code,
      tripId = [routeId, direction, ...called.map(({ code }) => code)].join(":");
    if (trips.some((trip) => trip[2] === tripId)) continue;
    trips.push([
      routeId,
      "TOPOLOGY",
      tripId,
      isLoop ? "" : pattern.destination || last.name,
      direction,
      tripId,
    ]);
    called.forEach(({ code }, index) =>
      calls.push([tripId, "00:00:00", "00:00:00", code, index + 1]),
    );
    line.forEach(([lat, lon], index) => shapes.push([tripId, lat, lon, index + 1]));
  }
  if (patterns.size) throw new Error(`TripSpark left ${patterns.size} patterns undrawn`);
  if (!trips.length) throw new Error("Empty TripSpark topology");

  const byId = (a: readonly (string | number)[], b: readonly (string | number)[]) =>
    String(a[0]).localeCompare(String(b[0]));
  return writeStoredArchive({
    "agency.txt": csv([
      ["agency_id", "agency_name", "agency_url", "agency_timezone"],
      ["1", feed.name ?? "MyRide", new URL(feed.url).origin, feed.tripspark.timeZone],
    ]),
    "routes.txt": csv([
      [
        "route_id",
        "agency_id",
        "route_short_name",
        "route_long_name",
        "route_type",
        "route_color",
        "route_text_color",
      ],
      ...[...routes.values()].sort(byId),
    ]),
    "trips.txt": csv([
      ["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"],
      ...trips,
    ]),
    "stop_times.txt": csv([
      ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
      ...calls,
    ]),
    "stops.txt": csv([
      ["stop_id", "stop_code", "stop_name", "stop_lat", "stop_lon"],
      ...[...stops.values()].sort(byId),
    ]),
    "shapes.txt": csv([
      ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
      ...shapes,
    ]),
  });
}
