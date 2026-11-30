import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeGtfsRealtimeFeed } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeGtfsRealtimeJsonAlertFeed } from "~/infrastructure/realtime/gtfsRealtimeJsonDecoder";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { decodeStationTripUpdates } from "~/infrastructure/realtime/stationTripDecoder";
import { incidentKeyForAlert } from "~/services/notifications/AlertEvaluatorService";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const now = Date.parse("2026-03-03T12:00:00Z");
const seconds = now / 1000;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const message = (...entities: unknown[]) =>
  encode({
    Header: { GtfsRealtimeVersion: "1.0", incrementality: 0, Timestamp: seconds },
    Entities: entities,
  });
const trip = (id: string, relationship?: number) => ({
  Id: id,
  TripUpdate: {
    Trip: { TripId: id, RouteId: "3", DirectionId: 1, ScheduleRelationship: relationship },
    Vehicle: { Id: "bus-1", LicensePlate: " " },
    StopTimeUpdate: [
      {
        StopSequence: 4,
        StopId: "oak",
        Arrival: null,
        Departure: { Delay: -60, Time: seconds + 120 },
      },
    ],
  },
});
const binary = (bytes: Uint8Array) =>
  Effect.runPromise(gtfsRealtimeBytes({ jsonKeys: "pascal-case" }, bytes));

describe("PascalCase GTFS-RT trips and vehicles", () => {
  it("reads predictions, vehicles and cancellations like a protobuf feed", async () => {
    const bytes = await binary(
      message(trip("early"), trip("gone", 3), {
        Id: "v",
        Vehicle: {
          Trip: { TripId: "early", RouteId: "3" },
          Vehicle: { Id: "bus-1" },
          Position: { Latitude: 37.5, Longitude: -122.25, Bearing: 90 },
          StopId: "oak",
          Timestamp: seconds,
        },
      }),
    );
    const feed = await Effect.runPromise(decodeGtfsRealtimeFeed(bytes));

    expect(feed.header.timestamp).toBe(now);
    expect(feed.tripUpdates).toMatchObject([
      { tripId: "early", stopId: "oak", predictedTime: now + 120_000, delaySeconds: -60 },
    ]);
    expect(feed.vehiclePositions).toMatchObject([
      { tripId: "early", routeId: "3", latitude: 37.5, longitude: -122.25 },
    ]);
    expect(decodeStationTripUpdates(bytes).map((call) => call.tripId)).toEqual(["early"]);
  });

  it.each([
    ["a missing header", encode({ Entities: [] })],
    ["a missing entity list", encode({ Header: { GtfsRealtimeVersion: "1.0" } })],
    ["an unrecognized entity", message({ Id: "x", Journey: {} })],
    ["a mistyped time", message({ Id: "x", TripUpdate: { Timestamp: "soon" } })],
  ])("fails %s", async (_name, bytes) => {
    await expect(binary(bytes)).rejects.toThrow();
  });
});

const alerts = (bytes: Uint8Array) =>
  Effect.runPromise(
    decodeGtfsRealtimeJsonAlertFeed(
      bytes,
      now,
      undefined,
      "en-CA",
      "en-US",
      undefined,
      "sample",
      undefined,
      "pascal-case",
    ),
  );

describe("PascalCase GTFS-RT headings", () => {
  const heading = async (bearing: number) => {
    const bytes = await binary(
      message({
        Id: "v",
        Vehicle: {
          Trip: { TripId: "t", RouteId: "3" },
          Position: { Latitude: 37.5, Longitude: -122.25, Bearing: bearing },
          Timestamp: seconds,
        },
      }),
    );
    return (await Effect.runPromise(decodeGtfsRealtimeFeed(bytes))).vehiclePositions[0]!.bearing;
  };

  it.each([
    [-90, 270],
    [-180, 180],
    [0, 0],
    [350, 350],
  ])("reads a published %s degrees as %s", async (published, read) => {
    await expect(heading(published)).resolves.toBe(read);
  });

  it("still fails a heading outside the signed range", async () => {
    await expect(heading(-181)).rejects.toThrow();
  });
});

describe("PascalCase GTFS-RT alerts", () => {
  it("reads published periods, selectors, text and effect", async () => {
    const feed = await alerts(
      message({
        Id: "notice",
        TripUpdate: null,
        Alert: {
          ActivePeriods: [{ Start: seconds - 60, End: seconds + 60 }],
          InformedEntities: [{ RouteID: "3", StopId: "oak", DirectionId: 0, Trip: null }],
          Effect: 4,
          HeaderText: { Translations: [{ Text: "Oak detour", Language: "en" }] },
        },
      }),
    );

    expect(feed.alerts).toMatchObject([
      {
        id: "notice",
        title: "Oak detour",
        effect: "DETOUR",
        startsAt: now - 60_000,
        endsAt: now + 60_000,
        targets: [{ routeId: "3", stopId: "oak", directionId: undefined }],
      },
    ]);
  });

  it("reads a period bound of 0 as unset", async () => {
    const feed = await alerts(
      message({
        Id: "open",
        Alert: {
          ActivePeriods: [
            { Start: seconds - 600, End: seconds - 300 },
            { Start: seconds - 60, End: 0 },
          ],
        },
      }),
    );

    expect(feed.alerts[0]!.activePeriods?.at(-1)).toEqual({
      startsAt: now - 60_000,
      endsAt: undefined,
    });
  });

  it.each([
    [1, "NO_SERVICE"],
    [9, "STOP_MOVED"],
    [10, "NO_EFFECT"],
    [11, "ACCESSIBILITY_ISSUE"],
    ["DETOUR", "DETOUR"],
  ])("names effect %s", async (effect, name) => {
    const feed = await alerts(message({ Id: "n", Alert: { Effect: effect } }));

    expect(feed.alerts.map((alert) => alert.effect)).toEqual([name]);
  });

  it("reads an absent effect as the protocol default", async () => {
    const feed = await alerts(message({ Id: "n", Alert: {} }));

    expect(feed.alerts.map((alert) => alert.effect)).toEqual(["UNKNOWN_EFFECT"]);
  });

  it.each([0, 99, "SOMETHING_NEW", "NoService", "1"])(
    "fails a stated effect it cannot name (%s) rather than guessing",
    async (effect) => {
      await expect(alerts(message({ Id: "n", Alert: { Effect: effect } }))).rejects.toThrow();
    },
  );

  it.each([
    ["a missing entity list", encode({ Header: { GtfsRealtimeVersion: "1.0" } })],
    ["an entity without an alert", message({ Id: "n", Notice: {} })],
  ])("fails %s rather than reading it as clear", async (_name, bytes) => {
    await expect(alerts(bytes)).rejects.toThrow();
  });
});

describe("a bare PascalCase alert list", () => {
  const list = (document: unknown) =>
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [
        {
          type: "gtfs-rt",
          url: "https://sample.test/list",
          format: "json",
          jsonKeys: "pascal-case",
          entityList: true,
          emptyIsStale: true,
        },
      ],
      manifest: {
        alertInterpretation: {
          rules: [
            {
              match: { textIncludes: ["closed"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      stationIndex: makeStationSchematic(["Hub", "Pier"]).stationIndex,
      fetch: async () => new Response(JSON.stringify(document)),
      now: () => now,
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    });
  const text = (value: string) => ({ Translation: [{ Text: value, Language: "en" }] });

  it("reads numeric ids, untitled notices and published stop scope", async () => {
    const snapshot = await Effect.runPromise(
      list([
        {
          Id: 41,
          Source: "STAFF",
          Alert: {
            InformedEntity: [{ AgencyId: "x" }, { AgencyId: "x", StopId: "hub" }],
            HeaderText: text(""),
            DescriptionText: text("Hub entrance closed."),
          },
        },
      ]),
    );

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts).toMatchObject([
      {
        id: "41",
        title: "Hub entrance closed.",
        severity: "severe",
        scope: "station",
        affectedStations: [{ stationId: "hub" }],
      },
    ]);
  });

  it("never narrows a notice that names no stop from its wording", async () => {
    const snapshot = await Effect.runPromise(
      list([
        {
          Id: 7,
          Alert: {
            InformedEntity: [{ AgencyId: "x" }],
            DescriptionText: text("Line closed between Hub and Pier stations."),
          },
        },
      ]),
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "network", severity: "severe" }]);
  });

  it("keeps notices that share a header and scope as separate incidents", async () => {
    const entity = (id: string, description: string) => ({
      Id: id,
      Alert: { HeaderText: text("Station closed"), DescriptionText: text(description) },
    });
    const snapshot = await Effect.runPromise(
      list([entity("a", "North side."), entity("b", ""), entity("c", "South side.")]),
    );
    const incidents = snapshot.alerts.map((alert) => incidentKeyForAlert("fictional", alert));

    expect(new Set(incidents).size).toBe(3);
  });

  it("reads an empty list as stale, never as all clear", async () => {
    const snapshot = await Effect.runPromise(list([]));

    expect(snapshot).toMatchObject({ freshness: "stale", alerts: [] });
    expect(snapshot.partialRead).toBeUndefined();
  });

  it.each([
    ["an object", { Entities: [] }],
    ["an entity without an alert", [{ Id: 1 }]],
    ["a non-object entry", ["closed"]],
  ])("fails %s", async (_name, document) => {
    await expect(Effect.runPromise(list(document))).rejects.toThrow();
  });
});
