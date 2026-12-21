import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { scheduledStopKey } from "~/domain/surface/scheduledStopTimes";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeSignedVarintField,
  encodeString,
  encodeSurfaceVehiclePositionEntity,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW = 1_800_000_000_000;
const NOW_SEC = NOW / 1000;
/** The hub's timetable departure, which the delay then moves. */
const SCHEDULED_MS = NOW + 120_000;
const DELAY_SECONDS = 480;

interface Call {
  readonly sequence: number;
  readonly stopId: string;
  readonly skipped?: true;
  /** Predicted time, seconds from now; absent publishes no times. */
  readonly at?: number;
}
const ORIGIN_SKIPPED: Call = { sequence: 1, stopId: "hub", skipped: true };
const COMET_SHAPE: readonly Call[] = [
  ORIGIN_SKIPPED,
  { sequence: 2, stopId: "mid", at: 600 },
  { sequence: 3, stopId: "end", at: 900 },
];

function tripFeed(calls: readonly Call[]) {
  const stops = calls.map((call) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeVarintField(1, call.sequence),
        ...(call.at === undefined
          ? []
          : [
              encodeMessage(
                2,
                concatBuffers(
                  encodeSignedVarintField(1, DELAY_SECONDS),
                  encodeVarintField(2, NOW_SEC + call.at),
                ),
              ),
            ]),
        encodeString(4, call.stopId),
        ...(call.skipped ? [encodeVarintField(5, 1)] : []),
      ),
    ),
  );
  const update = concatBuffers(
    encodeMessage(1, concatBuffers(encodeString(1, "lap"), encodeString(5, "r1"))),
    ...stops,
  );
  return encodeFeed(NOW_SEC, [
    encodeMessage(2, concatBuffers(encodeString(1, "lap"), encodeMessage(3, update))),
  ]);
}

function vehicleFeed(currentStopSequence: number | undefined) {
  return encodeFeed(
    NOW_SEC,
    currentStopSequence === undefined
      ? []
      : [
          encodeSurfaceVehiclePositionEntity({
            entityId: "bus-1",
            vehicleId: "bus-1",
            tripId: "lap",
            routeId: "r1",
            latitude: 43.5,
            longitude: -79.5,
            currentStopSequence,
            timestampSec: NOW_SEC - 20,
          }),
        ],
  );
}

async function hubDepartures(options: {
  readonly calls: readonly Call[];
  readonly enabled?: boolean;
  readonly vehicleSequence?: number;
}) {
  const feeds: readonly RealtimeFeedConfig[] = [
    { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
    {
      kind: "trip_updates",
      url: "https://example.test/trips",
      format: "protobuf",
      ...(options.enabled === false ? {} : { skippedOriginIsPlaceholder: true as const }),
    },
  ];
  const source = createGenericStationsSource({
    agencyId: "shuttle",
    routeType: "bus",
    stations: [{ id: "hub", name: "Hub", lat: 43, lon: -79, lines: ["r1"], platformIds: ["hub"] }],
    feeds,
    fetch: (async (url: string) =>
      new Response(
        new Uint8Array(
          url.endsWith("/vehicles")
            ? vehicleFeed(options.vehicleSequence)
            : tripFeed(options.calls),
        ),
      )) as typeof globalThis.fetch,
    now: () => NOW,
    getTripTerminals: () => Effect.succeed(new Map([["lap", { stopId: "end", stopSequence: 3 }]])),
    getScheduledStopTimes: (requests) =>
      Effect.succeed(
        new Map(
          requests
            .filter((request) => request.stopId === "hub")
            .map(
              (request) =>
                [
                  scheduledStopKey(request),
                  { stopId: "hub", departureTime: SCHEDULED_MS },
                ] as const,
            ),
        ),
      ),
  });
  const [station] = await Effect.runPromise(source.fetchByIds({ stationIds: ["hub"] }));
  return station!.arrivals.flatMap((group) => group.times);
}

describe("skipped origin placeholder", () => {
  it("shows an unstarted trip's origin at its timetable time plus the next call's delay", async () => {
    expect(await hubDepartures({ calls: COMET_SHAPE })).toEqual([
      SCHEDULED_MS + DELAY_SECONDS * 1000,
    ]);
  });

  it.each([
    ["no vehicle states a sequence", undefined],
    ["its vehicle has not left the origin", 1],
  ])("keeps the origin while %s", async (_name, vehicleSequence) => {
    expect(await hubDepartures({ calls: COMET_SHAPE, vehicleSequence })).toHaveLength(1);
  });

  it("hides the origin once the trip's vehicle is past it", async () => {
    expect(await hubDepartures({ calls: COMET_SHAPE, vehicleSequence: 2 })).toEqual([]);
  });

  it("hides origin calls already passed on an underway trip", async () => {
    const underway: readonly Call[] = [
      ORIGIN_SKIPPED,
      { sequence: 2, stopId: "a", skipped: true },
      { sequence: 3, stopId: "mid", at: 600 },
      { sequence: 4, stopId: "end", at: 900 },
    ];
    expect(await hubDepartures({ calls: underway, vehicleSequence: 3 })).toEqual([]);
    expect(await hubDepartures({ calls: underway })).toEqual([]);
  });

  it("hides a skipped origin whose next call is already made", async () => {
    const calls: readonly Call[] = [
      ORIGIN_SKIPPED,
      { sequence: 2, stopId: "mid", at: -60 },
      { sequence: 3, stopId: "end", at: 900 },
    ];
    expect(await hubDepartures({ calls })).toEqual([]);
  });

  it("hides a skipped origin with no later timed call", async () => {
    const calls: readonly Call[] = [
      ORIGIN_SKIPPED,
      { sequence: 2, stopId: "mid" },
      { sequence: 3, stopId: "end" },
    ];
    expect(await hubDepartures({ calls })).toEqual([]);
  });

  it("keeps hiding a skipped origin when the feed does not declare it", async () => {
    expect(await hubDepartures({ calls: COMET_SHAPE, enabled: false })).toEqual([]);
  });

  it("leaves a timed origin call as published", async () => {
    const calls: readonly Call[] = [
      { sequence: 1, stopId: "hub", at: 300 },
      { sequence: 2, stopId: "mid", at: 600 },
      { sequence: 3, stopId: "end", at: 900 },
    ];
    expect(await hubDepartures({ calls })).toEqual([NOW + 300_000]);
  });
});
