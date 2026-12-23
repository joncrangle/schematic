import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { AlertInterpretationRuleSchema, AlertSourceSchema } from "~/agencies/types";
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

  it("leaves out a heading outside the signed range", async () => {
    await expect(heading(-181)).resolves.toBeUndefined();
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
          standingNotices: ["Mind the gap."],
          rules: [
            {
              priority: 3,
              match: { textIncludes: ["closed"] },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 2,
              match: { effects: ["NO_SERVICE"] },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 1,
              match: { textIncludes: ["gap"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      // Each station has two platforms, so one listed alone is part of its station.
      stationIndex: makeStationSchematic(["Hub", "Pier"]).stationIndex!.map((station) => ({
        ...station,
        platformIds: [...station.platformIds, `${station.schematicId}-north`],
      })),
      fetch: async () => new Response(JSON.stringify(document)),
      now: () => now,
      timeZone: "UTC",
      hostingTarget: "self-hosted",
    });
  const text = (value: string) => ({ Translation: [{ Text: value, Language: "en" }] });

  const staffNotice = (id: number | string, description: string, selectors: unknown[]) => ({
    Id: id,
    Source: "STAFF",
    Alert: {
      InformedEntity: selectors,
      HeaderText: text(""),
      DescriptionText: text(description),
    },
  });
  const operator = { AgencyId: "x" };
  const hub = { AgencyId: "x", StopId: "hub" };

  it("reads untitled notices and published stop scope", async () => {
    const snapshot = await Effect.runPromise(
      list([staffNotice(41, "Hub entrance closed.", [hub])]),
    );

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts).toMatchObject([
      {
        title: "Hub entrance closed.",
        severity: "severe",
        scope: "station",
        affectedStations: [{ stationId: "hub" }],
      },
    ]);
  });

  it.each([
    ["listed first", [operator, hub, { ...operator, StopId: "pier" }]],
    ["listed last", [hub, { ...operator, StopId: "pier" }, operator]],
    ["beside a route", [{ ...operator, RouteId: "R1" }, operator]],
    ["beside a trip", [{ ...operator, Trip: { TripId: "t1" } }, operator]],
  ])("keeps a notice operator-wide when the operator selector is %s", async (_name, selectors) => {
    const snapshot = await Effect.runPromise(
      list([staffNotice(41, "Station closed between Hub and Pier.", selectors)]),
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "network", severity: "severe" }]);
    expect(snapshot.alerts[0]!.affectedRouteIds).toBeUndefined();
  });

  it.each([
    ["one stop", [hub], [hub]],
    ["a changed list under the operator", [operator, hub], [operator]],
  ])("gives a renumbered notice with %s the same id", async (_name, before, after) => {
    const read = (id: number, description: string, selectors: unknown[]) =>
      Effect.runPromise(list([staffNotice(id, description, selectors)]));
    const [first, second, edited] = await Promise.all([
      read(41, "Hub entrance closed.", before),
      read(9300, "Hub  entrance closed. ", after),
      read(41, "Pier entrance closed.", before),
    ]);

    expect(second.alerts[0]!.id).toBe(first.alerts[0]!.id);
    expect(edited.alerts[0]!.id).not.toBe(first.alerts[0]!.id);
  });

  it("keeps a publisher's text id through an edit", async () => {
    const snapshot = await Effect.runPromise(
      list([staffNotice("notice-a", "Hub entrance closed.", [hub])]),
    );

    expect(snapshot.alerts[0]!.id).toBe("notice-a");
  });

  it.each([
    ["station", [{ StopId: "hub" }], [{ StopId: "pier" }], undefined],
    ["route", [{ RouteId: "R1" }], [{ RouteId: "R2" }], undefined],
    ["effect", [{ StopId: "hub" }], [{ StopId: "hub" }], 1],
    ["trip", [{ Trip: { TripId: "t1" } }], [{ Trip: { TripId: "t2" } }], undefined],
  ])(
    "separates notices with one text that differ by %s",
    async (_name, selectors, otherSelectors, otherEffect) => {
      const second = staffNotice(2, "Station closed.", otherSelectors);
      const snapshot = await Effect.runPromise(
        list([
          staffNotice(1, "Station closed.", selectors),
          { ...second, Alert: { ...second.Alert, Effect: otherEffect } },
        ]),
      );
      const incidents = snapshot.alerts.map((alert) => incidentKeyForAlert("fictional", alert));

      expect(new Set(incidents).size).toBe(2);
      expect(new Set(snapshot.alerts.map((alert) => alert.id)).size).toBe(2);
    },
  );

  it("drops route scope from every part of an operator-wide notice", async () => {
    const snapshot = await Effect.runPromise(
      list([staffNotice(1, "Station closed.", [operator, { ...hub, RouteId: "R1" }])]),
    );

    expect(snapshot.alerts[0]!.targets).toEqual([
      { station: expect.objectContaining({ stationId: "hub" }) },
    ]);
  });

  it.each([
    ["a stated loss of service at one platform", 1, "Boarding changes."],
    ["loss wording at one platform", undefined, "Platform closed."],
  ])("never reduces %s", async (_name, effect, description) => {
    const notice = staffNotice(1, description, [{ StopId: "hub-north" }]);
    const snapshot = await Effect.runPromise(
      list([{ ...notice, Alert: { ...notice.Alert, Effect: effect } }]),
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "station", severity: "severe" }]);
  });

  it.each([
    [1, "severe", "line"],
    [3, "degraded", "trip"],
  ])("reads a trip notice with effect %s as %s", async (effect, severity, scope) => {
    const notice = staffNotice(1, "Train closed.", [{ RouteId: "R1", Trip: { TripId: "t1" } }]);
    const snapshot = await Effect.runPromise(
      list([{ ...notice, Alert: { ...notice.Alert, Effect: effect } }]),
    );

    expect(snapshot.alerts).toMatchObject([{ severity }]);
    expect(snapshot.alerts[0]!.scope === "trip").toBe(scope === "trip");
  });

  it.each([
    ["the exact reminder", "", "Mind the gap.", undefined, true, "degraded"],
    ["the reminder with no effect stated", "", "Mind the gap.", 10, true, "degraded"],
    ["a stated delay", "", "Mind the gap.", 3, undefined, "severe"],
    [
      "a reminder title over other text",
      "Mind the gap.",
      "Closed.",
      undefined,
      undefined,
      "severe",
    ],
  ])("reads %s", async (_name, header, description, effect, standing, severity) => {
    const notice = staffNotice(1, description, [operator]);
    const snapshot = await Effect.runPromise(
      list([{ ...notice, Alert: { ...notice.Alert, HeaderText: text(header), Effect: effect } }]),
    );

    expect(snapshot.alerts[0]!.standing).toBe(standing);
    expect(snapshot.alerts[0]!.severity).toBe(severity);
  });

  it.each([
    ["standard keys", undefined],
    ["PascalCase keys", "pascal-case" as const],
  ])(
    "keeps another agency's operator selector from widening its stop scope (%s)",
    async (_name, jsonKeys) => {
      const selectors = [{ agency_id: "x" }, { agency_id: "x", stop_id: "hub" }];
      const header = { gtfs_realtime_version: "2.0" };
      const alert = { informed_entity: selectors, header_text: { translation: [{ text: "Hub" }] } };
      const document = jsonKeys
        ? {
            Header: { GtfsRealtimeVersion: "2.0" },
            Entities: [
              {
                Id: "a",
                Alert: {
                  InformedEntity: [{ AgencyId: "x" }, { AgencyId: "x", StopId: "hub" }],
                  HeaderText: text("Hub"),
                },
              },
            ],
          }
        : { header, entity: [{ id: "a", alert }] };
      const snapshot = await Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "fictional",
          sources: [{ type: "gtfs-rt", url: "https://sample.test/feed", format: "json", jsonKeys }],
          stationIndex: makeStationSchematic(["Hub"]).stationIndex,
          fetch: async () => new Response(JSON.stringify(document)),
          now: () => now,
          timeZone: "UTC",
          hostingTarget: "self-hosted",
        }),
      );

      expect(snapshot.alerts).toMatchObject([{ scope: "station" }]);
    },
  );

  it("rejects a text pattern that is not a regular expression", () => {
    const declare = Schema.decodeUnknownSync(AlertInterpretationRuleSchema);
    const rule = (pattern: string) => ({
      match: { textPatterns: [pattern] },
      result: { kind: "delay", severity: "degraded" },
    });

    expect(() => declare(rule("("))).toThrow();
    expect(() => declare(rule("closed"))).not.toThrow();
  });

  it.each([
    ["protobuf", { format: "protobuf" as const, jsonKeys: "pascal-case" as const }],
    ["standard JSON keys", { format: "json" as const }],
  ])("rejects an entity list declared with %s", (_name, wire) => {
    const declare = Schema.decodeUnknownSync(AlertSourceSchema);
    const source = { type: "gtfs-rt", url: "https://sample.test/list", entityList: true };

    expect(() => declare({ ...source, ...wire })).toThrow();
    expect(() => declare({ ...source, format: "json", jsonKeys: "pascal-case" })).not.toThrow();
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

  it("never narrows a notice that names only a route from its wording", async () => {
    const snapshot = await Effect.runPromise(
      list([
        {
          Id: 8,
          Alert: {
            InformedEntity: [{ AgencyId: "x", RouteId: "R1" }],
            HeaderText: text("No service at Hub"),
            DescriptionText: text("No service at Hub."),
          },
        },
      ]),
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "route", severity: "severe" }]);
    expect(snapshot.alerts[0]?.affectedStations).toBeUndefined();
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
