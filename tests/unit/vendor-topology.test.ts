import { expect, it, vi } from "vitest";
import { buildCitywayIndex } from "~/infrastructure/gtfs/citywayIndex";
import { decodePassioTopology } from "~/infrastructure/gtfs/passioArchive";
import { writeStoredArchive } from "~/infrastructure/gtfs/archiveWriter";

it("joins nearby duplicate GTFS public codes to the same Cityway boarding identity", async () => {
  const archive = writeStoredArchive({
    "stops.txt":
      "stop_id,stop_code,stop_name,stop_lat,stop_lon\ns-a,10,Central,45,-74\ns-b,10,Central,45.0001,-74\n",
    "routes.txt": "route_id\nA\n",
    "trips.txt": "route_id,trip_id\nA,t\n",
    "stop_times.txt": "trip_id,stop_id,stop_sequence\nt,s-a,1\n",
  });
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes("rider")
      ? '<iframe src="https://app.test/?apikey=public"></iframe>'
      : url.includes("byNetwork")
        ? { Count: 1, Lines: [{ Id: 2, Number: "A", LineDirections: [{ Direction: 1 }] }] }
        : [{ Id: 3, Name: "10 | Central", LogicalStopPointId: 4, Latitude: 45, Longitude: -74 }];
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  });
  const index = await buildCitywayIndex(
    {
      kind: "cityway",
      format: "json",
      url: "https://api.example.test",
      riderPageUrl: "https://rider.example.test/",
      networkId: "1",
      timeZone: "America/Toronto",
      stopMap: {},
    },
    [archive],
    fetch,
  );
  expect(index).toEqual({
    "s-a": [{ logicalStopId: "4", physicalStopId: "3", lineId: "2", routeId: "A", direction: 1 }],
    "s-b": [{ logicalStopId: "4", physicalStopId: "3", lineId: "2", routeId: "A", direction: 1 }],
  });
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
