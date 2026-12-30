import { expect, it } from "vitest";
import { findUnboardableStationLines } from "../../scripts/lib/agency-warnings";
import { gtfsZip } from "../helpers/gtfsArchive";

it("names a line whose trips only end at a station and start again beside it", async () => {
  const archive = gtfsZip({
    "routes.txt": "route_id,route_short_name\nr1,1\n",
    "trips.txt": "route_id,trip_id\nr1,out\nr1,back\n",
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon",
      "arrive,Mall arrivals,45,-73",
      "leave,Mall departures,45.0005,-73",
      "mid,Middle,45.02,-73",
      "mid2,Middle opposite,45.0201,-73",
      "far,Far End,45.04,-73",
      "",
    ].join("\n"),
    "stop_times.txt": [
      "trip_id,stop_id,stop_sequence",
      "back,arrive,3",
      "back,mid,2",
      "back,mid2,1",
      "out,leave,1",
      "out,mid,2",
      "out,far,3",
      "",
    ].join("\n"),
  });
  const station = (id: string, platformIds: string[]) => ({
    id,
    schematicId: id,
    name: id,
    lat: 45,
    lon: -73,
    lines: ["1"],
    platformIds,
  });
  const line = { id: "1", name: "1", color: "#000000", points: [] };

  const found = await findUnboardableStationLines(
    [archive],
    // Nobody can board at Far End, and no other stop is near it.
    {
      lines: [line],
      stationIndex: [station("mall", ["arrive"]), station("mid", ["mid"]), station("far", ["far"])],
    },
    { routeIdField: "id" },
    { r1: "1" },
  );

  expect(found).toEqual([
    {
      stationId: "mall",
      lineId: "1",
      tripsEndHere: true,
      near: { stopId: "leave", name: "Mall departures", meters: 56 },
    },
  ]);
});
