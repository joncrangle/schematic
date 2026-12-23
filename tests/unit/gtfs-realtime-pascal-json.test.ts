import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeGtfsRealtimeFeed } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { decodeGtfsRealtimeJsonAlertFeed } from "~/infrastructure/realtime/gtfsRealtimeJsonDecoder";
import { gtfsRealtimeBytes } from "~/infrastructure/realtime/gtfsRealtimePascalJson";
import { makeStationSchematic } from "../helpers/agency-fixtures";

const now = Date.parse("2026-03-03T12:00:00Z");
const seconds = now / 1000;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const message = (...entities: unknown[]) =>
  encode({
    Header: { GtfsRealtimeVersion: "1.0", incrementality: 0, Timestamp: seconds },
    Entities: entities,
  });
const binary = (bytes: Uint8Array) =>
  Effect.runPromise(gtfsRealtimeBytes({ jsonKeys: "pascal-case" }, bytes));

describe("PascalCase GTFS-RT trips and vehicles", () => {
  it("fails an unrecognized entity", async () => {
    const bytes = message({ Id: "x", Journey: {} });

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
    [0, 0],
  ])("reads a published %s degrees as %s", async (published, read) => {
    await expect(heading(published)).resolves.toBe(read);
  });
});

describe("PascalCase GTFS-RT alerts", () => {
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

  it("reads an absent effect as the protocol default", async () => {
    const feed = await alerts(message({ Id: "n", Alert: {} }));

    expect(feed.alerts.map((alert) => alert.effect)).toEqual(["UNKNOWN_EFFECT"]);
  });

  it("fails a stated effect it cannot name (1) rather than guessing", async () => {
    await expect(alerts(message({ Id: "n", Alert: { Effect: "1" } }))).rejects.toThrow();
  });

  it("fails a missing entity list rather than reading it as clear", async () => {
    const bytes = encode({ Header: { GtfsRealtimeVersion: "1.0" } });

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

  it("gives a renumbered notice with a changed list under the operator the same id", async () => {
    const before = [operator, hub];
    const after = [operator];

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

  it("drops route scope from every part of an operator-wide notice", async () => {
    const snapshot = await Effect.runPromise(
      list([staffNotice(1, "Station closed.", [operator, { ...hub, RouteId: "R1" }])]),
    );

    expect(snapshot.alerts[0]!.targets).toEqual([
      { station: expect.objectContaining({ stationId: "hub" }) },
    ]);
  });

  it("reads a trip notice with effect 1 as severe", async () => {
    const notice = staffNotice(1, "Train closed.", [{ RouteId: "R1", Trip: { TripId: "t1" } }]);
    const snapshot = await Effect.runPromise(
      list([{ ...notice, Alert: { ...notice.Alert, Effect: 1 } }]),
    );

    expect(snapshot.alerts).toMatchObject([{ severity: "severe" }]);
    expect(snapshot.alerts[0]!.scope === "trip").toBe(false);
  });

  it("keeps another agency's operator selector from widening its stop scope (standard keys)", async () => {
    const selectors = [{ agency_id: "x" }, { agency_id: "x", stop_id: "hub" }];
    const header = { gtfs_realtime_version: "2.0" };
    const alert = { informed_entity: selectors, header_text: { translation: [{ text: "Hub" }] } };
    const document = { header, entity: [{ id: "a", alert }] };
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "fictional",
        sources: [
          { type: "gtfs-rt", url: "https://sample.test/feed", format: "json", jsonKeys: undefined },
        ],
        stationIndex: makeStationSchematic(["Hub"]).stationIndex,
        fetch: async () => new Response(JSON.stringify(document)),
        now: () => now,
        timeZone: "UTC",
        hostingTarget: "self-hosted",
      }),
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "station" }]);
  });

  it("reads an empty list as stale, never as all clear", async () => {
    const snapshot = await Effect.runPromise(list([]));

    expect(snapshot).toMatchObject({ freshness: "stale", alerts: [] });
    expect(snapshot.partialRead).toBeUndefined();
  });

  it("fails an object", async () => {
    const document = { Entities: [] };

    await expect(Effect.runPromise(list(document))).rejects.toThrow();
  });
});
