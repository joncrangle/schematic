import { describe, expect, it } from "vitest";
import { mayCallAt, stopIdBytes } from "~/infrastructure/realtime/stopCallScan";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage as message,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const encodeMessage = (field: number, parts: Uint8Array[]) =>
  message(field, concatBuffers(...parts));
const NOW = 1_700_000_000;
const call = (stopId: string | undefined, minutes: number, extra: Uint8Array[] = []) =>
  encodeMessage(2, [
    encodeVarintField(1, minutes),
    encodeMessage(3, [encodeVarintField(2, NOW + minutes * 60)]),
    ...(stopId === undefined ? [] : [encodeString(4, stopId)]),
    ...extra,
  ]);
const tripUpdate = (tripId: string, calls: Uint8Array[]) => [
  encodeString(1, tripId),
  encodeMessage(3, [encodeMessage(1, [encodeString(1, tripId), encodeString(5, "R")]), ...calls]),
];
/** The entity's own bytes, without its tag and length. */
const entity = (calls: Uint8Array[], tripId = "T") => concatBuffers(...tripUpdate(tripId, calls));

describe("mayCallAt", () => {
  const wanted = stopIdBytes(["200", "Bay-1", "7"]);

  it.each([
    ["a wanted stop after others", [call("100", 1), call("200", 2)], true],
    ["a wanted stop with a one-character ID", [call("100", 1), call("7", 2)], true],
    ["a wanted stop marked NO_DATA", [call("200", 1, [encodeVarintField(5, 2)])], true],
    ["only other stops", [call("100", 1), call("20", 2), call("2000", 3), call("bay-1", 4)], false],
    ["a call that names no stop", [call("100", 1), call(undefined, 2)], true],
    ["a stop ID with padding the decoder trims", [call("200 ", 1)], true],
    ["no calls at all", [], false],
  ])("reads %s", (_, calls, expected) => {
    expect(mayCallAt(entity(calls), wanted)).toBe(expected);
  });

  it("leaves a badly framed entity to the decoder", () => {
    const bytes = entity([call("100", 1)]);
    const cuts = Array.from({ length: bytes.length - 1 }, (_, index) =>
      bytes.subarray(0, index + 1),
    );
    const unreadable = cuts.filter((cut) => {
      try {
        decodeStationTripUpdates(encodeFeed(NOW, [message(2, cut)]));
        return false;
      } catch {
        return true;
      }
    });
    expect(unreadable.length).toBeGreaterThan(0);
    expect(unreadable.every((cut) => mayCallAt(cut, wanted))).toBe(true);
  });
});

describe("a station board of a large feed", () => {
  it("passes over other stops' trips unless a stop goes by another name", () => {
    // Only IDs too long to be read byte by byte reach TextDecoder, which shows the trips read.
    const unreadable = encodeMessage(3, [
      encodeMessage(1, [encodeString(1, "a-trip-elsewhere"), encodeString(5, "R")]),
      encodeMessage(2, [encodeMessage(3, [new Uint8Array([0x10, 0xff])]), encodeString(4, "FAR")]),
    ]);
    const feed = encodeFeed(NOW, [message(2, entity([call("NEAR", 1)])), message(2, unreadable)]);
    const decoded = (stopAliases: Map<string, string>) => {
      const read: string[] = [];
      const original = TextDecoder.prototype.decode;
      TextDecoder.prototype.decode = function (...args) {
        const text = original.apply(this, args);
        read.push(text);
        return text;
      };
      try {
        const calls = decodeStationTripUpdates(feed, new Set(["NEAR"]), undefined, { stopAliases });
        return { read, stops: calls.map(({ stopId }) => stopId) };
      } finally {
        TextDecoder.prototype.decode = original;
      }
    };
    expect(decoded(new Map()).stops).toEqual(["NEAR"]);
    expect(decoded(new Map()).read).not.toContain("a-trip-elsewhere");
    expect(decoded(new Map([["FAR", "NEAR"]])).read).toContain("a-trip-elsewhere");
  });

  it("lists the same calls as filtering the whole feed", () => {
    const stops = ["1", "12", "123", "Bay-1", " 12", "é"];
    const feed = encodeFeed(
      NOW,
      Array.from({ length: 60 }, (_, trip) =>
        message(
          2,
          entity(
            stops
              .filter((_, index) => (trip >> (index % 6)) & 1)
              .map((stop, index) =>
                call(
                  stop,
                  index + 1,
                  trip % 7 === index ? [encodeVarintField(5, 1 + (trip % 2))] : [],
                ),
              ),
            `trip-${trip}`,
          ),
        ),
      ),
    );
    const everywhere = decodeStationTripUpdates(feed);
    expect(everywhere.length).toBeGreaterThan(50);
    for (const stop of ["1", "12", "123", "Bay-1", "é", "none"]) {
      expect(decodeStationTripUpdates(feed, new Set([stop]))).toEqual(
        everywhere.filter(({ stopId }) => stopId === stop),
      );
    }
  });

  it("still judges a whole trip by its calls at other stops", () => {
    // Late only at a stop this board isn't for, which shows the trip runs live.
    const delayed = (stopId: string, seconds: number) =>
      encodeMessage(2, [
        encodeMessage(3, [encodeVarintField(1, seconds), encodeVarintField(2, NOW + 600)]),
        encodeString(4, stopId),
      ]);
    const feed = encodeFeed(NOW, [
      message(2, entity([delayed("NEAR", 0), delayed("FAR", 120)], "late")),
      message(2, entity([delayed("NEAR", 0), delayed("FAR", 0)], "untracked")),
    ]);
    const board = decodeStationTripUpdates(feed, new Set(["NEAR"]), undefined, {
      dropUndelayedTrips: true,
    });
    expect(board.map(({ tripId }) => tripId)).toEqual(["late"]);
  });

  it("fails a feed whose every trip is broken, at whichever stop", () => {
    // Field type 3 is long withdrawn, and no reader can pass over it.
    const broken = (stopId: string) =>
      encodeMessage(2, [message(2, Uint8Array.of(0x0b)), encodeString(4, stopId)]);
    const good = message(2, entity([call("NEAR", 1), call("FAR", 2)], "good"));
    const far = message(2, entity([broken("FAR")], "far"));
    const near = message(2, entity([call("NEAR", 1), broken("FAR")], "near"));
    const board = (entities: Uint8Array[]) =>
      decodeStationTripUpdates(encodeFeed(NOW, entities), new Set(["NEAR"])).map(
        ({ tripId }) => tripId,
      );

    expect(() => board([far, far])).toThrow("no decodable entities");
    expect(board([far, good])).toEqual(["good"]);
    expect(board([good, near])).toEqual(["good"]);
  });
});
