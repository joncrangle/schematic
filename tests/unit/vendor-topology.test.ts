import { expect, it, vi } from "vitest";
import { buildCitywayIndex } from "~/infrastructure/gtfs/citywayIndex";
import { decodePassioTopology } from "~/infrastructure/gtfs/passioArchive";
import { writeStoredArchive } from "~/infrastructure/gtfs/archiveWriter";

const buildIndex = async (
  tables: Readonly<Record<string, string>>,
  routes: readonly string[] = ["A"],
) => {
  // Vendor documents are cached by URL, so each build needs its own host.
  const host = `${routes.join("-")}.example.test`;
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes("rider")
      ? '<iframe src="https://app.test/?apikey=public"></iframe>'
      : url.includes("byNetwork")
        ? {
            Count: routes.length,
            Lines: routes.map((Number, index) => ({
              Id: index + 2,
              Number,
              LineDirections: [{ Direction: 1 }],
            })),
          }
        : [{ Id: 3, Name: "10 | Central", LogicalStopPointId: 4, Latitude: 45, Longitude: -74 }];
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  });
  return buildCitywayIndex(
    {
      kind: "cityway",
      format: "json",
      url: `https://api.${host}`,
      riderPageUrl: `https://rider.${host}/`,
      networkId: "1",
      timeZone: "America/Toronto",
      stopMap: {},
    },
    [writeStoredArchive({ "routes.txt": `route_id\n${routes.join("\n")}\n`, ...tables })],
    fetch,
  );
};

it("joins nearby duplicate GTFS public codes to the same Cityway boarding identity", async () => {
  const index = await buildIndex({
    "stops.txt":
      "stop_id,stop_code,stop_name,stop_lat,stop_lon\ns-a,10,Central,45,-74\ns-b,10,Central,45.0001,-74\n",
    "trips.txt": "route_id,trip_id\nA,t\n",
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,pickup_type\nt,s-a,1,0\nt,far,2,0\nin,s-b,2,0\nin,far,1,0\n",
  });
  const board = {
    logicalStopId: "4",
    physicalStopId: "3",
    lineId: "2",
    routeId: "A",
    direction: 1,
  };
  expect(index).toEqual({ "s-a": [board], "s-b": [board] });
});

it("skips a Cityway board only when every trip on the calendar ends at the stop", async () => {
  const tables = {
    "stops.txt": "stop_id,stop_code,stop_name,stop_lat,stop_lon\nhub,10,Central,45,-74\n",
    "trips.txt":
      "route_id,trip_id\nends,e1\nends,e2\none-leaves,o1\none-leaves,o2\nloop,l\nfrequency,f\nunknown,u\n",
    "frequencies.txt": "trip_id,start_time,end_time,headway_secs\nf,06:00:00,09:00:00,600\n",
    "stop_times.txt": [
      "trip_id,stop_id,stop_sequence,pickup_type",
      ...["e1", "e2", "o1", "f"].flatMap((trip) => [`${trip},far,1,0`, `${trip},hub,2,0`]),
      ...["o2,hub,1,0", "o2,far,2,0", "l,hub,1,0", "l,far,2,0", "l,hub,3,0"],
      ...["u,far,1,", "u,hub,2,", ""],
    ].join("\n"),
  };
  const index = await buildIndex(tables, ["ends", "one-leaves", "loop", "frequency", "unknown"]);
  expect(index.hub!.map(({ routeId }) => routeId)).toEqual([
    "one-leaves",
    "loop",
    "frequency",
    "unknown",
  ]);
});

it("numbers a Passio route from its name when the tenant has no short names", () => {
  const data = decodePassioTopology({
    stops: { s: { id: "s", name: "Central", latitude: 45, longitude: -74 } },
    routes: { c: ["Route 4", "#008800", 0, [1, "s", 0]] },
    routeShortNames: { c: null },
    routePoints: { c: [[{ lat: "45", lng: "-74" }]] },
  });
  expect(data.routeMap).toEqual({ c: "4" });
});
