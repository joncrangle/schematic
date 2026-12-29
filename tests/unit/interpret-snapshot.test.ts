import { Schema } from "effect";
import type { SchematicStationId } from "~/agencies/types";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import {
  makeStationSchematic,
  makeTestProvider,
  makeTestSchematic,
} from "../helpers/agency-fixtures";
import { describe, expect, it } from "vitest";
import {
  deriveLineStatuses,
  interpretSnapshot,
  type InterpretSnapshotOptions,
} from "~/domain/interpretSnapshot";
import { buildMapModel, deriveMapProjection } from "~/core/map";
import {
  doesAlertMatchSubscription,
  incidentKeyForAlert,
} from "~/services/notifications/AlertEvaluatorService";
import {
  filterStationAlerts,
  getStationOverallStatus,
  stationRoutes,
} from "~/domain/stationAlerts";
import { PLACEHOLDER_ALERT_TITLE } from "~/domain/alerts/placeholderTitle";
import { surfaceAlertLabel } from "~/domain/surface/surfaceAlerts";
import { decodeGtfsRealtimeSync } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { encodeAlertEntity, encodeFeed } from "../helpers/gtfs-rt-binary";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import type { DecodedFeed, GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import type {
  AgencyAlert,
  AgencyManifest,
  AlertInterpretationRule,
  Schematic,
} from "~/agencies/types";
import { AgencySnapshotSchema } from "~/agencies/types";

const NOW = 1_800_000_000_000;

function feed(alerts: DecodedFeed["alerts"], timestamp = NOW): DecodedFeed {
  return {
    header: { version: "2.0", timestamp },
    tripUpdates: [],
    vehiclePositions: [],
    alerts,
  };
}

const railSchematic = makeStationSchematic(["North", "Campus", "South"], "R1");
const railManifest = makeTestProvider({
  alertInterpretation: {
    lineIds: ["R1"],
    rules: [
      {
        priority: 200,
        match: {
          textIncludes: ["pedestrian bridge", "station access", "access route", "stairway"],
        },
        result: { kind: "accessibility", severity: "normal" },
      },
    ],
  },
}).manifest;
const defaultManifest = makeTestProvider().manifest;
const frenchAlertManifest = makeTestProvider({
  alertInterpretation: {
    rules: [
      {
        priority: 400,
        match: {
          textIncludes: ["aucun service", "service interrompu", "voyage annulé"],
        },
        result: { kind: "suspension", severity: "severe" },
      },
      {
        priority: 100,
        match: { titleIncludes: ["déviation"] },
        result: { kind: "information", severity: "normal", serviceChange: "detour" },
      },
    ],
  },
}).manifest;
const metroSchematic = {
  ...makeStationSchematic(["North", "Middle", "South", "Hub", "Campus"], "5"),
  stationAliases: { "old-campus": "campus" },
};

function interpretFixtureAlert(
  alerts: DecodedFeed["alerts"],
  now = NOW,
): ReturnType<typeof interpretSnapshot> {
  return interpretSnapshot(feed(alerts, now), {
    agencyId: "regional",
    now,
    manifest: railManifest as unknown as AgencyManifest,
    stationIndex: railSchematic.stationIndex,
    schematic: railSchematic,
  });
}

it("doesn't title a notice with a headline that only says Message", () => {
  const titled = (headline: string) =>
    decodeGtfsRealtimeSync(
      encodeFeed(NOW / 1000, [
        encodeAlertEntity({ id: "a", selectors: [{ routeId: "19" }], effect: 8, headline }),
      ]),
    ).alerts[0]?.title;
  expect(titled("Message")).toBe(PLACEHOLDER_ALERT_TITLE);
  expect(titled("Message to Route 19 riders")).toBe("Message to Route 19 riders");
});

describe("a detour onto temporary stops", () => {
  const detour = (affectedStations: string[], overrides: Partial<GenericAlert> = {}) => ({
    id: "detour",
    title: "Route R1 detour",
    description: "Buses use temporary stops.",
    startsAt: NOW - 1000,
    updatedAt: NOW,
    effect: "DETOUR",
    routeIds: ["R1"],
    affectedStations,
    ...overrides,
  });
  const interpretWithStaticStops = (alert: ReturnType<typeof detour>) =>
    interpretSnapshot(feed([alert]), {
      agencyId: "regional",
      now: NOW,
      manifest: railManifest as unknown as AgencyManifest,
      stationIndex: railSchematic.stationIndex,
      schematic: railSchematic,
      knownStopIds: new Set(["feed-campus", "1700"]),
    });
  const cards = (alert: ReturnType<typeof detour>) => {
    const [read] = interpretWithStaticStops(alert).alerts;
    return railSchematic.stations.map(
      (station) =>
        filterStationAlerts(
          [read!],
          station.id,
          station.name,
          station.lines,
          stationRoutes(station, railSchematic.stationIndex),
        ).length,
    );
  };

  it("reaches every station on its route when no named stop is in the static feed", () => {
    const [read] = interpretWithStaticStops(detour(["9901", "9902"])).alerts;

    expect(read).toMatchObject({ scope: "line", affectedLineIds: ["R1"] });
    expect(cards(detour(["9901", "9902"]))).toEqual([1, 1, 1]);
  });

  it("stays at a named stop the static feed lists", () => {
    expect(interpretWithStaticStops(detour(["feed-campus"])).alerts[0]).toMatchObject({
      scope: "station",
    });
    expect(cards(detour(["feed-campus"]))).toEqual([0, 1, 0]);
  });
  it("keeps a widened detour's incident key as when the static feed's stops cannot be read", () => {
    const alert = detour(["9901", "9902"]);
    const widened = interpretWithStaticStops(alert).alerts[0]!;
    const unread = interpretFixtureAlert([alert]).alerts[0]!;

    expect(widened.scope).toBe("line");
    expect(unread.scope).not.toBe("line");
    expect(incidentKeyForAlert("regional", widened)).toBe(incidentKeyForAlert("regional", unread));
  });
});

describe("structured effect outranks prose", () => {
  it("keeps an unstructured active suspension severe: No service until the obstruction is cleared", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "active",
          description: "No service until the obstruction is cleared",
          routeIds: ["301"],
        } as never,
      ]),
      { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
    );
    expect(snapshot.alerts[0]?.severity).toBe("severe");
    expect(snapshot.alerts[0]?.kind).toBe("suspension");
  });
  it("keeps a structured NO_SERVICE severe despite stop has reopened", () => {
    // A resolution rule matches prose anywhere in the alert, and its terms are
    // not specific to a resolution: "lifted" is also "speed restriction lifted"
    // and "cleared" is also "snow has cleared", both describing an ongoing
    // severe disruption. Applying that tier before the structured effect hid a
    // live no-service alert behind a word in its own description.
    const snapshot = interpretFixtureAlert([
      {
        id: "a1",
        effect: "NO_SERVICE",
        description: "Bus stop has reopened.",
        routeIds: ["R1"],
      } as never,
    ]);

    expect(snapshot.alerts[0]?.kind).toBe("suspension");
    expect(snapshot.alerts[0]?.severity).toBe("severe");
  });

  it.each([
    "Harbor Line service, which was suspended earlier, is back on schedule",
    "Quiet Commute cars are suspended on Harbor Line trains",
    "Route 62 is back to normal following a suspension",
  ])("rates a harmless suspension severe only with anything else said: %s", (title) => {
    const texts = [title, `${title} Monday`, `${title}. Route 10 is out.`];
    const severities = texts.map((text) => {
      const alert = { id: "a1", title: text, routeIds: ["R1"] };
      return interpretFixtureAlert([alert as never]).alerts[0]?.severity;
    });
    expect(severities).toEqual(["normal", "severe", "severe"]);
  });

  it("still derives a severe suspension from unstructured prose", () => {
    const snapshot = interpretFixtureAlert([
      { id: "a1", description: "There will be no service tonight.", routeIds: ["R1"] } as never,
    ]);

    expect(snapshot.alerts[0]?.kind).toBe("suspension");
    expect(snapshot.alerts[0]?.severity).toBe("severe");
  });
});

describe("denials of more service", () => {
  const read = (description: string) => {
    const [alert] = interpretSnapshot(
      feed([
        {
          id: "extra",
          title: "Holiday service",
          description,
          routeIds: ["5"],
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
    ).alerts;
    return alert?.severity;
  };

  it("reads one as a loss unless the notice adds service", () => {
    const added = "Nous avons ajouté un service de train spécial.";
    expect({
      besideAdded: read(`${added} Il n’y aura aucun service de train supplémentaire.`),
      alone: read("Aucun service supplémentaire."),
      openEnded: read(`${added} Aucun service supplémentaire jusqu’à nouvel ordre.`),
      withRegular: read(`${added} Aucun service supplémentaire ni régulier.`),
      withLoss: read(`${added} Aucun service, et aucun autobus supplémentaire.`),
      besideReplacement: read(
        "Nous avons ajouté des navettes en bus. Aucun service supplémentaire.",
      ),
    }).toEqual({
      besideAdded: "normal",
      alone: "severe",
      openEnded: "severe",
      withRegular: "severe",
      withLoss: "severe",
      besideReplacement: "severe",
    });
  });

  it("keeps an English one on the stops it names", () => {
    const [alert] = interpretSnapshot(
      feed([
        {
          id: "extra",
          title: "Holiday service",
          description:
            "Extra trains will run tonight. There will be no additional service on all lines.",
          affectedStations: ["north"],
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
    ).alerts;
    expect(alert?.scope).toBe("station");
  });
});

describe("French operator wording", () => {
  it("classifies explicit French service suspensions and resolves entre/et spans", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "french-suspension",
          title: "Aucun service entre North et South",
          description: "Service interrompu pendant les travaux.",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        manifest: frenchAlertManifest as unknown as AgencyManifest,
        schematic: metroSchematic as unknown as Schematic,
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "suspension",
      severity: "severe",
      fromStation: { stationId: "north", stationName: "North" },
      toStation: { stationId: "south", stationName: "South" },
    });
  });
});

describe("interpretSnapshot (Core alert interpretation)", () => {
  // Feed stop IDs that the shared closure fixtures publish as a station.
  const stopNames: Readonly<Record<string, string>> = { "12": "Campus" };

  const expectWide = (
    records: readonly Partial<GenericAlert>[],
    options?: Partial<InterpretSnapshotOptions>,
    stops?: readonly string[],
  ) => {
    for (const [routeIds, scope] of [
      [undefined, "network"],
      [["blue"], "line"],
    ] as const) {
      const snapshot = interpretRecords(
        records.map((record) => ({ ...record, routeIds })),
        options,
      );
      expect(snapshot.alerts).toHaveLength(1);
      expect(snapshot.alerts[0]).toMatchObject({ scope, severity: "severe" });
      expect(snapshot.alerts[0]?.affectedStations?.map((station) => station.stationName)).toEqual(
        stops,
      );
      expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
    }
  };

  it("prioritizes GTFS-RT effect NO_SERVICE", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "a1",
          title: "Routine information",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "NO_SERVICE",
          routeIds: ["blue"],
        },
      ]),
      { agencyId: "metro", now: NOW, lineIds: ["blue"] },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "suspension",
      severity: "severe",
      affectedLineIds: ["blue"],
    });
  });

  const raising: AlertInterpretationRule = {
    raisesOnly: true,
    match: {
      textIncludes: [
        "suspended",
        "cancelled",
        "no buses",
        "no service",
        "closed",
        "not running",
        "not be running",
        "will not run",
        "stop closure",
        "paused",
        "halted",
        "suspension",
        "cancellation",
      ],
      excludeEffects: ["ACCESSIBILITY_ISSUE"],
    },
    result: { kind: "suspension", severity: "severe" },
  };
  // A pattern reads a notice the same way, so a stop number may stand between the words.
  const patterned: AlertInterpretationRule = {
    raisesOnly: true,
    match: { textPatterns: [String.raw`\bstops? \d+ (?:is )?closed\b`] },
    result: { kind: "suspension", severity: "severe" },
  };
  // Rates every notice itself, as an agency's detour rule would, so only the raising
  // rule can make one severe.
  const standing: AlertInterpretationRule = {
    priority: -1,
    match: {},
    result: { kind: "delay", severity: "degraded" },
  };
  const rated = (
    title: string,
    description: string,
    overrides: Partial<GenericAlert> = {},
    rules = [standing, raising, patterned],
  ) =>
    interpretSnapshot(
      feed([{ id: "n", title, description, startsAt: NOW - 1, updatedAt: NOW, ...overrides }]),
      { agencyId: "metro", now: NOW, rules },
    ).alerts[0]!;

  it.each([
    ["Update", "Service is not suspended. Buses detour on Elm Street."],
    ["Update", "Cancellation of detour; normal routing"],
    ["Update", "Stop 6451 closed earlier; service now running."],
    ["Update", "Route 5 buses will not run beyond the Fictional Mall stop."],
  ])("does not raise a restored or denied loss: %s. %s", (title, description) => {
    expect(rated(title, description)).toMatchObject({ severity: "degraded" });
  });

  it("keeps an excluded effect's notice unraised whatever further effects it carries", () => {
    const notice = { effect: "ACCESSIBILITY_ISSUE", raisingEffects: ["DETOUR"] };

    expect(rated("Lift", "The lift is closed.", notice)).toMatchObject({ severity: "degraded" });
  });

  // The numeric platform id proves a bare number never counts as a station reference.
  const closureStations = {
    stationIndex: [
      ["Elm Street", "1700"],
      ["Oak Park", "2"],
      ["9 St.", "17"],
      ["North Station", "18"],
      ["The Pines", "19"],
      ["41", "20"],
      ["Downtown", "3"],
      ["City Centre", "4"],
      ["City Center", "5"],
      ["Centre", "6"],
      ["Uptown", "7"],
      ["Midtown", "8"],
      ["The Mall", "9"],
      ["University", "10"],
      ["College", "11"],
      ["Campus", "12"],
      ["Hospital", "13"],
      ["Airport Station", "14"],
      ["Terminal", "15"],
      ["Harbour Terminal", "16"],
      ["Hawaiʻi Street", "21"],
    ].map(([name, platform]) => ({
      id: name!,
      name: name!,
      lat: 0,
      lon: 0,
      lines: ["blue"],
      platformIds: [platform!],
    })),
    schematic: { stations: [], stationAliases: {} },
  };

  it.each(["No service at Elm Street весь", "No service at Elm Street -"])(
    "keeps the wider scope and severity of '%s'",
    (title) => {
      const alert = { id: "closure", title, startsAt: NOW - 1_000, updatedAt: NOW };
      const interpret = (routeIds?: string[]) =>
        interpretSnapshot(feed([{ ...alert, routeIds }]), {
          agencyId: "metro",
          now: NOW,
          lineIds: ["blue"],
          ...closureStations,
        }).alerts[0];

      expect(interpret()).toMatchObject({ scope: "network", severity: "severe" });
      expect(interpret(["blue"])).toMatchObject({ scope: "line", severity: "severe" });
    },
  );

  it.each([
    "No service at stop #1234. Please use stop #5678 instead.",
    "No Service at Elm Street",
    "No service at the Elm Street station due to repairs",
  ])("scopes '%s' to the station without lowering its severity", (title) => {
    const snapshot = interpretSnapshot(
      feed([{ id: "closure", title, startsAt: NOW - 1_000, updatedAt: NOW }]),
      { agencyId: "metro", now: NOW, ...closureStations },
    );

    expect(snapshot.alerts[0]).toMatchObject({ scope: "station", severity: "severe" });
  });

  const interpretClosure = (alert: Partial<GenericAlert>) => {
    const snapshot = interpretSnapshot(
      feed([{ id: "closure", title: "", startsAt: NOW - 1_000, updatedAt: NOW, ...alert }]),
      { agencyId: "metro", now: NOW, lineIds: ["blue"], ...closureStations },
    );
    return {
      scope: snapshot.alerts[0]?.scope,
      severity: snapshot.alerts[0]?.severity,
      line: deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity,
    };
  };

  it("keeps 'No service at this stop Sunday' / '' network or line wide with severe line status", () => {
    const title = "No service at this stop Sunday";
    const description = "";

    expect(interpretClosure({ title, description })).toEqual({
      scope: "network",
      severity: "severe",
      line: "severe",
    });
    expect(interpretClosure({ title, description, routeIds: ["blue"] })).toEqual({
      scope: "line",
      severity: "severe",
      line: "severe",
    });
  });

  it("keeps an explicit unrestricted mark when parallel copies merge", () => {
    const alert = { id: "closure", title: "No service at this stop", startsAt: NOW - 1_000 };
    const snapshot = interpretSnapshot(
      feed([
        { ...alert, updatedAt: NOW },
        { ...alert, updatedAt: NOW, stopScoped: false },
      ]),
      { agencyId: "metro", now: NOW },
    );

    expect(snapshot.alerts.map((merged) => merged.scope)).toEqual(["network"]);
  });

  it("infers no stop ID from a notice the source marks as not stop scoped", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "closure",
          title: "Stop #12 closed",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          stopScoped: false,
        },
      ]),
      { agencyId: "metro", now: NOW, interpretation: { stopIdPattern: "Stop #(\\d+)" } },
    );

    expect(snapshot.alerts[0]).toMatchObject({ scope: "network" });
    expect(snapshot.alerts[0]?.affectedStations).toBeUndefined();
  });

  const interpretRecords = (
    records: readonly Partial<GenericAlert>[],
    options: Partial<InterpretSnapshotOptions> = {},
  ) =>
    interpretSnapshot(
      feed(
        records.map((record) => ({
          id: "closure",
          title: "",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          ...record,
        })),
      ),
      { agencyId: "metro", now: NOW, lineIds: ["blue"], ...closureStations, ...options },
    );
  const identifiedStops: Partial<InterpretSnapshotOptions> = {
    interpretation: {
      stopIdPattern:
        "(?:Stop\\s*#(?=\\d+\\s*(?:at\\b|\\(|has\\b|have\\b|will\\b|temporarily\\b|and\\b))|#(?=\\d{6})|\\((?=\\d+\\) Stop Closure))(\\d+)",
      rules: [
        {
          priority: 300,
          match: { textIncludes: ["closed", "closure", "relocated", "no service"] },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    },
  };

  const stopTies: [string, Partial<GenericAlert>][] = [
    [
      "a source mark and stop target",
      { stopScoped: true, affectedStations: ["1700"], targets: [{ stopId: "1700" }] },
    ],
    ["a source mark alone", { stopScoped: true }],
    ["a listed stop", { affectedStations: ["1700"] }],
    ["a stop selector", { targets: [{ stopId: "1700", routeId: "blue" }] }],
  ];

  it.each(stopTies)("takes a network-wide suspension tied by %s to every rider", (_, tie) => {
    const rider = {
      favouriteLines: [{ agencyId: "metro", lineId: "red" }],
      favouriteStations: [],
      favouriteSurfaceRoutes: [],
    } as unknown as PushSubscriptionRecord;
    for (const routeIds of [undefined, ["blue"]]) {
      const snapshot = interpretRecords([
        {
          title: "(1700) Stop Closure",
          description: "All routes suspended",
          routeIds,
          ...tie,
        },
      ]);
      const alert = snapshot.alerts[0]!;

      expect(alert).toMatchObject({ scope: "network", severity: "severe" });
      expect(deriveLineStatuses(snapshot.alerts, ["red"]).red?.severity).toBe("severe");
      expect(doesAlertMatchSubscription(alert, rider, "metro").matches).toBe(true);
    }
  });

  it("does not cap a network-wide suspension that selects one bay", () => {
    const snapshot = interpretRecords(
      [{ title: "All routes suspended", effect: "NO_SERVICE", affectedStations: ["bay-1"] }],
      { stationIndex: [twoBayHub] },
    );

    expect(snapshot.alerts[0]).toMatchObject({ scope: "network", severity: "severe" });
  });

  it("keeps cancelled departures trip scoped when the notice says all trips", () => {
    const snapshot = interpretRecords([
      {
        title: "All trips cancelled",
        effect: "NO_SERVICE",
        tripScoped: true,
        affectedStations: ["1700"],
      },
    ]);

    expect(snapshot.alerts[0]).toMatchObject({ scope: "trip", severity: "degraded" });
  });

  it.each([
    "No cancellations on all routes today",
    "There are no major service disruptions system-wide",
  ])("keeps a stop-marked notice without a service loss at the station: '%s'", (description) => {
    const snapshot = interpretRecords([
      { title: "Stop notice", description, stopScoped: true, effect: "NO_SERVICE" },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("station");
  });

  it("widens a stop-marked notice that still states a loss: 'All routes suspended fares will be refunded'", () => {
    const snapshot = interpretRecords([
      {
        title: "Stop notice",
        description: "All routes suspended fares will be refunded",
        stopScoped: true,
        effect: "NO_SERVICE",
      },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("network");
  });

  it.each<Partial<GenericAlert>>([
    { title: "Transit Alert", description: "No transit services have been cancelled." },
  ])("keeps a notice that only denies a loss at the station: %j", (alert) => {
    const snapshot = interpretRecords([{ ...alert, stopScoped: true, effect: "NO_SERVICE" }]);

    expect(snapshot.alerts[0]?.scope).toBe("station");
  });

  it.each<[string, Partial<GenericAlert>[]]>([
    [
      "a merged copy",
      [{ title: "No service is suspended system-wide" }, { title: "Rural routes excepted" }],
    ],
  ])("widens a denial that %s may qualify", (_, records) => {
    const snapshot = interpretRecords(records.map((record) => ({ ...record, stopScoped: true })));

    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["network"]);
  });

  const reachSchematic = makeStationSchematic(["Elm Street", "Oak Park"], "blue");
  const reach: Partial<InterpretSnapshotOptions> = {
    ...identifiedStops,
    schematic: reachSchematic,
    stationIndex: reachSchematic.stationIndex!.map((station) =>
      station.name === "Elm Street" ? { ...station, platformIds: ["912"] } : station,
    ),
  };

  it("marks an untimed notice merge partial-source only when both copies are (timed true, untimed undefined)", () => {
    const notice = {
      title: "No service at Elm Street",
      description: "Crews are on site.",
      routeIds: ["blue"],
      affectedStations: ["Elm Street"],
    };
    const snapshot = interpretRecords(
      [
        { ...notice, id: "timed", endsAt: NOW + 1_000, partialSourceOnly: true },
        { ...notice, id: "web", startsAt: 0, partialSourceOnly: undefined },
      ],
      { interpretation: { reconcileUntimedNotices: true } },
    );

    expect(snapshot.alerts.map((alert) => alert.partialSourceOnly)).toEqual([undefined]);
  });

  const spanEnds = ["Elm Street", "Oak Park"];

  const equipmentNotice = {
    title: "Elm Street elevator closed",
    description: "All routes suspended. Board at Oak Park station.",
    stopScoped: false,
  };
  const elmStreet = "elm-street" as SchematicStationId;

  const allSuspended = { title: "All routes suspended", effect: "NO_SERVICE" };

  it.each<[string, Partial<GenericAlert>]>([
    ["a published end", { toStationId: "Oak Park", affectedStations: spanEnds }],
  ])("keeps the segment of an all-routes notice with %s", (_, span) => {
    const snapshot = interpretRecords([{ ...allSuspended, ...span }], reach);

    expect(snapshot.alerts[0]?.scope).toBe("segment");
  });

  it("keeps every selected route when prose spans are off", () => {
    const notice = {
      title: "Track work",
      description: "Trains single track between Elm Street and Oak Park.",
      routeIds: ["blue"],
    };
    const scopeWith = (interpretation: object) =>
      interpretRecords([notice], { ...reach, interpretation }).alerts[0]?.scope;

    expect([scopeWith({}), scopeWith({ inferSpans: false })]).toEqual(["segment", "line"]);
  });

  const elmStreetCard = (records: readonly Partial<GenericAlert>[]) => {
    const { alerts } = interpretRecords(records, reach);
    return filterStationAlerts(alerts, elmStreet, "Elm Street", ["blue"]);
  };

  it.each<[string, Partial<GenericAlert>]>([["a span end", { toStationId: "Oak Park" }]])(
    "reads no title station on a denied equipment notice that lists %s",
    (_, listed) => {
      expect(elmStreetCard([{ ...equipmentNotice, ...listed, routeIds: ["blue"] }])).toEqual([]);
    },
  );

  it.each<[boolean, [string, AgencyAlert["scope"]][]]>([[true, [["text", "line"]]]])(
    "folds split placeholder copies by their first mark and keeps a denial (text %s)",
    (stopScoped, expected) => {
      const copy = (id: string, station: string, marked: boolean) => ({
        id,
        title: "Transit Alert",
        routeIds: ["blue"],
        affectedStations: [station],
        stopScoped: marked,
      });
      const snapshot = interpretRecords([
        {
          ...copy("text", "Elm Street", stopScoped),
          title: "Service notice",
          description: "On site.",
          affectedStations: ["Elm Street", "Oak Park"],
        },
        copy("elm", "Elm Street", true),
        copy("oak", "Oak Park", false),
      ]);

      expect(snapshot.alerts.map((alert) => [alert.id, alert.scope])).toEqual(expected);
    },
  );

  it("matches source-field values without coercing their types", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "boolean-source",
          title: "Boolean source",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          sourceFields: { enabled: true },
        },
        {
          id: "string-source",
          title: "String source",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          sourceFields: { enabled: "true" },
        },
      ]),
      {
        agencyId: "metro",
        now: NOW,
        rules: [
          {
            match: { sourceField: "enabled", sourceValue: true },
            result: { kind: "delay", severity: "degraded" },
          },
        ],
      },
    );

    expect(snapshot.alerts).toMatchObject([
      { id: "boolean-source", kind: "delay", severity: "degraded" },
      { id: "string-source", kind: "information", severity: "normal" },
    ]);
  });

  it("uses successful receipt freshness despite feed header age", () => {
    const timestamp = 0;

    const snapshot = interpretSnapshot(feed([], timestamp), { agencyId: "regional", now: NOW });
    expect(snapshot.freshness).toBe("unavailable");
    expect(snapshot.sourceUpdatedAt).toBe(timestamp);
  });

  it("marks a partially failed feed set stale even when one source was received", () => {
    const snapshot = interpretSnapshot(feed([], NOW - 180_000), {
      agencyId: "regional",
      now: NOW,
      feedIsStale: true,
    });

    expect(snapshot.freshness).toBe("stale");
  });

  describe("manifest-driven route interpretation", () => {
    it("recognizes French elevator and escalator wording in operator alerts", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "french-elevator",
            title: "Ascenseur: Station Blair et navette",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
          {
            id: "french-escalator",
            title: "Escalier mécanique hors service",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
      );

      expect(snapshot.alerts.map((alert) => alert.equipmentOutages?.[0]?.type)).toEqual([
        "elevator",
        "escalator",
      ]);
    });
  });

  it("preserves complete station names in North Campus to South spans", () => {
    const from = "North Campus";
    const to = "South";

    const snapshot = interpretSnapshot(
      feed([
        {
          id: "overlapping-names",
          title: `No service between ${from} and ${to} stations`,
          startsAt: NOW,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        schematic: makeStationSchematic(["Campus", "North Campus", "Campus North", "South"]),
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      fromStation: { stationId: "north-campus", stationName: from },
      toStation: { stationId: "south", stationName: to },
    });
  });

  it("keeps future structured disruptions in the upcoming category and out of live line status", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "future-closure",
          title: "Planned closure between Union and St Andrew",
          startsAt: NOW + 60_000,
          updatedAt: NOW,
          effect: "NO_SERVICE",
          routeIds: ["1"],
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        lineIds: ["1"],
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "upcoming",
      severity: "normal",
      lifecycle: "upcoming",
    });
    expect(deriveLineStatuses(snapshot.alerts, ["1"])["1"]?.severity).toBe("normal");
  });

  it.each([
    ["1/1/27: No Service on New Years Day", "January 1st , 2027", "2027-01-01", "upcoming"],
    ["11/26: No Service on Thanksgiving Day", "November 26", "2026-11-26", "expired"],
    ["12/25: No Service on Christmas Day", "December 25th", "2026-12-25", "upcoming"],
  ] as const)(
    "reads a numeric holiday title spelled out below: %s, %s",
    (title, spelled, day, lifecycle) => {
      const now = Date.parse("2026-12-22T12:00:00-07:00");
      const published = Date.parse("2026-11-17T12:00:00-07:00");
      const snapshot = interpretSnapshot(
        feed(
          [
            {
              id: "holiday",
              title,
              description: `The agency will be closed on ${spelled}.`,
              effect: "NO_SERVICE",
              startsAt: published,
              updatedAt: published,
            },
          ],
          now,
        ),
        { agencyId: "sample", now, interpretation: { titleDateTimezone: "America/Denver" } },
      );
      expect(snapshot.alerts[0]).toMatchObject({
        lifecycle,
        startsAt: day ? Date.parse(`${day}T00:00:00-07:00`) : published,
      });
    },
  );

  it.each([
    ["Holiday closures", "No service December 24 & Christmas Day.", false],
    ["Holiday Closure", "Closed December 24. Regular service will resume on January 4.", false],
    ["Holiday Closure", "Closed December 24 and Friday.", false],
  ] as const)(
    "takes a numeric holiday title's day only when the text names no other: %s, %s",
    (name, description, isDated) => {
      const now = Date.parse("2026-12-22T12:00:00-07:00");
      const published = Date.parse("2026-12-11T12:00:00-07:00");
      const snapshot = interpretSnapshot(
        feed(
          [
            {
              id: "holiday",
              title: `12/24: ${name}`,
              description,
              effect: "UNKNOWN_EFFECT",
              startsAt: published,
              updatedAt: published,
            },
          ],
          now,
        ),
        { agencyId: "sample", now, interpretation: { titleDateTimezone: "America/Denver" } },
      );
      expect(snapshot.alerts[0]?.startsAt).toBe(
        isDated ? Date.parse("2026-12-24T00:00:00-07:00") : published,
      );
      expect(snapshot.alerts[0]?.endsAt).toBe(
        isDated ? Date.parse("2026-12-25T00:00:00-07:00") : undefined,
      );
    },
  );

  it("keeps a published advance notice out of current severe status: 17-18 oct. : Ajustements du service régional", () => {
    const now = Date.parse("2026-10-16T12:00:00-04:00");
    const snapshot = interpretSnapshot(
      feed(
        [
          {
            id: "advance-construction",
            title: "17-18 oct. : Ajustements du service régional",
            description: "There will be no train service between North and South.",
            effect: "NO_SERVICE",
            routeIds: ["R1"],
            startsAt: Date.parse("2026-10-01T12:00:00-04:00"),
            endsAt: now + 60_000,
            updatedAt: now,
          },
        ],
        now,
      ),
      {
        agencyId: "sample",
        now,
        lineIds: ["R1"],
        interpretation: { titleDateTimezone: "America/Toronto" },
      },
    );
    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "upcoming",
      kind: "upcoming",
      severity: "normal",
      startsAt: Date.parse("2026-10-17T00:00:00-04:00"),
      endsAt: Date.parse("2026-10-19T00:00:00-04:00"),
    });
    expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe("normal");
  });

  it("uses the title impact window at 2026-10-19T00:00:00-04:00", () => {
    const now = Date.parse("2026-10-19T00:00:00-04:00");
    const snapshot = interpretSnapshot(
      feed(
        [
          {
            id: "dated-construction",
            title: "Oct. 17-18: Regional service adjustments",
            effect: "NO_SERVICE",
            routeIds: ["R1"],
            startsAt: Date.parse("2026-10-01T12:00:00-04:00"),
            endsAt: Date.parse("2026-10-16T12:00:00-04:00"),
            updatedAt: Date.parse("2026-10-16T12:00:00-04:00"),
          },
        ],
        now,
      ),
      {
        agencyId: "sample",
        now,
        lineIds: ["R1"],
        interpretation: { titleDateTimezone: "America/Toronto" },
      },
    );
    expect(snapshot.alerts[0]).toMatchObject({ lifecycle: "expired", severity: "severe" });
    expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe("normal");
  });

  it.each([
    [
      "Jan. 2-3: Service adjustments",
      "2026-12-30T12:00:00-05:00",
      "2027-01-02T00:00:00-05:00",
      "2027-01-04T00:00:00-05:00",
    ],
    [
      "Oct. 31: Service adjustments",
      "2026-10-30T12:00:00-04:00",
      "2026-10-31T00:00:00-04:00",
      "2026-11-01T00:00:00-04:00",
    ],
    [
      "This weekend, service will be adjusted",
      "2026-10-30T12:00:00-04:00",
      "2026-10-31T00:00:00-04:00",
      "2026-11-02T00:00:00-05:00",
    ],
  ])("resolves title dates across calendar boundaries: %s", (title, received, start, end) => {
    const now = Date.parse(received);
    const snapshot = interpretSnapshot(
      feed(
        [
          {
            id: "calendar-boundary",
            title,
            effect: "NO_SERVICE",
            startsAt: now,
            updatedAt: now,
          },
        ],
        now,
      ),
      { agencyId: "sample", now, interpretation: { titleDateTimezone: "America/Toronto" } },
    );
    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "upcoming",
      severity: "normal",
      startsAt: Date.parse(start),
      endsAt: Date.parse(end),
    });
  });

  const holidayText =
    "Buses end early on Christmas Eve, 12/24/26. There will be no service on Christmas Day, 12/25/26. Normal service will resume 12/26/26.";
  const interpretHoliday = (
    time: string,
    alert: Partial<GenericAlert> = {},
    noServiceDateTimezone: string | undefined = "America/New_York",
  ) => {
    const now = Date.parse(time);
    return interpretSnapshot(
      feed(
        [
          {
            id: "holiday",
            title: "Holiday service",
            description: holidayText,
            startsAt: Date.parse("2026-12-10T01:00:00-05:00"),
            endsAt: Date.parse("2026-12-25T23:55:00-05:00"),
            updatedAt: now,
            ...alert,
          },
        ],
        now,
      ),
      { agencyId: "sample", now, lineIds: ["R1"], interpretation: { noServiceDateTimezone } },
    );
  };

  it.each([
    ["2026-12-24T23:59:59-05:00", "upcoming", "normal"],
    ["2026-12-25T00:00:00-05:00", "active", "severe"],
    ["2026-12-25T23:55:00-05:00", "expired", "severe"],
  ] as const)(
    "rates a dated no-service notice on its day alone at %s",
    (time, lifecycle, severity) => {
      const snapshot = interpretHoliday(time);
      expect(snapshot.alerts[0]).toMatchObject({
        lifecycle,
        severity,
        startsAt: Date.parse("2026-12-25T00:00:00-05:00"),
        endsAt: Date.parse("2026-12-25T23:55:00-05:00"),
      });
      expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe(
        lifecycle === "active" ? "severe" : "normal",
      );
    },
  );

  it.each<[string, Partial<GenericAlert>]>([
    ["a range", { description: "There will be no service on 12/19/26 through 12/25/26." }],
    ["a published effect", { effect: "NO_SERVICE" }],
    ["another loss", { description: `${holidayText} Route 9 is suspended.` }],
    ["an impossible date", { description: "There will be no service on 2/31/26." }],
  ])("keeps feed timing for a no-service notice with %s", (_case, alert) => {
    const snapshot = interpretHoliday("2026-12-15T12:00:00-05:00", alert);
    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "active",
      severity: "severe",
      startsAt: Date.parse("2026-12-10T01:00:00-05:00"),
    });
  });

  // The feed contract requires a start, so an absent one needs a cast.
  const undated = (record: Omit<GenericAlert, "startsAt" | "updatedAt">) =>
    ({ ...record, updatedAt: NOW }) as GenericAlert;
  const interpretTitleDated = (alerts: readonly GenericAlert[]) =>
    interpretSnapshot(feed(alerts), {
      agencyId: "sample",
      now: NOW,
      interpretation: { titleDateTimezone: "America/Toronto" },
    });

  it("keeps a notice current when its same-id copy starts later and it has no start", () => {
    const title = "Service suspended";
    const snapshot = interpretTitleDated([
      undated({ id: "shared", title }),
      { id: "shared", title, startsAt: NOW + 60_000, updatedAt: NOW },
    ]);

    expect(snapshot.alerts).toMatchObject([
      { lifecycle: "active", severity: "severe", startsAt: 0 },
    ]);
  });

  it("uses active-period timing instead of planned wording for an already active alert", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "recurring-planned-closure",
          title: "There will be no subway service due to planned track work",
          startsAt: NOW - 60_000,
          endsAt: NOW + 60_000,
          updatedAt: NOW,
          effect: "REDUCED_SERVICE",
          routeIds: ["2"],
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["2"] },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "slow-service",
      severity: "degraded",
      lifecycle: "active",
    });
    expect(deriveLineStatuses(snapshot.alerts, ["2"])["2"]?.alerts).toHaveLength(1);
  });

  it("deduplicates repeated feed records by id or equivalent alert content", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "same-id",
          title: "Signal delay",
          description: "Trains are holding",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["1"],
        },
        {
          id: "same-id",
          title: "Signal delay",
          description: "Trains are holding",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["1"],
        },
        {
          id: "different-id",
          title: "Signal delay",
          description: "Trains are holding",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["1"],
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["1"] },
    );

    expect(snapshot.alerts.map((alert) => alert.id)).toEqual(["same-id"]);
  });

  it("does not merge disjoint windows just because their upstream ids match", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "reused-id",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW - 10_000,
          endsAt: NOW - 5_000,
          updatedAt: NOW,
        },
        {
          id: "reused-id",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW + 5_000,
          endsAt: NOW + 10_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["R7"] },
    );

    expect(snapshot.alerts).toHaveLength(2);
    expect(snapshot.alerts[0]?.id).not.toBe(snapshot.alerts[1]?.id);
  });

  it("merges overlapping windows and extends the combined end", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "closure-a",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW - 10_000,
          endsAt: NOW + 10_000,
          updatedAt: NOW,
        },
        {
          id: "closure-b",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW - 5_000,
          endsAt: NOW + 20_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["R7"] },
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]?.endsAt).toBe(NOW + 20_000);
  });

  it("keeps an end-only period active until its exclusive end", () => {
    const alert: GenericAlert = {
      id: "end-only-period",
      title: "Track closure",
      startsAt: NOW + 1_000,
      endsAt: NOW + 2_000,
      activePeriods: [{ endsAt: NOW + 2_000 }],
      updatedAt: NOW,
      routeIds: ["R1"],
    };
    const snapshot = interpretFixtureAlert([alert]);
    const atExclusiveEnd = interpretFixtureAlert([alert], NOW + 2_000);

    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "active",
      startsAt: NOW + 1_000,
      endsAt: NOW + 2_000,
      activePeriods: [{ endsAt: NOW + 2_000 }],
    });
    expect(atExclusiveEnd.alerts[0]?.lifecycle).toBe("expired");
  });

  it("keeps distinct advisories that share a placeholder title and route", () => {
    const placeholder = (id: string, description: string | undefined, startsAt = NOW - 1_000) => ({
      id,
      title: "Transit Alert",
      description,
      routeIds: ["101"],
      effect: "OTHER_EFFECT",
      startsAt,
      updatedAt: NOW,
    });
    const snapshot = interpretSnapshot(
      feed([
        placeholder("a", "Construction on Main Street. Stop 2400 will not be serviced."),
        placeholder("b", "Construction on Eve Street will affect service.", NOW - 500),
      ]),
      { agencyId: "sample", now: NOW },
    );

    expect(snapshot.alerts.map((alert) => alert.description)).toEqual([
      "Construction on Main Street. Stop 2400 will not be serviced.",
      "Construction on Eve Street will affect service.",
    ]);
  });

  describe("deriveLineStatuses", () => {
    const LINE_IDS = ["1", "2"];

    const sampleAlert = (
      id: string,
      severity: "normal" | "degraded" | "severe",
      affectedLineIds?: readonly string[],
    ): AgencyAlert => ({
      id,
      kind: "delay",
      severity,
      lifecycle: "active",
      scope: "line",
      title: id,
      startsAt: 0,
      updatedAt: 0,
      affectedLineIds,
    });

    it("ignores attribution to lines outside declared schematic ids", () => {
      const statuses = deriveLineStatuses([sampleAlert("ghost", "degraded", ["9"])], LINE_IDS);

      expect(statuses["1"].alerts).toEqual([]);
      expect(statuses["2"].alerts).toEqual([]);
    });

    it("degrades line severity rather than shutting down the line for station-scoped severe alerts", () => {
      const statuses = deriveLineStatuses(
        [
          {
            ...sampleAlert("bypass", "severe", ["2"]),
            scope: "station",
          },
        ],
        LINE_IDS,
      );

      expect(statuses["2"].severity).toBe("degraded");
    });

    it("does not degrade line status for station accessibility alerts", () => {
      const statuses = deriveLineStatuses(
        [
          {
            ...sampleAlert("elevator", "severe", ["2"]),
            kind: "accessibility",
            scope: "station",
          },
        ],
        LINE_IDS,
      );

      expect(statuses["2"].severity).toBe("normal");
      expect(statuses["2"].alerts.map((alert) => alert.id)).toEqual(["elevator"]);
    });
  });

  it.each(["October 17-18, 2026: Regional line service adjustments"])(
    "keeps a published advance notice out of current severe status: %s",
    (title) => {
      const now = Date.parse("2026-10-16T12:00:00-04:00");
      const snapshot = interpretSnapshot(
        feed(
          [
            {
              id: "advance-construction",
              title,
              description: "There will be no train service between North and South.",
              effect: "NO_SERVICE",
              routeIds: ["R1"],
              startsAt: Date.parse("2026-10-01T12:00:00-04:00"),
              endsAt: now + 60_000,
              updatedAt: now,
            },
          ],
          now,
        ),
        {
          agencyId: "sample",
          now,
          lineIds: ["R1"],
          interpretation: { titleDateTimezone: "America/Toronto" },
        },
      );
      expect(snapshot.alerts[0]).toMatchObject({
        lifecycle: "upcoming",
        kind: "upcoming",
        severity: "normal",
        startsAt: Date.parse("2026-10-17T00:00:00-04:00"),
        endsAt: Date.parse("2026-10-19T00:00:00-04:00"),
      });
      expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe("normal");
    },
  );

  it("widens a stop notice when only a merged copy says all routes are suspended", () => {
    const copy = { title: "Stop closure", stopScoped: true, affectedStations: ["1700"] };
    const snapshot = interpretRecords([
      { ...copy, description: "Use the next stop" },
      { ...copy, description: "All routes suspended" },
    ]);

    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["network"]);
  });

  it.each<Partial<GenericAlert>>([
    { title: "Stop #12 at Main Street closed. All routes suspended" },
  ])("keeps the wider notice %j wide with its stop attached", (alert) => {
    const text = `${alert.title} ${alert.description ?? ""}`;
    const stopId = /(?:#|\()(\d+)/.exec(text)![1]!;

    expectWide([alert], identifiedStops, [stopNames[stopId] ?? stopId]);
  });

  it.each<[Partial<GenericAlert>, string[]]>([
    [{ title: "No service at stop #912 at Main Street" }, ["912"]],
  ])("keeps the identified stop-only notice %j at the station", (alert, stops) => {
    const snapshot = interpretRecords([{ ...alert, routeIds: ["blue"] }], identifiedStops);

    expect(snapshot.alerts[0]).toMatchObject({
      scope: "station",
      severity: "severe",
      affectedStations: stops.map((stationName) => ({ stationName })),
    });
    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("degraded");
  });
});

describe("trip-scoped and placeholder-titled alerts", () => {
  const base = (alert: Partial<GenericAlert> & Pick<GenericAlert, "id">): GenericAlert => ({
    title: "Transit Alert",
    startsAt: NOW - 1_000,
    updatedAt: NOW,
    ...alert,
  });
  const run = (alerts: GenericAlert[]) =>
    interpretSnapshot(feed(alerts), { agencyId: "sample", now: NOW }).alerts;

  it("never lets one cancelled trip read as a degraded suspension", () => {
    const [alert] = interpretSnapshot(
      feed([
        base({
          id: "cancel",
          routeIds: ["7"],
          tripIds: ["t1"],
          tripScoped: true,
          effect: "OTHER_EFFECT",
        }),
      ]),
      {
        agencyId: "sample",
        now: NOW,
        rules: [
          {
            match: { effects: ["OTHER_EFFECT"] },
            result: { kind: "suspension", severity: "degraded" },
          },
        ],
      },
    ).alerts;
    expect(alert).toMatchObject({ scope: "trip", kind: "information", severity: "degraded" });
  });

  it("folds a description-less NO_SERVICE twin into its text alert and keeps the effect", () => {
    const targets = [{ routeId: "15", stopId: "1869" }];
    const alerts = run([
      base({
        id: "ft",
        description: "Due to construction this stop is temporarily out of service.",
        routeIds: ["15"],
        targets,
        effect: "OTHER_EFFECT",
      }),
      base({ id: "ds", routeIds: ["15"], targets, effect: "NO_SERVICE" }),
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: "ft", scope: "station", kind: "suspension" });
  });

  it("preserves a severe machine record when the text record has a conflicting specific effect", () => {
    const targets = [{ routeId: "R", stopId: "a" }];
    const alerts = run([
      base({
        id: "text",
        title: "Road works",
        description: "Use detour.",
        routeIds: ["R"],
        targets,
        effect: "DETOUR",
      }),
      base({ id: "machine", routeIds: ["R"], targets, effect: "NO_SERVICE" }),
    ]);
    expect(alerts).toHaveLength(2);
    expect(alerts.find((alert) => alert.id === "machine")).toMatchObject({
      severity: "severe",
      scope: "station",
    });
  });
});

describe("transport-independent named route scope", () => {
  it("attributes named notices after decoding and preserves explicit published route IDs", () => {
    const snapshot = interpretSnapshot(
      feed([
        { id: "named", title: "Riverside route detour", startsAt: NOW, updatedAt: NOW },
        {
          id: "explicit",
          title: "Route 9 at Riverside Avenue",
          routeIds: ["9"],
          startsAt: NOW,
          updatedAt: NOW,
        },
        { id: "partial-name", title: "Riversideway service change", startsAt: NOW, updatedAt: NOW },
        {
          id: "unresolved-trip",
          title: "Riverside cancelled departure",
          tripScoped: true,
          startsAt: NOW,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "fictional",
        now: NOW,
        interpretation: {
          lineIds: ["2", "9"],
          routeNames: { "2": ["Riverside"] },
        },
      },
    );
    expect(snapshot.alerts.map((alert) => alert.affectedLineIds)).toEqual([
      ["2"],
      ["9"],
      undefined,
      undefined,
    ]);
    expect(snapshot.alerts[3]?.affectedRouteIds).toBeUndefined();
    expect(snapshot.alerts[3]?.scope).toBe("trip");
  });

  it.each([
    ["Holidays", "No service on December 25 and January 1.", undefined],
    ["Holidays", "No service on January 1 and 2, 2027.", undefined],
    ["Holidays", "No service January 1 to 2, or after 2 PM.", undefined],
    ["Holidays", "1 will not run on January 2.", ["1"]],
    ["Holiday service December 28", "8 is suspended. 7 is suspended", ["7", "8"]],
  ])("does not read a date or a time as a route number: %s, %s", (title, description, routes) => {
    const { alerts } = interpretSnapshot(
      feed([{ id: "holiday", title, description, startsAt: NOW, updatedAt: NOW }]),
      {
        agencyId: "fictional",
        now: NOW,
        interpretation: { routeNames: { "1": ["1"], "2": ["2"], "7": ["7"], "8": ["8"] } },
      },
    );
    expect(alerts[0]?.affectedRouteIds).toEqual(routes);
  });
});

describe("published advisory impact captions", () => {
  it.each([
    [
      "No Service",
      "<p>Regular Route will not be running on  Founders Day November 11 2026!</p><p>The regional shuttle will run as usual.</p>",
      "2026-11-11T00:00:00-05:00",
      "2026-11-12T00:00:00-05:00",
    ],
    [
      "Holiday affected services",
      "A prior phase ended September 30. Service impacts concern Heritage Day, which occurs on Monday, October 12. Another phase starts November 1.",
      "2026-10-12T00:00:00-04:00",
      "2026-10-13T00:00:00-04:00",
    ],
  ])(
    "uses the stated impact instead of publication-age expiry: %s",
    (title, description, start, end) => {
      const published = Date.parse("2026-09-20T00:00:00-04:00");
      const alert = {
        id: "published",
        title,
        description,
        startsAt: published,
        endsAt: published + 86_400_000,
        updatedAt: published,
      };
      const read = (now: number) =>
        interpretSnapshot(feed([alert], now), {
          agencyId: "sample",
          now,
          interpretation: { titleDateTimezone: "America/Toronto" },
        }).alerts[0];
      expect(read(Date.parse(start) - 1)).toMatchObject({
        lifecycle: "upcoming",
        startsAt: Date.parse(start),
        endsAt: Date.parse(end),
      });
      expect(read(Date.parse(end) - 1)).toMatchObject({ lifecycle: "active" });
      expect(read(Date.parse(end))).toMatchObject({ lifecycle: "expired" });
    },
  );

  it.each([["Holiday service", "No buses on June 31"]])(
    "keeps feed times when a date can't be read: %s %s",
    (title, description) => {
      const now = Date.parse("2027-06-15T12:00:00-04:00");
      const times = { startsAt: now - 60_000, updatedAt: now - 30_000 };
      const snapshot = interpretSnapshot(
        feed(
          [
            {
              id: "bad-date",
              title,
              description: description || undefined,
              effect: "NO_SERVICE",
              ...times,
            },
            { id: "other", title: "Route 2 detour", ...times },
          ],
          now,
        ),
        { agencyId: "sample", now, interpretation: { titleDateTimezone: "America/Toronto" } },
      );

      expect(snapshot.alerts).toMatchObject([
        { id: "bad-date", lifecycle: "active", severity: "severe", startsAt: times.startsAt },
        { id: "other" },
      ]);
      expect(() => Schema.decodeUnknownSync(AgencySnapshotSchema)(snapshot)).not.toThrow();
    },
  );
});

describe("same-ID copies", () => {
  const lineIds = ["1", "2"];
  const copy = (record: Partial<GenericAlert>): GenericAlert => ({
    id: "shared",
    title: "Route 1 detour",
    startsAt: NOW - 60_000,
    updatedAt: NOW,
    routeIds: ["1"],
    ...record,
  });
  const suspension = copy({ title: "Route 2 suspended", routeIds: ["2"] });
  const interpret = (alerts: readonly GenericAlert[], now = NOW, titleDateTimezone?: string) =>
    interpretSnapshot(feed(alerts, now), {
      agencyId: "sample",
      now,
      lineIds,
      interpretation: { titleDateTimezone },
    });

  it.each<[string, GenericAlert[]]>([["an earlier text", [suspension, copy({})]]])(
    "rates the merged notice from %s",
    (_, records) => {
      const snapshot = interpret(records);

      expect(snapshot.alerts).toMatchObject([
        { id: "shared", kind: "suspension", severity: "severe" },
      ]);
      expect([...snapshot.alerts[0]!.affectedRouteIds!].sort()).toEqual(["1", "2"]);
      expect(deriveLineStatuses(snapshot.alerts, lineIds)["2"]?.severity).toBe("severe");
    },
  );

  it("keeps the rating of an untimed copy merged into its timed notice", () => {
    const body = { title: "Elm work", description: "Crews on site.", affectedStations: ["Elm"] };
    const snapshot = interpretSnapshot(
      feed([
        copy({ ...body, id: "timed", effect: "DETOUR", endsAt: NOW + 60_000 }),
        copy({ ...body, id: "untimed", effect: "NO_SERVICE", startsAt: 0 }),
      ]),
      { agencyId: "sample", now: NOW, interpretation: { reconcileUntimedNotices: true } },
    );

    expect(snapshot.alerts).toMatchObject([{ id: "timed", severity: "severe" }]);
  });

  it("keeps an equipment notice's kind when a worse copy raises it", () => {
    const snapshot = interpret([copy({ effect: "ACCESSIBILITY_ISSUE" }), suspension]);

    expect(snapshot.alerts).toMatchObject([{ kind: "accessibility", severity: "severe" }]);
  });

  it("keeps a stale shown title's system-wide loss from widening a stop notice", () => {
    const startsAt = Date.parse("2027-05-30T12:00:00-04:00");
    const stop = { affectedStations: ["Elm"], startsAt, updatedAt: startsAt };
    const snapshot = interpret(
      [
        { ...stop, id: "shared", title: "June 10: All routes are suspended", effect: "NO_SERVICE" },
        { ...stop, id: "shared", title: "Delays at Elm", effect: "SIGNIFICANT_DELAYS" },
      ],
      Date.parse("2027-06-03T12:00:00-04:00"),
      "America/Toronto",
    );

    expect(snapshot.alerts).toMatchObject([{ scope: "station", severity: "degraded" }]);
  });
});

describe("same-ID copies that cannot merge", () => {
  const DAY = 86_400_000;
  const copy = (record: Partial<GenericAlert>): GenericAlert => ({
    id: "shared",
    title: "Route 1 closure",
    startsAt: NOW - 60_000,
    endsAt: NOW + DAY,
    updatedAt: NOW,
    routeIds: ["1"],
    ...record,
  });
  const interpret = (alerts: readonly GenericAlert[], now = NOW) =>
    interpretSnapshot(feed(alerts, now), { agencyId: "sample", now, lineIds: ["1", "2"] });
  const decode = (snapshot: ReturnType<typeof interpret>) =>
    Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(snapshot);
  const later = { startsAt: NOW + 3 * DAY, endsAt: NOW + 4 * DAY };

  const toward = (directionId: number, record: Partial<GenericAlert> = {}) =>
    copy({ targets: [{ routeId: "1", directionId }], ...record });

  it("lists a copy whose window never overlaps the others", () => {
    const snapshot = interpret([toward(0), toward(1), toward(2, later)]);

    expect(snapshot.alerts).toHaveLength(3);
    expect(() => decode(snapshot)).not.toThrow();
  });
});

describe("a rule limited to one notice's title and sentence", () => {
  const sentence = "Buses will use the Central terminal instead.";
  const rules = [
    {
      priority: 500,
      match: { titleIncludes: ["Harbour Closure"], textIncludes: ["suspended", "no service"] },
      result: { kind: "suspension" as const, severity: "severe" as const },
    },
    {
      priority: 400,
      match: { titleIncludes: ["Harbour Closure"], textIncludes: ["terminal instead"] },
      result: { kind: "delay" as const, severity: "degraded" as const },
    },
  ];
  const read = (record: Partial<GenericAlert>) =>
    interpretSnapshot(
      feed([
        {
          id: "harbour",
          title: "Harbour Closure",
          description: sentence,
          effect: "NO_SERVICE",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          ...record,
        },
      ]),
      { agencyId: "sample", now: NOW, interpretation: { rules } },
    ).alerts[0];

  it.each<[string, Partial<GenericAlert>]>([
    ["another title with the sentence", { title: "No service on Route 32" }],
    [
      "suspension wording without the title",
      { title: "Route 31 service suspended", effect: undefined },
    ],
    ["an agency-wide suspension", { title: "All service suspended" }],
    [
      "the title with other suspension wording",
      { description: `Route 5 service suspended. ${sentence}` },
    ],
    ["the title and a no-service line", { description: `No service on Route 5. ${sentence}` }],
  ])("keeps %s severe", (_, record) => {
    expect(read(record)).toMatchObject({ severity: "severe" });
  });
});

describe("published restoration chronology", () => {
  const cancellation: GenericAlert = {
    id: "cancel",
    title: "Eastport transit route cancellation | September 11, 2026",
    description: "The Eastport route is cancelled due to mechanical issues.",
    startsAt: Date.parse("2026-09-10T00:00:00-04:00"),
    updatedAt: Date.parse("2026-09-10T00:00:00-04:00"),
  };
  const restoration: GenericAlert = {
    id: "restore",
    title: "Eastport transit route operational | September 11, 2026",
    description: "The Eastport route is operational as the mechanical issues have been resolved.",
    startsAt: Date.parse("2026-09-11T00:00:00-04:00"),
    updatedAt: Date.parse("2026-09-11T00:00:00-04:00"),
  };
  const options = {
    agencyId: "fictional",
    now: Date.parse("2026-09-11T16:00:00-04:00"),
    interpretation: {
      titleDateTimezone: "America/Toronto",
      reconcilePublishedRestorations: true,
      lineIds: ["A"],
      routeNames: { A: ["Eastport"] },
      rules: [
        {
          match: { titleIncludes: ["cancellation"] },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    },
  } as const;
  const unruled = { ...options, interpretation: { ...options.interpretation, rules: [] } };
  it.each<[string, GenericAlert[], InterpretSnapshotOptions]>([
    [
      "that a later copy raised",
      [
        { ...cancellation, effect: "SIGNIFICANT_DELAYS" },
        { ...cancellation, effect: "NO_SERVICE" },
      ],
      unruled,
    ],
  ])("keeps a cancellation open %s", (_, copies, readAs) => {
    const snapshot = interpretSnapshot(feed([...copies, restoration]), readAs);
    expect(snapshot.alerts.find((a) => a.id === "cancel")).toMatchObject({
      lifecycle: "active",
      severity: "severe",
    });
  });
  it("drops the severe copies of a cancellation it retires", () => {
    const snapshot = interpretSnapshot(feed([cancellation, cancellation, restoration]), options);
    const retired = snapshot.alerts.find((a) => a.id === "cancel");
    expect(retired?.lifecycle).toBe("expired");
    expect(retired?.severeCopies).toBeUndefined();
  });

  it.each([{ ...restoration, updatedAt: cancellation.updatedAt }])(
    "preserves cancellations without an unambiguous later matching restoration",
    (candidate) => {
      const snapshot = interpretSnapshot(feed([cancellation, candidate]), options);
      expect(snapshot.alerts.find((a) => a.id === "cancel")?.lifecycle).toBe("active");
    },
  );
});

it("uses declared stop identity extraction for an unstructured boarding closure", () => {
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "closure",
        title: "Transit Alert",
        description: "Stop #1234 (West Road) will be temporarily closed.\nUse Stop #5678 instead.",
        routeIds: ["B7"],
        targets: [{ routeId: "B7" }],
        startsAt: NOW - 1000,
        updatedAt: NOW,
      },
    ]),
    {
      agencyId: "sample",
      now: NOW,
      interpretation: {
        stopIdPattern: "Stop #([0-9]+)[^\\n]*?temporarily closed",
        rules: [
          {
            priority: 100,
            match: { textIncludes: ["temporarily closed"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    },
  );
  expect(snapshot.alerts[0]).toMatchObject({
    scope: "station",
    title: "Stop #1234 (West Road) will be temporarily closed.",
    affectedStations: [{ stationName: "1234" }],
    targets: [{ routeId: "B7", station: { stationName: "1234" } }],
  });
});

describe("a labelled stop closure published without selectors", () => {
  const title = "Stop closure Alder Rd Before Birch Cr (4501) is closed for construction";
  const lines = [
    "Stop Closure Notice",
    "Routes: 12 Harbour View Outbound",
    "Date Effective: Thursday, November 19, 2026 18:22",
    "Location: Alder Rd Before Birch Cr (4501)",
    "Cause: Stop Closed Construction",
    "Affected Stops:",
    "Alder Rd Before Birch Cr (4501)",
  ];
  const read = (...records: Partial<GenericAlert>[]) =>
    interpretSnapshot(
      feed(
        records.map((record) => ({
          id: "closure",
          title,
          description: lines.join("\n"),
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          ...record,
        })),
      ),
      {
        agencyId: "metro",
        now: NOW,
        interpretation: {
          stopIdPattern:
            "\\((\\d+)\\)(?:(?= is closed for )|(?<=\\nAffected Stops:[^:]*)(?=\\n|$))",
          rules: [
            {
              match: { textIncludes: ["closed", "suspended"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
    ).alerts;

  const sentence =
    "12 Harbour View Outbound Alder Rd Before Birch Cr (4501) stop is closed for Construction";

  const translated = (text: string): Partial<GenericAlert> => ({
    sourceTranslations: [{ field: "description", text, language: "en" }],
  });

  it.each<[string, Partial<GenericAlert>, string[], string[]]>([
    ["its labels", {}, ["12"], ["4501"]],
    ["a second description", translated(sentence), ["12"], ["4501"]],
  ])("stays at the closed stops and their routes, read from %s", (_, record, routes, stops) => {
    const [alert, ...others] = read(record);

    expect(others).toEqual([]);
    expect(alert).toMatchObject({ scope: "station", severity: "severe" });
    expect(alert?.affectedRouteIds ?? []).toEqual(routes);
    expect(alert?.affectedStations?.map((station) => station.stationName)).toEqual(stops);
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["its cause", { description: lines.join("\n").replace("Stop Closed Construction", "Strike") }],
  ])("stays network-wide when %s says more than the closure", (_, record) => {
    expect(read(record)).toMatchObject([{ scope: "network", severity: "severe" }]);
  });

  it("keeps a route's own suspension on the route", () => {
    const description = [...lines, "Route 12 is suspended"].join("\n");

    expect(read({ description, routeIds: ["12"] })).toMatchObject([
      { scope: "route", severity: "severe", affectedRouteIds: ["12"] },
    ]);
  });
});

/** One platform of a two-platform hub drawn on line R, which route X also serves. */
function interpretSharedHubAlert(
  alert: Partial<GenericAlert>,
  interpretation?: InterpretSnapshotOptions["interpretation"],
) {
  const schematic = makeStationSchematic(["Hub"], "R");
  const stationIndex = [
    {
      id: "hub",
      schematicId: "hub",
      name: "Hub",
      lat: 0,
      lon: 0,
      lines: ["R"],
      platformIds: ["a", "b"],
      departureRouteIds: ["R", "X"],
    },
  ];
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "platform",
        title: "Temporary stop relocation",
        startsAt: NOW - 1000,
        updatedAt: NOW,
        affectedStations: ["a"],
        ...alert,
      },
    ]),
    { agencyId: "sample", now: NOW, lineIds: ["R"], schematic, stationIndex, interpretation },
  );
  const stationId = "hub" as SchematicStationId;
  const topology = buildMapModel(schematic);
  const shown = filterStationAlerts(snapshot.alerts, stationId, "Hub", ["R"]);
  return {
    alert: snapshot.alerts[0],
    line: deriveLineStatuses(snapshot.alerts, ["R"])["R"].severity,
    station: getStationOverallStatus(shown, ["R"], stationId, "Hub").text,
    marker: deriveMapProjection(snapshot, topology).stationSeverities.get(stationId),
    shown: shown.length,
  };
}

it("keeps an unrated platform alert degraded when its route covers only part of the station: NO_EFFECT", () => {
  expect(
    interpretSharedHubAlert({
      effect: "NO_EFFECT",
      routeIds: ["R"],
      targets: [{ routeId: "R", stopId: "a" }],
    }),
  ).toMatchObject({
    alert: { kind: "delay", severity: "degraded" },
    line: "degraded",
    station: "Service Delay",
    marker: "degraded",
  });
});

/** Decodes selectors for a two-platform station, where trip "t" resolves to the undrawn route X. */
function interpretStopSelectors(
  selectors: Parameters<typeof encodeAlertEntity>[0]["selectors"],
  { effect = 1, lines = ["R"] } = {},
) {
  const decoded = decodeGtfsRealtimeSync(
    encodeFeed(NOW / 1000, [encodeAlertEntity({ id: "mixed", selectors, effect })]),
    { tripRoutes: new Map([["t", { routeId: "X", directionId: 0 }]]) },
  );
  const schematic = makeStationSchematic(["Hub"], "R");
  const stationIndex = [
    {
      id: "hub",
      schematicId: "hub",
      name: "Hub",
      lat: 0,
      lon: 0,
      lines,
      platformIds: ["a", "b"],
      departureRouteIds: ["R"],
    },
  ];
  const snapshot = interpretSnapshot(decoded, {
    agencyId: "sample",
    now: NOW,
    lineIds: ["R", "S"],
    schematic,
    stationIndex,
  });
  const topology = buildMapModel({
    ...schematic,
    stations: schematic.stations.map((station) => ({ ...station, lines })),
  });
  const stationId = "hub" as SchematicStationId;
  const shown = filterStationAlerts(snapshot.alerts, stationId, "Hub", lines);
  return {
    alert: snapshot.alerts[0],
    statuses: deriveLineStatuses(snapshot.alerts, ["R", "S"]),
    shown: shown.length,
    station: getStationOverallStatus(shown, lines, stationId, "Hub").text,
    marker: deriveMapProjection(snapshot, topology).stationSeverities.get(stationId),
  };
}

it("closes a two-line station for a trip's stop, whatever route the trip resolves to", () => {
  expect(
    interpretStopSelectors([{ routeId: "Q" }, { tripId: "t", stopId: "a" }], {
      lines: ["R", "S"],
    }),
  ).toMatchObject({ shown: 1, station: "No Service", marker: "severe" });
});

it.each([{ effect: 1, selectors: [{ agencyId: "sample" }, { tripId: "t" }] }])(
  "keeps an agency-wide closure network-wide beside a trip: %o",
  ({ selectors, effect }) => {
    const { alert, statuses } = interpretStopSelectors(selectors, { effect });

    expect(alert).toMatchObject({ scope: "network", severity: "severe", affectedRouteIds: ["X"] });
    expect(statuses["S"].severity).toBe("severe");
    expect(
      doesAlertMatchSubscription(
        alert,
        {
          favouriteLines: [{ agencyId: "sample", lineId: "S" }],
          favouriteStations: [],
          favouriteSurfaceRoutes: [],
        } as unknown as PushSubscriptionRecord,
        "sample",
      ).matches,
    ).toBe(true);
  },
);

it("shows an agency-wide closure as no service at a two-line station its trip does not serve", () => {
  expect(
    interpretStopSelectors([{ agencyId: "sample" }, { tripId: "t", stopId: "a" }], {
      lines: ["R", "S"],
    }),
  ).toMatchObject({ station: "No Service", marker: "severe" });
});

it("labels a raised detour as a detour when its routes miss part of the station", () => {
  const routeIds = ["Q"];

  const { alert } = interpretSharedHubAlert(
    { title: "Sample detour", routeIds },
    {
      rules: [
        {
          match: { textIncludes: ["detour"] },
          result: { kind: "information", severity: "normal", serviceChange: "detour" },
        },
      ],
    },
  );

  expect(alert).toMatchObject({ severity: "degraded", serviceChange: "detour" });
  expect(surfaceAlertLabel(alert)).toBe("Detour");
});

const equipmentSchematic = makeStationSchematic(
  ["Elm Street", "Oak Park", "Pine Road", "Cedar Hill"],
  "blue",
);

function interpretEquipment(alert: Partial<GenericAlert>) {
  return interpretSnapshot(
    feed([
      {
        id: "outage",
        title: "Elm Street elevator closed",
        effect: "NO_SERVICE",
        routeIds: ["blue"],
        startsAt: NOW - 1_000,
        updatedAt: NOW,
        ...alert,
      },
    ]),
    { agencyId: "metro", now: NOW, lineIds: ["blue"], schematic: equipmentSchematic },
  );
}

const notifiesStation = (alert: AgencyAlert, stationName: string) =>
  doesAlertMatchSubscription(
    alert,
    {
      id: "rider",
      endpoint: "https://push.example.test/rider",
      p256dh: "key",
      auth: "auth",
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName }],
      favouriteSurfaceRoutes: [],
      commuteSchedules: [],
      timezone: "UTC",
      createdAt: NOW,
      updatedAt: NOW,
    },
    "metro",
  ).matches;

const reach = (snapshot: ReturnType<typeof interpretEquipment>) => {
  const projection = deriveMapProjection(snapshot, buildMapModel(equipmentSchematic));
  return {
    dots: [...projection.stationSeverities.keys()].sort(),
    segments: projection.statusOverlaySegments.map(({ fromStation, toStation }) => [
      fromStation,
      toStation,
    ]),
    notified: equipmentSchematic.stations
      .filter(({ name }) => notifiesStation(snapshot.alerts[0]!, name))
      .map(({ name }) => name),
  };
};

it("keeps an outage at its own station: The elevator between the street and the platform is closed.", () => {
  const description = "The elevator between the street and the platform is closed.";

  expect(interpretEquipment({ description }).alerts[0]).toMatchObject({ scope: "station" });
});

it.each([{ description: "Take the shuttle between Mill Lane and Fox Court. Wait at Elm Street." }])(
  "keeps a shuttle notice wide while still reaching its station: %o",
  (alert) => {
    const snapshot = interpretEquipment(alert);

    expect(snapshot.alerts[0]).toMatchObject({ scope: "line", severity: "severe" });
    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
    expect(reach(snapshot)).toEqual({
      dots: ["elm-street"],
      segments: [],
      notified: ["Elm Street"],
    });
  },
);

it("reaches a station a companion clause pairs with an unknown place", () => {
  const snapshot = interpretEquipment({
    description: "No trains between Oak Park and Mill Lane.",
  });

  expect(snapshot.alerts[0]).toMatchObject({ scope: "line" });
  expect(reach(snapshot)).toMatchObject({
    dots: ["elm-street", "oak-park"],
    notified: ["Elm Street", "Oak Park"],
  });
});

it.each([
  [["blue"], [{ routeId: "50" }, { routeId: "blue", station: { stationId: "elm-street" } }]],
])(
  "keeps route selectors beside the station an equipment title names (%s)",
  (routeIds, targets) => {
    const snapshot = interpretEquipment({ routeIds, targets: [{ routeId: "50" }] });

    expect(snapshot.alerts[0]?.targets).toMatchObject(targets);
    expect(snapshot.alerts[0]?.targets).toHaveLength(2);
    expect(reach(snapshot)).toMatchObject({ dots: ["elm-street"], notified: ["Elm Street"] });
  },
);
const oneBayTwin: GenericAlert = {
  id: "bay-twin",
  title: "All service suspended",
  effect: "UNKNOWN_EFFECT",
  targets: [{ stopId: "bay-1" }],
  affectedStations: ["bay-1"],
  startsAt: 0,
  updatedAt: NOW,
};

const twoBayHub = {
  id: "hub",
  schematicId: "hub",
  name: "Hub",
  lat: 0,
  lon: 0,
  lines: ["R"],
  platformIds: ["bay-1", "bay-2"],
};

it("floors a stop-denying notice on one bay at degraded: Pier notice reads degraded", () => {
  const snapshot = interpretSnapshot(
    feed([{ ...oneBayTwin, title: "Pier notice", stopScoped: false }]),
    {
      agencyId: "sample",
      now: NOW,
      manifest: makeTestProvider({
        alertInterpretation: {
          rules: [
            {
              match: { textIncludes: ["relocated"] },
              result: { kind: "information", severity: "normal" },
            },
            { match: { textIncludes: ["no"] }, result: { kind: "suspension", severity: "severe" } },
          ],
        },
      }).manifest,
      stationIndex: [twoBayHub],
    },
  );

  expect(snapshot).toMatchObject({ freshness: "live", alerts: [{ severity: "degraded" }] });
});

describe("merged copies keep each copy's station scope", () => {
  const stations = [
    { id: "junction", name: "Junction", x: 10, y: 10, lines: ["R1", "R2"] },
    { id: "orchard", name: "Orchard", x: 40, y: 40, lines: ["R2", "R3"] },
    { id: "quarry", name: "Quarry", x: 70, y: 70, lines: ["R1"] },
    { id: "ford-east", name: "Ford", x: 90, y: 90, lines: ["R3"] },
    { id: "ford-west", name: "Ford", x: 95, y: 95, lines: ["R3"] },
  ];
  const schematic = makeTestSchematic({
    lines: ["R1", "R2", "R3"].map((id) => ({
      id,
      name: id,
      color: "#123456",
      points: stations.filter((s) => s.lines.includes(id)).map(({ x, y }) => ({ x, y })),
    })),
    stations,
    sequences: {
      R1: ["junction", "quarry"],
      R2: ["junction", "orchard"],
      R3: ["orchard", "ford-east", "ford-west"],
    },
    stationIndex: stations.map(({ id, name, lines }) => ({
      id: `feed-${id}`,
      schematicId: id,
      name,
      lines,
      platformIds: [],
      lat: 43.5,
      lon: -79.5,
    })),
  });
  const manifest = makeTestProvider({
    alertInterpretation: { lineIds: ["R1", "R2", "R3"], reconcileUntimedNotices: true },
  }).manifest;
  const interpret = (alerts: readonly GenericAlert[], using = manifest) =>
    interpretSnapshot(feed(alerts), {
      agencyId: "sample",
      now: NOW,
      manifest: using,
      schematic,
      stationIndex: schematic.stationIndex,
    });
  const bothOrders = <T>(first: T, second: T) => [
    { order: "listing copy first", copies: [first, second] },
    { order: "targeted copy first", copies: [second, first] },
  ];
  const copy = {
    id: "works",
    title: "Works notice",
    effect: "NO_SERVICE",
    startsAt: NOW - 1_000,
    updatedAt: NOW,
  };
  const listing = { ...copy, affectedStations: ["Junction", "Orchard"] };
  const targeted = {
    ...copy,
    routeIds: ["R1"],
    affectedStations: ["feed-junction", "feed-orchard"],
    targets: [
      { routeId: "R1", stopId: "feed-junction" },
      { routeId: "R1", stopId: "feed-orchard" },
    ],
  };
  const read = (alerts: readonly AgencyAlert[], stationId: string) => {
    const station = stations.find(({ id }) => id === stationId)!;
    const cards = filterStationAlerts(alerts, station.id, station.name, station.lines);
    return {
      status: getStationOverallStatus(cards, station.lines, station.id, station.name).text,
      cards: cards.length,
      dot: deriveMapProjection({ alerts }, buildMapModel(schematic)).stationSeverities.get(
        station.id,
      ),
    };
  };

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "keys the incident by the merged targets alone, $order",
    ({ copies }) => {
      const { copyStationScopes, ...targetsOnly } = interpret(copies).alerts[0]!;

      expect(copyStationScopes).toHaveLength(2);
      expect(incidentKeyForAlert("sample", { ...targetsOnly, copyStationScopes })).toBe(
        incidentKeyForAlert("sample", targetsOnly),
      );
    },
  );

  const sharedName = {
    ...copy,
    routeIds: ["R3"],
    targets: [{ routeId: "R1", stopId: "Ford" }],
  };

  it.each(bothOrders<GenericAlert>(sharedName, targeted))(
    "keeps a copy's lines at a station only its name-only target reaches, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      for (const stationId of ["ford-east", "ford-west"])
        expect(read(alerts, stationId)).toMatchObject({ cards: 1, dot: "severe" });
    },
  );

  it.each(bothOrders<GenericAlert>({ ...listing, routeIds: ["R1"] }, targeted))(
    "does not widen a listing beyond the line it names, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      expect(alerts[0]?.copyStationScopes).toBeUndefined();
      expect(read(alerts, "junction").status).toBe("Service Delay");
      expect(read(alerts, "orchard")).toMatchObject({ cards: 0, dot: undefined });
    },
  );
});

describe("a declared minimum severity", () => {
  const station = {
    id: "orchard",
    name: "Orchard",
    lines: ["R1"],
    platformIds: ["orchard-east", "orchard-west"],
    lat: 43.5,
    lon: -79.5,
  };
  const interpret = (alert: Partial<GenericAlert>, minimumSeverity?: "severe") => {
    const { manifest } = makeTestProvider({ alertInterpretation: { minimumSeverity } });
    return interpretSnapshot(
      feed([{ id: "notice", title: "Notice", startsAt: NOW - 1_000, updatedAt: NOW, ...alert }]),
      { agencyId: manifest.id, manifest, now: NOW, stationIndex: [station] },
    ).alerts[0]!;
  };

  it.each<[string, Partial<GenericAlert>, AgencyAlert["severity"]]>([["no effect", {}, "normal"]])(
    "raises a notice with %s to a severe suspension",
    (_, alert, otherwise) => {
      expect(interpret(alert).severity).toBe(otherwise);
      expect(interpret(alert, "severe")).toMatchObject({ kind: "suspension", severity: "severe" });
    },
  );
});

it("reconciles an untimed equipment notice with its precise machine incident", () => {
  const title = "October 19 - November 6: North Station elevator temporarily closed";
  const body = "The elevator at North Station is closed for maintenance.";
  const start = Date.parse("2026-10-19T10:30:00Z");
  const end = Date.parse("2026-11-06T09:00:00Z");
  const now = Date.parse("2026-10-23T12:00:00Z");
  const snapshot = interpretSnapshot(
    feed(
      [
        {
          id: "wire",
          title: "Transit Alert",
          description: `${title}\n${body}\nUse the functioning escalator. Take a shuttle between North and South Station.`,
          routeIds: ["R1"],
          targets: [{ routeId: "R1" }],
          startsAt: start,
          endsAt: end,
          updatedAt: now,
        },
        {
          id: "web",
          title,
          description: `${body}\n[Replacement map](https://example.test/shuttle.pdf)`,
          routeIds: ["R1"],
          affectedStations: ["North"],
          targets: [{ stopId: "North" }],
          startsAt: 0,
          updatedAt: now,
        },
      ],
      now,
    ),
    {
      agencyId: "sample",
      now,
      schematic: railSchematic,
      interpretation: {
        titleDateTimezone: "America/Edmonton",
        preserveFeedPeriods: true,
        reconcileUntimedNotices: true,
      },
    },
  );
  expect(snapshot.alerts).toHaveLength(1);
  expect(snapshot.alerts[0]).toMatchObject({
    id: "wire",
    scope: "station",
    startsAt: start,
    endsAt: end,
    affectedStations: [{ stationId: "north", stationName: "North" }],
    equipmentOutages: [{ type: "elevator", equipment: "elevator", location: "North" }],
  });
  expect(snapshot.alerts[0].description).toContain("https://example.test/shuttle.pdf");
  expect(snapshot.alerts[0].toStation).toBeUndefined();
});

it.each([0])(
  "keeps an unrated platform alert degraded when its route covers only part of the station: %s",
  (effect) => {
    expect(
      interpretSharedHubAlert({
        effect,
        routeIds: ["R"],
        targets: [{ routeId: "R", stopId: "a" }],
      }),
    ).toMatchObject({
      alert: { kind: "delay", severity: "degraded" },
      line: "degraded",
      station: "Service Delay",
      marker: "degraded",
    });
  },
);

it("suspends no network for one cancelled trip merged into its delay", () => {
  const notice = {
    id: "notice",
    effect: "SIGNIFICANT_DELAYS",
    title: "Delays across the network",
    startsAt: NOW,
    updatedAt: NOW,
  };
  const trip = { ...notice, effect: "NO_SERVICE", title: "Trip cancelled", tripIds: ["trip"] };
  const sourceCopies = [notice, { ...trip, tripScoped: true }];

  const { alerts } = interpretSnapshot(feed([Object.assign({ ...notice }, { sourceCopies })]), {
    agencyId: "sample",
    now: NOW,
  });

  expect(alerts.map(({ scope, severity }) => [scope, severity])).toEqual([["network", "degraded"]]);
});

it.each([[undefined, "No service"]])(
  "shows a trip-resolved platform alert as a delay at its station: %s, %s",
  (effect, title) => {
    expect(
      interpretSharedHubAlert({
        effect,
        title,
        routeIds: ["X"],
        targets: [{ routeId: "X", stopId: "a", routeFromTrip: true }],
        tripIds: ["trip"],
        tripScoped: true,
      }),
    ).toMatchObject({
      alert: { scope: "trip", kind: "delay", severity: "degraded" },
      station: "Service Delay",
      marker: "degraded",
    });
  },
);

it.each([
  {
    description: "Take the shuttle between Oak Park and Pine Road instead.",
    routeIds: undefined,
    targets: [{ routeId: "blue" }],
  },
])("notifies and draws the other stations a companion clause names: %o", (alert) => {
  const snapshot = interpretEquipment(alert);

  expect(snapshot.alerts[0]).toMatchObject({
    scope: "segment",
    severity: "severe",
    fromStation: { stationId: "oak-park" },
    toStation: { stationId: "pine-road" },
  });
  const { dots, segments, notified } = reach(snapshot);
  expect(dots).toEqual(expect.arrayContaining(["elm-street", "oak-park", "pine-road"]));
  expect(notified).toEqual(expect.arrayContaining(["Elm Street", "Oak Park", "Pine Road"]));
  expect(segments).toEqual(alert.targets ? [] : [["Oak Park", "Pine Road"]]);
});

describe("a title taken from the description of a notice repeated per route", () => {
  it.each([
    ["Bus route no. 5 is on detour. Use Elm St.", "Bus route no. 5 is on detour."],
    [
      "Routes nos. 5 and 6 use W. Main St. between 1st and 2nd. Expect delays.",
      "Routes nos. 5 and 6 use W. Main St. between 1st and 2nd.",
    ],
    [
      "Route 5 via Elm Ave. and Ave. P is on detour. Expect delays.",
      "Route 5 via Elm Ave. and Ave. P is on detour.",
    ],
    ["Buses skip Elm St. Use Oak Ave. instead.", "Buses skip Elm St."],
    ["Is service running? No. Check back later.", "Is service running?"],
  ])("ends %s at a sentence", (description, title) => {
    const { alerts } = interpretSnapshot(
      feed([
        {
          id: "a",
          title: PLACEHOLDER_ALERT_TITLE,
          description,
          startsAt: NOW,
          updatedAt: NOW,
          repeatsPerRoute: true,
        },
      ]),
      { agencyId: "test", now: NOW },
    );
    expect(alerts[0]?.title).toBe(title);
  });

  it("leaves any other publisher's title as it was", () => {
    const description = "Board at Bay A. Route 8 is suspended.";
    const { alerts } = interpretSnapshot(
      feed([
        { id: "a", title: PLACEHOLDER_ALERT_TITLE, description, startsAt: NOW, updatedAt: NOW },
      ]),
      { agencyId: "test", now: NOW },
    );
    expect(alerts[0]?.title).toBe("Board at Bay A.");
  });
});
