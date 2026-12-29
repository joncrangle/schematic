import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFeedPollingFetch } from "~/infrastructure/realtime/feedPolling";
import { createSocketFeedFetch } from "~/infrastructure/realtime/socketFeedFetch";
import { buildDataStoreService } from "~/infrastructure/storage/memorySurfaceDataStore";
import { fetchFeedStationDepartures } from "~/services/FeedStationDepartures";
import { makeTestProvider } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeSubwayTripUpdateEntity,
} from "../helpers/gtfs-rt-binary";

const url = "https://socket.example.test/";
const subscribe = { agencyId: "example", types: ["TRIP_UPDATES", "VEHICLE_POSITIONS"] };
const socket = { subscribe, timetableCopySuffix: "_timetable" };
const feeds = [{ url, kinds: ["trip_updates", "vehicle_positions"] as const, socket }];

const entity = (id: string, kind: number, vehicleField: number, vehicle: string) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, id),
      encodeMessage(kind, encodeMessage(vehicleField, encodeString(1, vehicle))),
    ),
  );
const trip = (vehicle: string) => entity(`trip-${vehicle}`, 3, 3, vehicle);
const position = (vehicle: string) => entity(`position-${vehicle}`, 4, 8, vehicle);
const trips = encodeFeed(1_000, [trip("bus-1"), trip("bus-2_timetable")]);
const positions = encodeFeed(1_000, [position("bus-1"), position("bus-2_timetable")]);
const empty = encodeFeed(1_000, []);

/** A publisher that answers a subscription with `frames`. */
function publisher(frames: readonly Uint8Array[], closes = false) {
  const opened: { sent: string[]; isClosed: boolean }[] = [];
  const open = async () => {
    const connection = { sent: [] as string[], isClosed: false };
    opened.push(connection);
    const target = new EventTarget();
    return Object.assign(target, {
      send(message: string) {
        connection.sent.push(message);
        for (const frame of frames)
          target.dispatchEvent(new MessageEvent("message", { data: frame.slice().buffer }));
        if (closes) target.dispatchEvent(new Event("close"));
      },
      close() {
        connection.isClosed = true;
      },
    }) as unknown as WebSocket;
  };
  return { open, opened };
}

afterEach(() => vi.unstubAllGlobals());

describe("socket feeds", () => {
  it("shares one closed connection between both feeds, without timetable copies", async () => {
    const { open, opened } = publisher([positions, trips, trips]);
    const fetch = createFeedPollingFetch([{ url, pollIntervalSeconds: 30 }], {
      fetch: createSocketFeedFetch(feeds, vi.fn(), open),
      memory: new Map(),
      edgeCache: null,
    });
    const [first, second] = await Promise.all([fetch(url), fetch(url)]);
    const body = await first.text();
    expect(body).toBe(await second.text());
    expect(body.match(/(trip|position)-[\w-]+/g)).toEqual(["trip-bus-1", "position-bus-1"]);
    expect(opened).toEqual([{ sent: [JSON.stringify(subscribe)], isClosed: true }]);
  });

  it("reads a frame without entities as the one kind still missing", async () => {
    const { open } = publisher([empty, positions]);
    const response = await createSocketFeedFetch(feeds, vi.fn(), open)(url);
    expect((await response.text()).match(/(trip|position)-[\w-]+/g)).toEqual(["position-bus-1"]);
  });

  it.each([
    { name: "sends nothing", frames: [], closes: false, reason: "timeout" },
    { name: "leaves out a kind", frames: [trips], closes: false, reason: "timeout" },
    {
      name: "sends only frames without entities",
      frames: [empty, empty],
      closes: false,
      reason: "timeout",
    },
    {
      name: "sends an empty message",
      frames: [trips, new Uint8Array()],
      closes: false,
      reason: "other than a FeedMessage",
    },
    {
      name: "cuts a frame short",
      frames: [trips.slice(0, -3), positions],
      closes: false,
      reason: "overruns",
    },
    { name: "hangs up early", frames: [trips], closes: true, reason: "closed before" },
  ])("fails and closes when the publisher $name", async ({ frames, closes, reason }) => {
    const { open, opened } = publisher(frames, closes);
    await expect(createSocketFeedFetch(feeds, vi.fn(), open, 20)(url)).rejects.toThrow(reason);
    expect(opened).toEqual([expect.objectContaining({ isClosed: true })]);
  });

  it("supplies the board of an interchange stop, naming the client", async () => {
    const now = 1_800_000_000_000;
    const update = encodeSubwayTripUpdateEntity({
      entityId: "1",
      tripId: "trip-1",
      routeId: "7",
      stopId: "platform",
      arrivalTimeSec: now / 1000 + 300,
    });
    const headers: unknown[] = [];
    vi.stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(_url: string, options: { headers: unknown }) {
          super();
          headers.push(options.headers);
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send() {
          for (const frame of [
            encodeFeed(now / 1000, [update]),
            encodeFeed(now / 1000, [position("bus-1")]),
          ])
            this.dispatchEvent(new MessageEvent("message", { data: frame.slice().buffer }));
        }
        close() {}
      },
    );
    const feed = { url, format: "protobuf", pollIntervalSeconds: 30, socket } as const;
    const cards = await Effect.runPromise(
      fetchFeedStationDepartures(
        { agencyId: "sample", stationId: "hub", stationName: "Hub", stopIds: ["platform"] },
        {
          provider: makeTestProvider({
            realtime: {
              feeds: [
                { ...feed, kind: "vehicle_positions" },
                { ...feed, kind: "trip_updates" },
              ],
            },
          }),
          store: buildDataStoreService({
            stops: [
              { id: "platform", name: "Hub", lat: 43.5, lon: -79.5, wheelchair: 1, routes: ["7"] },
            ],
            routes: [
              {
                id: "7",
                shortName: "7",
                longName: "Seven",
                routeType: "bus",
                color: "123456",
                textColor: "FFFFFF",
              },
            ],
            shapes: [],
            routeStops: [],
          }),
          identities: {
            hasTripIdentities: false,
            getRoutesForTrips: () => Effect.succeed(new Map()),
          },
          fetch: vi.fn(async () => new Response(null, { status: 426 })),
          now: () => now,
        },
      ),
    );
    expect(cards.flatMap((card) => card.arrivals)).toHaveLength(1);
    expect(headers).toEqual([{ "User-Agent": "Schematic/1.0" }]);
  });
});
