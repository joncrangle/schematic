import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { knownRouteTest, unknownRoutes } from "~/infrastructure/realtime/unknownRoutes";
import {
  concatBuffers,
  encodeFeedHeader,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const isKnown = knownRouteTest(
  [
    {
      id: "hub",
      name: "Hub",
      lat: 0,
      lon: 0,
      lines: ["1"],
      platformIds: ["p"],
      departureRouteIds: ["2"],
    },
  ],
  { "17639": "1" },
);
const calls = (...routeIds: string[]) =>
  routeIds.map((routeId, index) => ({ tripId: `t${index}`, routeId }));

describe("unknown live routes", () => {
  it("names them when most trips at the agency's stops run on them", () => {
    expect(unknownRoutes(calls("391", "392", "1"), isKnown)).toEqual(["391", "392"]);
  });

  it("accepts routes the station index or route map names", () => {
    expect(unknownRoutes(calls("1", "2", "17639", "391"), isKnown)).toBeUndefined();
  });

  it("counts trips rather than calls, and waits for enough of them", () => {
    const repeated = [...calls("391", "392"), ...calls("391", "392")];

    expect(unknownRoutes(repeated, isKnown)).toBeUndefined();
  });
});

describe("a board whose feed also lists a partner's buses", () => {
  const now = 1_700_000_000_000;
  const trip = (tripId: string, routeId: string) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, tripId),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, tripId), encodeString(5, routeId))),
            encodeMessage(
              2,
              concatBuffers(
                encodeVarintField(1, 1),
                encodeMessage(2, encodeVarintField(2, now / 1000 + 300)),
                encodeString(4, "p"),
              ),
            ),
          ),
        ),
      ),
    );
  const read = async (partnerRouteIds: readonly [string, ...string[]] | undefined, own: string) => {
    const source = createGenericStationsSource({
      agencyId: "partnered",
      stations: [{ id: "hub", name: "Hub", lat: 0, lon: 0, lines: ["101"], platformIds: ["p"] }],
      feeds: [
        {
          kind: "trip_updates",
          url: "https://example.test/trips",
          format: "protobuf",
          ...(partnerRouteIds ? { partnerRouteIds } : {}),
        },
      ],
      fetch: (async () =>
        new Response(
          new Uint8Array(
            concatBuffers(
              encodeFeedHeader(now / 1000),
              trip("a", own),
              trip("b", own),
              trip("c", own),
              ...["d", "e", "f", "g"].map((id) => trip(id, "35")),
            ),
          ),
        )) as typeof fetch,
      now: () => now,
      routeType: "bus",
    });
    const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
    return card!.arrivalsStale;
  };

  it("is complete only when the partner's routes are declared", async () => {
    expect(await read(undefined, "101")).toBe(true);
    expect(await read(["35"], "101")).toBeUndefined();
  });

  it("is still incomplete when the agency's own routes are unknown", async () => {
    expect(await read(["35"], "999")).toBe(true);
  });
});
