import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { resolveTripRoutes } from "~/infrastructure/realtime/gtfsTripDescriptor";
import { resolveFeedTrips } from "~/infrastructure/realtime/scheduledTripJoin";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

// Reduced vendor capture from 2026-10-09. Identities and epochs are fictional;
// descriptor/event field layout matches the captured wire data.
const bytes = new Uint8Array(
  Buffer.from(
    readFileSync(new URL("../fixtures/gtfs-rt/modified-trip.hex", import.meta.url), "utf8").replace(
      /\s/g,
      "",
    ),
    "hex",
  ),
);
const tripRoutes = new Map([["trip-42", { routeId: "R", directionId: 1 }]]);

describe.each([
  [
    "general",
    () => decodeGtfsRealtimeSync(bytes, { tripRoutes, routeIds: new Set(["R"]) }).tripUpdates,
  ],
  ["station", () => decodeStationTripUpdates(bytes, new Set(["hub-platform"]), tripRoutes)],
] as const)("%s modified trip decoding", (_name, decode) => {
  it("joins the affected trip to its static route and direction and calculates actual delay", () => {
    expect(decode()).toMatchObject([
      {
        tripId: "trip-42",
        routeId: "R",
        directionId: 1,
        stopId: "hub-platform",
        predictedTime: 1700000320000,
        delaySeconds: 320,
      },
    ]);
  });
});

describe.each([
  ["general", (feed: Uint8Array) => decodeGtfsRealtimeSync(feed, { tripRoutes }).tripUpdates],
  [
    "station",
    (feed: Uint8Array) => decodeStationTripUpdates(feed, new Set(["hub-platform"]), tripRoutes),
  ],
] as const)("%s descriptor safeguards", (_name, decode) => {
  const feed = (descriptor: Uint8Array) =>
    encodeFeed(1700000000, [
      encodeMessage(
        2,
        concatBuffers(
          encodeString(1, "entity"),
          encodeMessage(
            3,
            concatBuffers(
              encodeMessage(1, descriptor),
              encodeMessage(
                2,
                concatBuffers(
                  encodeString(4, "hub-platform"),
                  encodeMessage(2, encodeVarintField(2, 1700000320)),
                ),
              ),
            ),
          ),
        ),
      ),
    ]);
  const modified = encodeMessage(7, encodeString(2, "trip-42"));
  it("does not revive canceled trips or invent routes for unknown modified trips", () => {
    expect(decode(feed(concatBuffers(modified, encodeVarintField(4, 3))))).toEqual([]);
    expect(decode(feed(encodeMessage(7, encodeString(2, "unknown"))))).toEqual([]);
  });
});

describe("trip route lookup", () => {
  const tripUpdate = (entityId: string, trip: Uint8Array) =>
    encodeMessage(
      2,
      concatBuffers(encodeString(1, entityId), encodeMessage(3, encodeMessage(1, trip))),
    );
  const feed = encodeFeed(1_800_000_000, [
    tripUpdate("routed", concatBuffers(encodeString(1, "t1"), encodeString(5, "R"))),
    tripUpdate("modified", encodeMessage(7, encodeString(2, "trip-modified"))),
    tripUpdate("canceled", concatBuffers(encodeString(1, "t3"), encodeVarintField(4, 3))),
  ]);

  const routedTrip = (tripId: string, routeId: string) =>
    tripUpdate(tripId, concatBuffers(encodeString(1, tripId), encodeString(5, routeId)));
  const staticRoutes = (
    entities: readonly Uint8Array[],
    routes: Readonly<Record<string, string>>,
  ) =>
    Effect.runPromise(
      resolveTripRoutes(
        encodeFeed(1_800_000_000, [...entities]),
        () =>
          Effect.succeed(
            new Map(
              Object.entries(routes).map(([tripId, routeId]) => [
                tripId,
                { routeId, directionId: 1 },
              ]),
            ),
          ),
        "static",
      ),
    );

  it("drops a static trip contradicted by its feed route", async () => {
    const trips = await staticRoutes([routedTrip("same", "R"), routedTrip("reused", "R")], {
      same: "R",
      reused: "OLD",
    });

    expect([...(trips?.keys() ?? [])]).toEqual(["same"]);
  });

  it("keeps static trips when a feed uses its own route ids", async () => {
    const trips = await staticRoutes(
      [routedTrip("a", "raw-route-e"), routedTrip("b", "raw-route-e")],
      {
        a: "STATIC",
        b: "STATIC",
      },
    );

    expect([...(trips?.keys() ?? [])]).toEqual(["a", "b"]);
  });

  it("keeps a static trip when any of its feed routes agrees", async () => {
    const trips = await staticRoutes(
      [routedTrip("other", "A"), routedTrip("both", "A"), routedTrip("both", "B")],
      { other: "A", both: "B" },
    );

    expect([...(trips?.keys() ?? [])]).toEqual(["other", "both"]);
  });

  it("takes every route from the static trip for a feed with foreign route IDs", async () => {
    const update = encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "e1"),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, "t"), encodeString(5, "17639"))),
            encodeMessage(
              2,
              concatBuffers(
                encodeMessage(2, encodeVarintField(2, 1_800_000_600)),
                encodeString(4, "hub-platform"),
              ),
            ),
          ),
        ),
      ),
    );
    const bytes = encodeFeed(1_800_000_000, [update]);
    const lookup = () => Effect.succeed(new Map([["t", { routeId: "08", directionId: 1 }]]));

    const tripRoutes = await Effect.runPromise(
      resolveTripRoutes(bytes, lookup, undefined, undefined, "trip"),
    );

    expect(decodeStationTripUpdates(bytes, new Set(["hub-platform"]), tripRoutes)).toMatchObject([
      { routeId: "08", directionId: 1 },
    ]);
  });

  it("asks for every running trip for static directions", async () => {
    const expected = ["t1", "trip-modified"];

    const lookup = vi.fn((_ids: readonly string[]) => Effect.succeed(new Map()));

    await Effect.runPromise(resolveTripRoutes(feed, lookup, "static"));

    expect(lookup.mock.calls).toEqual([[expected]]);
  });
});

describe("vehicle directions", () => {
  // Every descriptor states an impossible direction, so a kept one is easy to tell.
  const directions = async (
    vehicles: readonly (readonly [tripId: string, routeId?: string])[],
    index: Readonly<Record<string, string>> | "unreadable",
    feed: {
      readonly duplicateTripIdSuffixPattern?: string;
      readonly stripTripIdSuffixPattern?: string;
    } = {},
    routeLineMap?: Readonly<Record<string, string>>,
  ) => {
    const bytes = encodeFeed(
      1_800_000_000,
      vehicles.map(([tripId, routeId]) =>
        encodeMessage(
          2,
          concatBuffers(
            encodeString(1, tripId),
            encodeMessage(
              4,
              concatBuffers(
                encodeMessage(
                  1,
                  concatBuffers(
                    encodeString(1, tripId),
                    ...(routeId ? [encodeString(5, routeId)] : []),
                    encodeVarintField(6, 7),
                  ),
                ),
                encodeMessage(2, concatBuffers(encodeFloat(1, 43.6), encodeFloat(2, -79.4))),
              ),
            ),
          ),
        ),
      ),
    );
    const { tripRoutes } = await Effect.runPromise(
      resolveFeedTrips(
        bytes,
        { kind: "vehicle_positions", ...feed },
        {
          agencyId: "sample",
          now: () => 0,
          routeLineMap,
          getRoutesForTrips: (tripIds, options) =>
            index === "unreadable" || !options?.indexedOnly
              ? Effect.fail(new Error("unreadable"))
              : Effect.succeed(
                  new Map(
                    tripIds.flatMap((id) =>
                      index[id] ? [[id, { routeId: index[id], directionId: 1 }] as const] : [],
                    ),
                  ),
                ),
        },
      ),
    );
    return decodeGtfsRealtimeSync(bytes, { tripRoutes }).vehiclePositions.map(
      (vehicle) => vehicle.directionId,
    );
  };

  it.each([
    ["takes a known trip's from the timetable", [["t", "R"]], { t: "R" }, {}, undefined, [1]],
    [
      "knows a route by the agency's own name for it",
      [["t", "5783"]],
      { t: "05" },
      {},
      { "5783": "05" },
      [1],
    ],
    [
      "finds the scheduled trip behind an extra run",
      [["t.002", "R"]],
      { t: "R" },
      { duplicateTripIdSuffixPattern: "\\.\\d+$" },
      undefined,
      [1],
    ],
    [
      "finds a trip filed without its timetable version",
      [["t-v1", "R"]],
      { t: "R" },
      { stripTripIdSuffixPattern: "-v\\d+$" },
      undefined,
      [1],
    ],
    [
      "keeps the version on the ID of a feed that declares no suffix",
      [["t-v1", "R"]],
      { t: "R" },
      {},
      undefined,
      [7],
    ],
    [
      "keeps the feed's for a trip indexed on another route or with no route to check",
      [["same", "R"], ["other", "R"], ["bare"], ["unknown", "R"]],
      { same: "R", other: "S", bare: "R" },
      {},
      undefined,
      [1, 7, 7, 7],
    ],
    [
      "trusts no trip when most matches run other routes",
      [
        ["a", "1"],
        ["b", "2"],
        ["c", "3"],
      ],
      { a: "8", b: "9", c: "3" },
      {},
      undefined,
      [7, 7, 7],
    ],
    [
      "keeps every vehicle when the index is unreadable",
      [["t", "R"]],
      "unreadable",
      {},
      undefined,
      [7],
    ],
  ] as const)("%s", async (_name, vehicles, index, feed, routeLineMap, expected) => {
    expect(await directions(vehicles, index, feed, routeLineMap)).toEqual(expected);
  });
});
