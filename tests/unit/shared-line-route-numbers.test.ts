import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { createGenericStationsSource } from "~/infrastructure/realtime/genericStationsSource";
import { encodeFeed, encodeSubwayTripUpdateEntity } from "../helpers/gtfs-rt-binary";

const now = 1_700_000_000_000;
const feeds = [
  { kind: "trip_updates" as const, url: "https://example.test/trips", format: "protobuf" as const },
];

const tripFeed = (routeIds: readonly string[]) =>
  encodeFeed(
    now / 1000,
    routeIds.map((routeId, index) =>
      encodeSubwayTripUpdateEntity({
        entityId: `trip-${index}`,
        tripId: `trip-${index}`,
        routeId,
        stopId: "platform",
        arrivalTimeSec: now / 1000 + (index + 1) * 30,
      }),
    ),
  );

async function board(options: {
  readonly line: string;
  readonly running: readonly string[];
  readonly routeLineMap: Readonly<Record<string, string>>;
  readonly seeded?: Readonly<Record<string, string>>;
  readonly routeShortNames?: Readonly<Record<string, string>>;
  readonly namesFail?: boolean;
}) {
  const source = createGenericStationsSource({
    agencyId: "harbour",
    routeType: "bus",
    now: () => now,
    stations: [
      {
        id: "quay",
        name: "Quay",
        lat: 43.7,
        lon: -79.4,
        lines: [options.line],
        platformIds: ["platform"],
      },
    ],
    feeds,
    routeLineMap: options.routeLineMap,
    routeShortNames: options.routeShortNames,
    getRouteNames: () =>
      options.namesFail
        ? Effect.fail("offline")
        : Effect.succeed(new Map(Object.entries(options.seeded ?? {}))),
    fetch: vi.fn(async () => new Response(new Uint8Array(tripFeed(options.running)))),
  });
  const [card] = await Effect.runPromise(source.fetchByIds({ stationIds: ["quay"] }));
  return card!.arrivals.map(({ lineId, routeNumber, times }) => ({ lineId, routeNumber, times }));
}

describe("public numbers on a shared line", () => {
  it("gives each number its own row and keeps every departure and the corridor line", async () => {
    // Thirty seconds apart: one merged row would have dropped the second bus as a duplicate.
    expect(
      await board({
        line: "901",
        running: ["901", "902"],
        routeLineMap: { "902": "901" },
        seeded: { "901": "901", "902": "902" },
      }),
    ).toEqual([
      { lineId: "901", routeNumber: "901", times: [now + 30_000] },
      { lineId: "901", routeNumber: "902", times: [now + 60_000] },
    ]);
  });

  it("still lists the departures when route names cannot be read", async () => {
    const rows = await board({
      line: "901",
      running: ["902"],
      routeLineMap: { "902": "901" },
      namesFail: true,
    });
    expect(rows.map((row) => row.times)).toEqual([[now + 30_000]]);
  });
});
