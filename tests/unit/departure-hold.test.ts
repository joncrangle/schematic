import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { createGenericGtfsRealtimeSource } from "~/infrastructure/realtime/genericGtfsRealtimeSource";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { makeStationSchematic } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeSubwayTripUpdateEntity,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_700_000_000_000;
const schematic = makeStationSchematic(["North Terminal", "Middle", "South Terminal"], "rail");
const station = schematic.stationIndex![1]!;

/** Degrees of latitude per metre, near enough for a test offset. */
const north = (metres: number) => station.lat + metres / 111_000;

interface Fix {
  readonly sequence: number;
  readonly metresAway: number;
  readonly ageSeconds?: number;
}

const tripBytes = (lateSeconds: number, sequence: number) =>
  encodeFeed(NOW / 1000, [
    encodeSubwayTripUpdateEntity({
      entityId: "t1",
      routeId: "rail",
      stopId: station.id,
      stopSequence: sequence,
      arrivalTimeSec: NOW / 1000 - lateSeconds,
    }),
  ]);

const vehicleBytes = (fix?: Fix) =>
  encodeFeed(
    NOW / 1000,
    fix
      ? [
          encodeMessage(
            2,
            concatBuffers(
              encodeString(1, "v1"),
              encodeMessage(
                4,
                concatBuffers(
                  encodeMessage(
                    1,
                    concatBuffers(encodeString(1, "t1"), encodeString(5, "rail")),
                  ),
                  encodeMessage(
                    2,
                    concatBuffers(
                      encodeFloat(1, north(fix.metresAway)),
                      encodeFloat(2, station.lon),
                    ),
                  ),
                  encodeVarintField(3, fix.sequence),
                  encodeVarintField(5, NOW / 1000 - (fix.ageSeconds ?? 5)),
                ),
              ),
            ),
          ),
        ]
      : [],
  );

const feeds = (graceSeconds: number | undefined): readonly RealtimeFeedConfig[] => [
  {
    kind: "trip_updates",
    url: "https://example.test/trips",
    format: "protobuf",
    ...(graceSeconds === undefined ? {} : { departureGraceSeconds: graceSeconds }),
  },
  { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
];

const respond = (lateSeconds: number, sequence: number, fix?: Fix) =>
  vi.fn(
    async (url: string | URL | Request) =>
      new Response(
        new Uint8Array(
          String(url).includes("vehicles") ? vehicleBytes(fix) : tripBytes(lateSeconds, sequence),
        ),
      ),
  ) as unknown as typeof fetch;

interface Call {
  readonly lateSeconds: number;
  readonly sequence?: number;
  readonly fix?: Fix;
  readonly graceSeconds?: number | undefined;
}

async function listed(call: Call) {
  const source = createGenericStationsSource({
    agencyId: "hold",
    stations: schematic.stationIndex!,
    lineSequences: schematic.sequences,
    routeType: "rail",
    feeds: feeds("graceSeconds" in call ? call.graceSeconds : 300),
    fetch: respond(call.lateSeconds, call.sequence ?? 5, call.fix),
    now: () => NOW,
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: [station.id] }));
  return card!.arrivals.flatMap((row) => row.times);
}

describe("departure hold past the predicted time", () => {
  const due = (lateSeconds: number) => NOW - lateSeconds * 1000;

  it("keeps a train the vehicle position has not yet taken past the stop", async () => {
    const fix = { sequence: 5, metresAway: 4_000 };
    expect(await listed({ lateSeconds: 900, fix })).toEqual([due(900)]);
  });

  it("drops a train that is past the stop and clear of it", async () => {
    const fix = { sequence: 6, metresAway: 2_000 };
    expect(await listed({ lateSeconds: 30, fix })).toEqual([]);
  });

  it("keeps a train still at the stop after the sequence moved on", async () => {
    const fix = { sequence: 6, metresAway: 100 };
    expect(await listed({ lateSeconds: 900, fix })).toEqual([due(900)]);
  });

  it("gives a far train the grace window at the first call, where the sequence runs ahead", async () => {
    const fix = { sequence: 2, metresAway: 2_000 };
    expect(await listed({ lateSeconds: 240, sequence: 1, fix })).toEqual([due(240)]);
    expect(await listed({ lateSeconds: 360, sequence: 1, fix })).toEqual([]);
  });

  it("falls back to the grace window without a current vehicle position", async () => {
    expect(await listed({ lateSeconds: 240 })).toEqual([due(240)]);
    expect(await listed({ lateSeconds: 360 })).toEqual([]);
    const stale = { sequence: 5, metresAway: 4_000, ageSeconds: 900 };
    expect(await listed({ lateSeconds: 360, fix: stale })).toEqual([]);
  });

  it("drops at the predicted time for a feed that does not opt in", async () => {
    const fix = { sequence: 5, metresAway: 4_000 };
    expect(await listed({ lateSeconds: 30, fix, graceSeconds: undefined })).toEqual([]);
  });

  it("carries the hold and the vehicle position on surface arrivals", async () => {
    const source = createGenericGtfsRealtimeSource({
      agencyId: "hold",
      feeds: feeds(300),
      fetch: respond(240, 5, { sequence: 5, metresAway: 4_000 }),
      now: () => NOW,
    });
    const snapshot = await Effect.runPromise(source.fetchRealtime({ agencyId: "hold", generatedAt: NOW, routes: [] }));
    expect(snapshot.arrivals[0]?.departureHold).toEqual({
      graceMs: 300_000,
      fix: expect.objectContaining({ currentStopSequence: 5, timestamp: NOW - 5_000 }),
    });
  });
});
