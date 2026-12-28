import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { ProtobufReader } from "~/infrastructure/realtime/ProtobufReader";
import {
  DecodeError,
  decodeGtfsRealtimeFeed,
  decodeGtfsRealtimeSync,
} from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeGtfsRealtimeJsonAlertFeed } from "~/infrastructure/realtime/gtfsRealtimeJsonDecoder";
import genericJsonContract from "../fixtures/generic-json/contract.json";
import {
  concatBuffers,
  encodeAlertEntity,
  encodeFeed,
  encodeFeedHeader,
  encodeFloat,
  encodeMessage,
  encodeString,
  encodeSubwayTripUpdateEntity,
  encodeSurfaceVehiclePositionEntity,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const sharedGenericJsonCases = genericJsonContract as unknown as readonly {
  name: string;
  payload: unknown;
  expected?: { alerts: readonly { title: string; description?: string }[] };
}[];

function sharedGenericJsonCase(name: string) {
  return sharedGenericJsonCases.find((entry) => entry.name === name)!;
}

describe("gtfsRealtimeDecoder (Core, D1)", () => {
  it("drops only the vehicle with no usable position, and fails when it is the only one", async () => {
    const vehicle = (entityId: string, over: { latitude?: number; bearing?: number } = {}) =>
      encodeSurfaceVehiclePositionEntity({
        entityId,
        tripId: `trip-${entityId}`,
        routeId: "504",
        latitude: 43.65,
        longitude: -79.38,
        ...over,
      });
    const bad = vehicle("bad-position", { latitude: Number.NaN });

    const decoded = await Effect.runPromise(
      decodeGtfsRealtimeFeed(
        encodeFeed(1700000000, [vehicle("bad-heading", { bearing: 400 }), bad, vehicle("good")]),
      ),
    );
    expect(decoded.vehiclePositions.map((v) => [v.vehicleId, v.bearing])).toEqual([
      ["bad-heading", undefined],
      ["good", undefined],
    ]);
    expect(decoded.droppedEntities).toBe(1);

    const error = await Effect.runPromise(
      Effect.flip(decodeGtfsRealtimeFeed(encodeFeed(1700000000, [bad]))),
    );
    expect(error).toBeInstanceOf(DecodeError);
  });

  it("keeps a vehicle whose route is blank, with an empty route", async () => {
    const feed = encodeFeed(1700000000, [
      encodeSurfaceVehiclePositionEntity({
        entityId: "missing-route",
        tripId: "trip-missing-route",
        routeId: "   ",
        latitude: 43.65,
        longitude: -79.38,
      }),
      encodeSurfaceVehiclePositionEntity({
        entityId: "valid-vehicle",
        tripId: "trip-valid",
        routeId: "504",
        latitude: 43.65,
        longitude: -79.38,
      }),
    ]);

    const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

    expect(decoded.vehiclePositions).toEqual([
      expect.objectContaining({ vehicleId: "missing-route", routeId: "" }),
      expect.objectContaining({ vehicleId: "valid-vehicle", routeId: "504" }),
    ]);
  });

  it("preserves a valid feed when optional trip and vehicle fields are blank", async () => {
    const blankStopTrip = encodeSubwayTripUpdateEntity({
      entityId: "trip-entity",
      tripId: "trip-blank-stop",
      routeId: "504",
      stopId: "   ",
      arrivalTimeSec: 1700000300,
    });
    const blankStopVehicle = encodeSurfaceVehiclePositionEntity({
      entityId: "vehicle-blank-stop",
      tripId: "trip-blank-stop",
      routeId: "504",
      latitude: 43.65,
      longitude: -79.38,
      stopId: "   ",
    });
    const feed = encodeFeed(1700000000, [blankStopTrip, blankStopVehicle]);

    const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

    expect(decoded.tripUpdates).toEqual([
      expect.objectContaining({ tripId: "trip-blank-stop", stopId: undefined }),
    ]);
    expect(decoded.vehiclePositions).toEqual([
      expect.objectContaining({ vehicleId: "vehicle-blank-stop", stopId: undefined }),
    ]);
  });

  describe("ProtobufReader primitives", () => {
    it("does not read a varint past its enclosing message", () => {
      const reader = new ProtobufReader(new Uint8Array([0x80, 0x01]), 0, 1);

      expect(() => reader.readVarint()).toThrow("overruns its enclosing message");
    });

    it.each([
      ["seven bytes", [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f], 2 ** 49 - 1],
      ["eight bytes", [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01], 2 ** 49],
      ["a negative number", [...Array<number>(9).fill(0xff), 0x01], -1],
    ])("reads an int64 of %s and stops after it", (_, bytes, value) => {
      const reader = new ProtobufReader(new Uint8Array([...bytes, 0x05]));

      expect(reader.readInt64()).toBe(value);
      expect(reader.readVarint()).toBe(5);
    });
  });

  describe("ProtobufReader short values", () => {
    it.each([
      ["zero", [0x00], 0],
      ["two bytes", [0xac, 0x02], 300],
      ["the largest", [0xff, 0xff, 0xff, 0xff, 0x07], 2 ** 31 - 1],
      ["a negative number in ten bytes", [0xc4, ...Array<number>(8).fill(0xff), 0x01], -60],
      ["a negative number in five bytes", [0xc4, 0xff, 0xff, 0xff, 0x0f], -60],
    ])("reads an int32 of %s and stops after it", (_, bytes, value) => {
      const reader = new ProtobufReader(new Uint8Array([...bytes, 0x05]));

      expect(reader.readInt32()).toBe(value);
      expect(reader.readVarint()).toBe(5);
    });

    it.each(["", "NEAR", "twelve bytes", "thirteen byte", "é", "Gare é", "停留所"])(
      "reads the string %j and stops after it",
      (text) => {
        const reader = new ProtobufReader(
          concatBuffers(encodeString(1, text), new Uint8Array([0x05])),
        );

        reader.readTag();
        expect(reader.readString()).toBe(text);
        expect(reader.readVarint()).toBe(5);
      },
    );
  });

  describe("Alert decoding", () => {
    /** Builds a FeedMessage with one alert entity carrying one informed entity per route id. */
    const buildAlertFeed = (routeIds: string[]): Uint8Array => {
      const informedEntities = routeIds.map((rid) => encodeMessage(5, encodeString(2, rid)));
      const headerText = encodeMessage(10, encodeMessage(1, encodeString(1, "Subway delay")));
      const alertContent = concatBuffers(...informedEntities, headerText);
      return encodeFeed(1700000000, [
        encodeMessage(
          2,
          concatBuffers(encodeString(1, "alert-entity-1"), encodeMessage(5, alertContent)),
        ),
      ]);
    };

    it("starts an undated alert now when the publisher's clock runs fast", async () => {
      const header = Math.ceil(Date.now() / 1_000) + 40;
      const alertContent = encodeMessage(10, encodeMessage(1, encodeString(1, "Station Closed")));
      const feed = encodeFeed(header, [
        encodeMessage(
          2,
          concatBuffers(encodeString(1, "alert-undated"), encodeMessage(5, alertContent)),
        ),
      ]);
      const json = decodeGtfsRealtimeJsonAlertFeed(
        new TextEncoder().encode(
          JSON.stringify({
            header: { gtfs_realtime_version: "2.0", timestamp: header },
            entity: [
              {
                id: "alert-undated",
                alert: { header_text: { translation: [{ text: "Station Closed" }] } },
              },
            ],
          }),
        ),
      );

      const reads = [
        await Effect.runPromise(decodeGtfsRealtimeFeed(feed)),
        await Effect.runPromise(json),
      ];

      for (const { alerts } of reads) {
        expect(alerts[0]?.startsAt).toBeLessThanOrEqual(Date.now());
        // Equal times are how later stages know the publisher stated no start.
        expect(alerts[0]?.updatedAt).toBe(alerts[0]?.startsAt);
      }
    });

    it("keeps fallback ids stable when the selected translation changes", async () => {
      const translation = (text: string, language: string) =>
        encodeMessage(1, concatBuffers(encodeString(1, text), encodeString(2, language)));
      const headerText = concatBuffers(
        translation("Bridge closure", "en"),
        translation("Fermeture du pont", "fr"),
      );
      const alertContent = encodeMessage(10, headerText);
      const feed = encodeFeed(1_700_000_000, [
        encodeMessage(2, concatBuffers(encodeString(1, ""), encodeMessage(5, alertContent))),
      ]);
      const english = await Effect.runPromise(decodeGtfsRealtimeFeed(feed, { locale: "en-CA" }));
      const french = await Effect.runPromise(decodeGtfsRealtimeFeed(feed, { locale: "fr-CA" }));

      expect(english.alerts[0]?.title).toBe("Bridge closure");
      expect(french.alerts[0]?.title).toBe("Fermeture du pont");
      expect(french.alerts[0]?.id).toBe(english.alerts[0]?.id);
    });

    it("preserves the missing start of a single end-only protobuf period", async () => {
      const alertContent = concatBuffers(
        encodeMessage(2, encodeVarintField(2, 150)),
        encodeMessage(10, encodeMessage(1, encodeString(1, "Until 150"))),
      );
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeFeed(
          encodeFeed(200, [
            encodeMessage(
              2,
              concatBuffers(encodeString(1, "end-only"), encodeMessage(5, alertContent)),
            ),
          ]),
        ),
      );

      expect(decoded.alerts[0]).toMatchObject({
        startsAt: 150_000,
        endsAt: 150_000,
        activePeriods: [{ endsAt: 150_000 }],
      });
    });

    it("discards an empty protobuf communication range", async () => {
      const empty = concatBuffers(
        encodeVarintField(1, 1_800_000_000),
        encodeVarintField(2, 1_800_000_000),
      );
      const alertContent = concatBuffers(
        encodeMessage(2, empty),
        encodeMessage(10, encodeMessage(1, encodeString(1, "Empty range"))),
      );
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeFeed(
          encodeFeed(1_700_000_000, [
            encodeMessage(
              2,
              concatBuffers(encodeString(1, "empty-range"), encodeMessage(5, alertContent)),
            ),
          ]),
        ),
      );

      expect(decoded.alerts[0]).toMatchObject({
        startsAt: 1_700_000_000_000,
        endsAt: undefined,
        activePeriods: undefined,
      });
    });

    it("keeps impact-only protobuf alerts visible by feed presence", async () => {
      const impact = concatBuffers(
        encodeVarintField(1, 1_800_000_000),
        encodeVarintField(2, 1_800_008_000),
      );
      const alertContent = concatBuffers(
        encodeMessage(3, impact),
        encodeMessage(10, encodeMessage(1, encodeString(1, "Service change"))),
      );
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeFeed(
          encodeFeed(1_700_000_000, [
            encodeMessage(
              2,
              concatBuffers(encodeString(1, "impact-only"), encodeMessage(5, alertContent)),
            ),
          ]),
        ),
      );

      expect(decoded.alerts[0]).toMatchObject({
        startsAt: 1_700_000_000_000,
        endsAt: undefined,
        impactPeriods: [{ startsAt: 1_800_000_000_000, endsAt: 1_800_008_000_000 }],
      });
    });

    it("ignores blank informed route ids instead of invalidating the whole alert feed", async () => {
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeFeed(buildAlertFeed(["", "LW", " "])),
      );

      expect(decoded.alerts[0]).toEqual(
        expect.objectContaining({ lineId: undefined, routeIds: ["LW"] }),
      );
    });

    it("ignores blank informed station ids instead of invalidating the whole alert feed", async () => {
      const informedEntities = [
        encodeMessage(5, concatBuffers(encodeString(5, ""), encodeString(5, "station-a"))),
      ];
      const headerText = encodeMessage(10, encodeMessage(1, encodeString(1, "Service update")));
      const feed = encodeFeed(1700000000, [
        encodeMessage(
          2,
          concatBuffers(
            encodeString(1, "alert-blank-station"),
            encodeMessage(5, concatBuffers(...informedEntities, headerText)),
          ),
        ),
      ]);

      const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

      expect(decoded.alerts[0]).toEqual(
        expect.objectContaining({
          fromStationId: undefined,
          affectedStations: ["station-a"],
        }),
      );
    });
  });

  describe("Alert decoding from the JSON wire format", () => {
    const jsonFeed = (
      alert: Record<string, unknown>,
      entityId: string | null = "alert-json",
      feedTimestamp = 1_700_000_000,
    ): Uint8Array =>
      new TextEncoder().encode(
        JSON.stringify({
          header: { gtfs_realtime_version: "2.0", timestamp: feedTimestamp },
          entity: [{ ...(entityId === null ? {} : { id: entityId }), alert }],
        }),
      );

    const timeRange = (start: number, end: number) => ({ start, end });

    it("still reads the deprecated active_period alone", async () => {
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeJsonAlertFeed(
          jsonFeed({
            active_period: [timeRange(1_700_000_000, 1_700_003_600)],
            header_text: { translation: [{ text: "Deprecated field only" }] },
          }),
          1_700_000_000_000,
        ),
      );

      expect(decoded.alerts[0]?.startsAt).toBe(1_700_000_000_000);
      expect(decoded.alerts[0]?.endsAt).toBe(1_700_003_600_000);
    });

    it("strips HTML from GTFS-RT JSON header_text", async () => {
      const headerText = (
        sharedGenericJsonCase("HTML header keeps station attribution").payload as {
          routes: { headerText: string }[];
        }
      ).routes[0]!.headerText;
      const expectedTitle = sharedGenericJsonCase("HTML header keeps station attribution").expected!
        .alerts[0]!.title;
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeJsonAlertFeed(
          jsonFeed({ header_text: { translation: [{ text: headerText }] } }),
        ),
      );

      expect(decoded.alerts[0]?.title).toBe(expectedTitle);
      expect(decoded.alerts[0]?.sourceTranslations).toContainEqual(
        expect.objectContaining({ field: "title", text: expectedTitle }),
      );
    });

    it("keeps embedded JSON title evidence at one entity-decoding pass", async () => {
      const description = (
        sharedGenericJsonCase("double-encoded entities decode once").payload as {
          description: string;
        }[]
      )[0]!.description;
      const expectedTitle = sharedGenericJsonCase("double-encoded entities decode once").expected!
        .alerts[0]!.title;
      const decoded = await Effect.runPromise(
        decodeGtfsRealtimeJsonAlertFeed(
          jsonFeed({
            description_text: { translation: [{ text: description }] },
          }),
        ),
      );

      expect(decoded.alerts[0]?.title).toBe(expectedTitle);
      expect(decoded.alerts[0]?.sourceTranslations).toContainEqual(
        expect.objectContaining({ field: "title", text: expectedTitle }),
      );
    });
  });

  it("omits feed-declared unreliable vehicle telemetry without agency branching", async () => {
    const tripDesc = concatBuffers(encodeString(1, "trip-1"), encodeString(5, "LW"));
    const position = concatBuffers(
      encodeFloat(1, 43.6455),
      encodeFloat(2, -79.3806),
      encodeFloat(5, 0),
    );
    const vehiclePosition = concatBuffers(
      encodeMessage(1, tripDesc),
      encodeMessage(2, position),
      encodeVarintField(3, 14),
      encodeVarintField(9, 0),
    );
    const feed = concatBuffers(
      encodeFeedHeader(1_900_000_000),
      encodeMessage(
        2,
        concatBuffers(encodeString(1, "vehicle-entity"), encodeMessage(4, vehiclePosition)),
      ),
    );

    const decoded = await Effect.runPromise(
      decodeGtfsRealtimeFeed(feed, {
        unreliableVehicleFields: ["speed", "occupancy_status", "current_stop_sequence"],
      }),
    );

    expect(decoded.vehiclePositions[0]).toEqual(
      expect.objectContaining({
        speed: undefined,
        occupancyStatus: undefined,
        currentStopSequence: undefined,
      }),
    );
  });

  describe("per-entity recovery from malformed payloads", () => {
    const descriptor = (tripId: string) =>
      encodeMessage(1, concatBuffers(encodeString(1, tripId), encodeString(5, "504")));
    const stopTimeUpdate = (time: number) =>
      encodeMessage(
        2,
        concatBuffers(
          encodeVarintField(1, 5),
          encodeMessage(2, encodeVarintField(2, time)),
          encodeString(4, "14560"),
        ),
      );
    const tripEntity = (entityId: string, tripUpdateBody: Uint8Array) =>
      encodeMessage(2, concatBuffers(encodeString(1, entityId), encodeMessage(3, tripUpdateBody)));
    const validTrip = (entityId: string, tripId: string, time: number) =>
      tripEntity(entityId, concatBuffers(descriptor(tripId), stopTimeUpdate(time)));

    /** TripUpdate bodies that are malformed inside an otherwise well-framed entity. */
    const malformedTripBodies: ReadonlyArray<readonly [string, Uint8Array]> = [
      [
        "a nested stop time longer than its trip update",
        concatBuffers(descriptor("trip-b"), new Uint8Array([0x12, 0x20, 0x08, 0x05])),
      ],
      [
        "a trip id longer than its trip descriptor",
        concatBuffers(
          encodeMessage(
            1,
            concatBuffers(encodeString(5, "504"), new Uint8Array([0x0a, 0x20, 0x41])),
          ),
          stopTimeUpdate(1700000300),
        ),
      ],
      [
        "an unknown length-delimited field longer than its trip update",
        new Uint8Array([0x4a, 0x20, 0x01]),
      ],
      ["an unknown fixed64 field cut off by its trip update", new Uint8Array([0x49, 0x01, 0x02])],
      [
        "a stop time varint cut off by its event",
        concatBuffers(
          descriptor("trip-b"),
          encodeMessage(
            2,
            concatBuffers(encodeVarintField(1, 5), encodeMessage(2, new Uint8Array([0x10, 0x85]))),
          ),
        ),
      ],
    ];

    it.each(malformedTripBodies)(
      "drops only the entity with %s and keeps its neighbours",
      async (_name, body) => {
        const feed = encodeFeed(1700000000, [
          validTrip("entity-a", "trip-a", 1700000300),
          tripEntity("entity-broken", body),
          validTrip("entity-c", "trip-c", 1700000600),
        ]);

        const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

        expect(decoded.tripUpdates.map((trip) => trip.tripId)).toEqual(["trip-a", "trip-c"]);
        expect(decoded.droppedEntities).toBe(1);
      },
    );

    it("drops a malformed vehicle entity and keeps the valid vehicles around it", async () => {
      const brokenVehicle = encodeMessage(
        2,
        concatBuffers(
          encodeString(1, "entity-vehicle-broken"),
          encodeMessage(4, new Uint8Array([0x12, 0x20, 0x0a])),
        ),
      );
      const feed = encodeFeed(1700000000, [
        encodeSurfaceVehiclePositionEntity({
          entityId: "entity-vehicle-a",
          vehicleId: "veh-a",
          tripId: "trip-a",
          routeId: "504",
          latitude: 43.65,
          longitude: -79.38,
        }),
        brokenVehicle,
        encodeSurfaceVehiclePositionEntity({
          entityId: "entity-vehicle-c",
          vehicleId: "veh-c",
          tripId: "trip-c",
          routeId: "504",
          latitude: 43.66,
          longitude: -79.39,
        }),
      ]);

      const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

      expect(decoded.vehiclePositions.map((vehicle) => vehicle.vehicleId)).toEqual([
        "veh-a",
        "veh-c",
      ]);
      expect(decoded.droppedEntities).toBe(1);
    });

    it("keeps the entities before a truncated tail (a body shorter than its declared length)", async () => {
      const tail = new Uint8Array([0x12, 0x40, 0x0a, 0x01, 0x61]);

      const feed = concatBuffers(
        encodeFeed(1700000000, [
          validTrip("entity-a", "trip-a", 1700000300),
          validTrip("entity-b", "trip-b", 1700000600),
        ]),
        tail,
      );

      const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(feed));

      expect(decoded.tripUpdates.map((trip) => trip.tripId)).toEqual(["trip-a", "trip-b"]);
      expect(decoded.droppedEntities).toBe(1);
    });

    it("rejects a feed where nothing decodes (the only entity is a truncated tail)", async () => {
      const feed = concatBuffers(encodeFeedHeader(1700000000), new Uint8Array([0x12, 0x40, 0x0a]));

      const error = await Effect.runPromise(Effect.flip(decodeGtfsRealtimeFeed(feed)));

      expect(error._tag).toBe("DecodeError");
      expect(error).toBeInstanceOf(DecodeError);
    });

    it("treats a feed with no entities as a clean, empty decode", async () => {
      const decoded = await Effect.runPromise(decodeGtfsRealtimeFeed(encodeFeed(1700000000, [])));

      expect(decoded.tripUpdates).toEqual([]);
      expect(decoded.droppedEntities).toBeUndefined();
    });
  });

  it("filters trip and vehicle entities to requested routes before materializing them", async () => {
    const feed = encodeFeed(1700000000, [
      encodeSubwayTripUpdateEntity({
        entityId: "trip-keep",
        routeId: "501",
        stopId: "stop-keep",
        arrivalTimeSec: 1700000300,
      }),
      encodeSubwayTripUpdateEntity({
        entityId: "trip-drop",
        routeId: "504",
        stopId: "stop-drop",
        arrivalTimeSec: 1700000360,
      }),
      encodeSubwayTripUpdateEntity({
        entityId: "trip-stop-drop",
        routeId: "501",
        stopId: "stop-drop",
        arrivalTimeSec: 1700000420,
      }),
      encodeSurfaceVehiclePositionEntity({
        entityId: "vehicle-keep",
        tripId: "trip-keep",
        routeId: "501",
        latitude: 43.65,
        longitude: -79.38,
      }),
      encodeSurfaceVehiclePositionEntity({
        entityId: "vehicle-drop",
        tripId: "trip-drop",
        routeId: "504",
        latitude: 43.65,
        longitude: -79.38,
      }),
    ]);

    const decoded = await Effect.runPromise(
      decodeGtfsRealtimeFeed(feed, {
        routeIds: new Set(["501"]),
        stopIds: new Set(["stop-keep"]),
      }),
    );

    expect(decoded.tripUpdates.map((arrival) => arrival.routeId)).toEqual(["501"]);
    expect(decoded.vehiclePositions.map((vehicle) => vehicle.routeId)).toEqual(["501"]);
  });
});

describe("gtfsRealtimeDecoder stop headsign and inferred direction (surface fuse contract)", () => {
  it("preserves the inferred-direction flag and stop_headsign through schema validation", async () => {
    const header = encodeFeedHeader(1700000000);
    // No direction_id on the descriptor: the adapter must infer direction 0
    // and mark it, so display layers prefer the operator headsign.
    const tripDesc = concatBuffers(encodeString(1, "trip-7"), encodeString(5, "7"));
    const arrivalEvent = concatBuffers(encodeVarintField(1, 60), encodeVarintField(2, 1700000300));
    const stopTimeUpdate = concatBuffers(
      encodeVarintField(1, 5),
      encodeMessage(2, arrivalEvent),
      encodeString(4, "3010"),
      encodeString(7, "Conestoga Station"),
    );
    const tripUpdateContent = concatBuffers(
      encodeMessage(1, tripDesc),
      encodeMessage(2, stopTimeUpdate),
    );
    const tripEntity = encodeMessage(
      2,
      concatBuffers(encodeString(1, "entity-7"), encodeMessage(3, tripUpdateContent)),
    );

    const decoded = await Effect.runPromise(
      decodeGtfsRealtimeFeed(concatBuffers(header, tripEntity)),
    );

    expect(decoded.tripUpdates).toHaveLength(1);
    expect(decoded.tripUpdates[0].directionId).toBe(0);
    expect(decoded.tripUpdates[0].directionInferred).toBe(true);
    expect(decoded.tripUpdates[0].headsign).toBe("Conestoga Station");
  });

  it("omits the inferred-direction flag when the feed publishes a real direction_id", async () => {
    const header = encodeFeedHeader(1700000000);
    const tripDesc = concatBuffers(
      encodeString(1, "trip-97"),
      encodeString(5, "97"),
      encodeVarintField(6, 1),
    );
    const arrivalEvent = concatBuffers(encodeVarintField(1, 60), encodeVarintField(2, 1700000300));
    const stopTimeUpdate = concatBuffers(
      encodeVarintField(1, 5),
      encodeMessage(2, arrivalEvent),
      encodeString(4, "14560"),
    );
    const tripUpdateContent = concatBuffers(
      encodeMessage(1, tripDesc),
      encodeMessage(2, stopTimeUpdate),
    );
    const tripEntity = encodeMessage(
      2,
      concatBuffers(encodeString(1, "entity-97"), encodeMessage(3, tripUpdateContent)),
    );

    const decoded = await Effect.runPromise(
      decodeGtfsRealtimeFeed(concatBuffers(header, tripEntity)),
    );

    expect(decoded.tripUpdates).toHaveLength(1);
    expect(decoded.tripUpdates[0].directionId).toBe(1);
    expect(decoded.tripUpdates[0].directionInferred).toBeUndefined();
    expect(decoded.tripUpdates[0].headsign).toBeUndefined();
  });
});

describe("gtfsRealtimeDecoder duplicate vehicle fixes (collapse-by-trip)", () => {
  // Shape of an upstream that reports one bus twice: a mirrored vehicle id,
  // the same trip and route, positions under 10 m apart, timestamps seconds apart.
  const fix = (
    vehicleId: string,
    tripId: string | undefined,
    timestampSec: number | undefined,
    longitude = -79.3806,
  ) =>
    encodeSurfaceVehiclePositionEntity({
      entityId: `entity-${vehicleId}`,
      vehicleId,
      tripId,
      routeId: "R7",
      latitude: 43.6455,
      longitude,
      timestampSec,
    });

  const feedOf = (entities: Uint8Array[]) => encodeFeed(1_900_000_000, entities);
  const vehicleIds = (decoded: { vehiclePositions: readonly { vehicleId: string }[] }) =>
    decoded.vehiclePositions.map((vehicle) => vehicle.vehicleId);

  it.each([
    ["numerically when both ids are integers", ["9", "10"], "9"],
    ["lexically otherwise", ["bus-b", "bus-a"], "bus-a"],
  ])("breaks timestamp ties with the lowest vehicle id %s", (_label, ids, expected) => {
    const decoded = decodeGtfsRealtimeSync(
      feedOf(ids.map((id) => fix(id, "t1:svc", 1_900_000_000))),
      { duplicateVehicleFixes: "collapse-by-trip" },
    );

    expect(vehicleIds(decoded)).toEqual([expected]);
  });

  it("falls back to the lowest vehicle id when neither fix is stamped", () => {
    const decoded = decodeGtfsRealtimeSync(
      feedOf([fix("7102931", "t1:svc", undefined), fix("7100931", "t1:svc", undefined)]),
      { duplicateVehicleFixes: "collapse-by-trip" },
    );

    expect(vehicleIds(decoded)).toEqual(["7100931"]);
  });

  it("keeps fixes that have no trip id", () => {
    const decoded = decodeGtfsRealtimeSync(
      feedOf([fix("7100931", undefined, 1_900_000_000), fix("7102931", undefined, 1_900_000_000)]),
      { duplicateVehicleFixes: "collapse-by-trip" },
    );

    expect(vehicleIds(decoded)).toEqual(["7100931", "7102931"]);
  });

  it("keeps the freshest fix of a trip", () => {
    const decoded = decodeGtfsRealtimeSync(
      feedOf([
        fix("7100931", "t1:svc", 1_900_000_000),
        fix("7102931", "t1:svc", 1_900_000_004, -79.38059),
        fix("7100200", "t2:svc", 1_900_000_001, -79.39),
      ]),
      { duplicateVehicleFixes: "collapse-by-trip" },
    );

    expect(vehicleIds(decoded)).toEqual(["7102931", "7100200"]);
  });
});

describe("gtfsRealtimeDecoder through vehicles listed once per line (current-leg)", () => {
  // Lines W and E meet at the hub. One degree of longitude is about 85 km here.
  const station = (lon: number, lines: string[]) => ({ name: `${lon}`, lat: 40, lon, lines });
  const stopLocations = new Map([
    ["west", station(-75.3, ["W"])],
    ["hub", station(-75.2, ["W", "E"])],
    ["east", station(-75.1, ["E"])],
  ]);
  const listing = (routeId: string, longitude: number, currentStopSequence = 0, vehicleId = "t1") =>
    encodeSurfaceVehiclePositionEntity({
      entityId: vehicleId,
      vehicleId,
      tripId: `${routeId}-${vehicleId}`,
      routeId,
      latitude: 40,
      longitude,
      currentStopSequence,
      timestampSec: 1_900_000_000,
    });
  const linesShowing = (entities: Uint8Array[]) =>
    ["W", "E"].filter(
      (line) =>
        decodeGtfsRealtimeSync(encodeFeed(1_900_000_000, entities), {
          duplicateVehicleFixes: "current-leg",
          stopLocations,
          routeIds: new Set([line]),
        }).vehiclePositions.length > 0,
    );

  it.each([
    ["on the leg whose next stop is named", [listing("W", -75.2), listing("E", -75.2, 9)], ["E"]],
    ["on the nearer line when neither is", [listing("W", -75.27), listing("E", -75.27)], ["W"]],
    ["on both where the lines share track", [listing("W", -75.2), listing("E", -75.2)], ["W", "E"]],
    ["on both when it is far from either", [listing("W", -76), listing("E", -76)], ["W", "E"]],
    ["on its only line, wherever it is", [listing("W", -75.1)], ["W"]],
    ["beside another vehicle", [listing("W", -75.1), listing("E", -75.1, 9, "t2")], ["W", "E"]],
  ])("shows a vehicle %s", (_label, entities, expected) => {
    expect(linesShowing(entities)).toEqual(expected);
  });
});

describe("gtfsRealtimeDecoder trip-scoped alerts", () => {
  const nowSec = 1_800_000_000;
  const tripRoutes = new Map([
    ["t1", { routeId: "7", directionId: 0 }],
    ["t2", { routeId: "7", directionId: 1 }],
    ["t3", { routeId: "11", directionId: 0 }],
  ]);

  it("names the trips and attributes the alert to the routes they run on", () => {
    const [alert] = decodeGtfsRealtimeSync(
      encodeFeed(nowSec, [
        encodeAlertEntity({
          id: "cancel",
          selectors: [{ tripId: "t1" }, { tripId: "t2" }, { tripId: "t3" }],
          effect: 1,
        }),
      ]),
      { tripRoutes },
    ).alerts;
    expect(alert?.tripIds).toEqual(["t1", "t2", "t3"]);
    expect(alert?.routeIds).toEqual(["7", "11"]);
    expect(alert?.targets).toEqual([
      { routeId: "7", routeFromTrip: true },
      { routeId: "11", routeFromTrip: true },
    ]);
    expect(alert?.tripScoped).toBe(true);
  });
  it("leaves an unresolved trip unattributed", () => {
    const [alert] = decodeGtfsRealtimeSync(
      encodeFeed(nowSec, [
        encodeAlertEntity({ id: "cancel", selectors: [{ tripId: "t1" }], effect: 1 }),
      ]),
    ).alerts;
    expect(alert?.routeIds).toBeUndefined();
    expect(alert?.tripScoped).toBe(true);
  });

  it("is not trip-scoped when it also names a stop", () => {
    const selectors = [{ stopId: "100" }, { tripId: "t1" }];

    const [alert] = decodeGtfsRealtimeSync(
      encodeFeed(nowSec, [encodeAlertEntity({ id: "mixed", selectors, effect: 1 })]),
      { tripRoutes },
    ).alerts;
    expect(alert?.tripIds).toEqual(["t1"]);
    expect(alert?.tripScoped).toBeUndefined();
  });
});

it("drops foreign alert selectors while retaining selected routes and shared-facility impacts", () => {
  const entity = (id: string, selectors: Uint8Array[]) =>
    encodeMessage(
      2,
      concatBuffers(
        encodeString(1, id),
        encodeMessage(
          5,
          concatBuffers(
            ...selectors.map((selector) => encodeMessage(5, selector)),
            encodeMessage(10, encodeMessage(1, encodeString(1, "Service disruption"))),
          ),
        ),
      ),
    );
  const ours = concatBuffers(encodeString(1, "alpha"), encodeString(2, "ours"));
  const foreign = concatBuffers(encodeString(1, "beta"), encodeString(2, "foreign"));
  const shared = concatBuffers(foreign, encodeString(5, "shared"));
  const bytes = concatBuffers(
    encodeFeedHeader(1700000000),
    entity("foreign", [foreign]),
    entity("mixed", [foreign, ours]),
    entity("foreign-shared", [shared]),
    entity("shared", [encodeString(5, "shared")]),
    entity("new-route", [concatBuffers(encodeString(1, "alpha"), encodeString(2, "new-route"))]),
  );
  const feed = decodeGtfsRealtimeSync(bytes, {
    sourceAgencyScope: {
      agencyIds: new Set(["alpha"]),
      routeIds: new Set(["ours"]),
      stopIds: new Set(["shared"]),
    },
  });
  expect(feed.alerts.map((alert) => alert.id)).toEqual(["mixed", "shared", "new-route"]);
  expect(feed.alerts[0].routeIds).toEqual(["ours"]);
  expect(feed.alerts[1].targets).toEqual([{ routeId: undefined, stopId: "shared" }]);
  expect(feed.alerts[2].routeIds).toEqual(["new-route"]);
});

describe("shared-feed scope classification", () => {
  const scope = {
    agencyIds: new Set(["alpha"]),
    routeIds: new Set(["ours"]),
    stopIds: new Set(["our-stop"]),
  };
  const decode = (selectors: readonly Uint8Array[]) =>
    decodeGtfsRealtimeSync(
      encodeFeed(1_700_000_000, [
        encodeMessage(
          2,
          concatBuffers(
            encodeString(1, "a"),
            encodeMessage(
              5,
              concatBuffers(...selectors.map((selector) => encodeMessage(5, selector))),
            ),
          ),
        ),
      ]),
      { sourceAgencyScope: scope },
    );

  it("keeps a route the entity attributes to this agency even when the deployment predates it", () => {
    const feed = decode([concatBuffers(encodeString(1, "alpha"), encodeString(2, "new-route"))]);
    expect(feed.alerts[0]?.routeIds).toEqual(["new-route"]);
  });
});
