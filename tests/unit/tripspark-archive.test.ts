import { expect, it } from "vitest";
import { processArchiveCsv, readGtfsArchive } from "~/infrastructure/gtfs/archive";
import { buildTripSparkArchive } from "~/infrastructure/gtfs/tripsparkArchive";

const page = `<script>new Home.HomeViewModel(1, 2, 3, "${btoa("token")}", 5)</script>`;
const point = (stopCode?: string) => ({
  latitude: 43,
  longitude: -79,
  stop: stopCode ? { name: `Stop ${stopCode}`, stopCode } : null,
});
const base = {
  routes: [
    {
      key: "route-key",
      name: "Riverside",
      shortName: "Rt. 1",
      directionList: [
        { destination: "", lineColor: "#0000AA", patternList: [{ key: "loop" }] },
        { destination: "", lineColor: "#0000AA", patternList: [{ key: "line" }] },
      ],
    },
  ],
};
const loop = { patternKey: "loop", patternPoints: [point("A"), point(), point("B"), point("A")] };
const line = { patternKey: "line", patternPoints: [point("A"), point("C1")] };

async function build(host: string, paths: unknown) {
  const archive = await buildTripSparkArchive({
    feed: {
      url: `https://${host}.test`,
      tripspark: { timeZone: "America/Toronto", sessionTokenArgument: 3 },
    },
    fetch: (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("GetBaseData")) return Response.json(base);
      if (url.includes("GetPatternPaths")) return Response.json(paths);
      return new Response(page, { headers: { "Set-Cookie": "session=1; path=/" } });
    }) as typeof fetch,
  });
  const read = async (file: string, columns: readonly string[]) => {
    const found: string[] = [];
    await processArchiveCsv(readGtfsArchive(archive), file, [...columns], (get) => {
      found.push(columns.map((column) => get(column)).join("|"));
    });
    return found;
  };
  return {
    routes: await read("routes.txt", ["route_id", "route_long_name", "route_color"]),
    trips: await read("trips.txt", ["route_id", "direction_id", "trip_headsign"]),
    stops: await read("stops.txt", ["stop_id", "stop_code", "stop_name"]),
    calls: await read("stop_times.txt", ["stop_id", "stop_sequence"]),
  };
}

it("reads one network from either site version and refuses one with a route undrawn", async () => {
  const flat = await build("newer", [loop, line]);
  expect(flat).toEqual({
    routes: ["Rt. 1|Riverside|0000AA"],
    trips: ["Rt. 1|0|", "Rt. 1|1|Stop C1"],
    stops: ["A|A|Stop A", "B|B|Stop B", "C1|C1|Stop C1"],
    calls: ["A|1", "B|2", "A|3", "A|1", "C1|2"],
  });
  expect(await build("older", [{ routeKey: "route-key", patternPaths: [loop, line] }])).toEqual(
    flat,
  );
  await expect(build("undrawn", [loop])).rejects.toThrow("undrawn");
});
