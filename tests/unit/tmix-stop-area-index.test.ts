import { expect, it } from "vitest";

it("builds the index from GTFS and profile-scoped vendor endpoints", async () => {
  const { buildTmixStopAreaIndex } = await import("~/infrastructure/gtfs/tmixStopAreaIndex");
  const { gtfsZip } = await import("../helpers/gtfsArchive");
  const archive = gtfsZip({
    "routes.txt": "route_id,route_short_name,route_long_name\n5,,Harbour\n",
    "stops.txt": "stop_id,stop_name\nOPAQUE,Terminal\nMID,Water Street\n",
    "trips.txt": "trip_id,route_id\nt,5\n",
    "stop_times.txt": "trip_id,stop_id,stop_sequence\nt,OPAQUE,1\nt,MID,2\nt,OPAQUE,3\n",
  });
  const requests: { url: string; init?: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json(
      String(url).endsWith("GetLines")
        ? [{ id: 770001, text: "Harbour - Harbour" }]
        : [
            { externalId: "90", text: "Terminal (90)" },
            { externalId: "91", text: "Water Street (91)" },
          ],
    );
  };
  expect(
    await buildTmixStopAreaIndex(
      [archive],
      {
        kind: "tmix_anyride",
        format: "json",
        url: "https://vendor.example.test/api",
        operatorPrefix: "77",
        profile: { data: "fictional", display: "public" },
      },
      fetchImpl,
    ),
  ).toEqual({ MID: "91", OPAQUE: "90" });
  expect(new Headers(requests[0]?.init?.headers).get("anyride-profile-data")).toBe("fictional");
  expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({ lineId: 770001 });
});
