import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_700_000_000_000;

/** A loop trip whose first and last calls are both at the hub. */
function loopFeed(originSequence: number | undefined) {
  const call = (sequence: number | undefined, offsetSeconds: number) =>
    encodeMessage(
      2,
      concatBuffers(
        ...(sequence === undefined ? [] : [encodeVarintField(1, sequence)]),
        encodeString(4, "hub"),
        encodeMessage(3, encodeVarintField(2, NOW / 1000 + offsetSeconds)),
      ),
    );
  return encodeFeed(NOW / 1000, [
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, "entity"),
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, "lap"), encodeString(5, "loop"))),
            call(originSequence, 120),
            call(9, 900),
          ),
        ),
      ),
    ),
  ]);
}

async function departureTimes(originSequence: number | undefined, stopSequenceZero?: "published") {
  const source = createGenericStationsSource({
    agencyId: "shuttle",
    routeType: "bus",
    stations: [
      { id: "hub", name: "Hub", lat: 43, lon: -79, lines: ["loop"], platformIds: ["hub"] },
    ],
    feeds: [
      {
        kind: "trip_updates",
        url: "https://example.test/loop",
        format: "protobuf",
        ...(stopSequenceZero ? { stopSequenceZero } : {}),
      },
    ],
    fetch: async () => new Response(new Uint8Array(loopFeed(originSequence))),
    now: () => NOW,
    getTripTerminals: () => Effect.succeed(new Map([["lap", { stopId: "hub", stopSequence: 9 }]])),
  });
  const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  return station!.arrivals.flatMap((group) => group.times);
}

describe("published zero stop sequence", () => {
  it("shows a loop's origin departure and still hides its final call", async () => {
    expect(await departureTimes(0, "published")).toEqual([NOW + 120_000]);
  });
  it("reads zero as no sequence unless the feed declares it", async () => {
    expect(await departureTimes(0)).toEqual([]);
  });
  it("does not treat an omitted sequence as an origin", async () => {
    expect(await departureTimes(undefined, "published")).toEqual([]);
  });
  it("records the stated origin in both decoders", () => {
    const options = { stopSequenceZero: "published" as const };
    const full = decodeGtfsRealtimeSync(loopFeed(0), options).tripUpdates;
    expect(full).toEqual(decodeStationTripUpdates(loopFeed(0), undefined, undefined, options));
    expect(full.map((prediction) => prediction.statedZeroSequence)).toEqual([true, undefined]);
  });
});
