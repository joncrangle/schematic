import { Schema } from "effect";
import { AgencySnapshotSchema, type SchematicStationId } from "~/agencies/types";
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
  alertImpact,
} from "~/domain/interpretSnapshot";
import { toServiceAlerts, toUpcomingClosures } from "~/domain/serviceAlerts";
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
import { classifySurfaceAlert } from "~/domain/surface/surfaceAlerts";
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
const busManifest = makeTestProvider({
  modes: ["bus"],
  stationService: { routeType: "bus" },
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

  it("keeps a closure of an unknown stop at that stop", () => {
    const closure = detour(["9901"], { effect: "NO_SERVICE", title: "Stop closed" });

    expect(interpretWithStaticStops(closure).alerts[0]?.scope).toBe("station");
  });

  it("stays at a real stop the schematic does not draw", () => {
    expect(interpretWithStaticStops(detour(["1700"])).alerts[0]?.scope).toBe("station");
  });

  it("stays at its stops when the static feed's stops cannot be read", () => {
    expect(interpretFixtureAlert([detour(["9901"])]).alerts[0]?.scope).toBe("station");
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
  it("drops blank affected station references", () => {
    const snapshot = interpretFixtureAlert([
      {
        id: "blank-stop",
        title: "Service suspended",
        startsAt: NOW,
        updatedAt: NOW,
        effect: "NO_SERVICE",
        description: "Service suspended",
        routeIds: ["R1"],
        affectedStations: ["", "  ", "feed-campus"],
      },
    ]);
    expect(snapshot.alerts[0]?.affectedStations).toEqual([
      { stationId: "campus", stationName: "Campus" },
    ]);
  });
  it.each([
    "No service until the obstruction is cleared",
    "Service suspended while floodwater is cleared",
    "No service until restrictions are lifted",
    "Service suspended until roadwork has ended",
  ])("keeps an unstructured active suspension severe: %s", (description) => {
    const snapshot = interpretSnapshot(
      feed([{ id: "active", description, routeIds: ["301"] } as never]),
      { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
    );
    expect(snapshot.alerts[0]?.severity).toBe("severe");
    expect(snapshot.alerts[0]?.kind).toBe("suspension");
  });
  it.each([
    ["has cleared", "The incident has cleared."],
    ["lifted", "Two-car requirement lifted."],
    ["snow has cleared", "Snow has cleared; buses still delayed 20 min."],
    ["stop has reopened", "Bus stop has reopened."],
    ["service has resumed", "Bus service has resumed."],
  ])("keeps a structured NO_SERVICE severe despite %s", (_term, description) => {
    // A resolution rule matches prose anywhere in the alert, and its terms are
    // not specific to a resolution: "lifted" is also "speed restriction lifted"
    // and "cleared" is also "snow has cleared", both describing an ongoing
    // severe disruption. Applying that tier before the structured effect hid a
    // live no-service alert behind a word in its own description.
    const snapshot = interpretFixtureAlert([
      { id: "a1", effect: "NO_SERVICE", description, routeIds: ["R1"] } as never,
    ]);

    expect(snapshot.alerts[0]?.kind).toBe("suspension");
    expect(snapshot.alerts[0]?.severity).toBe("severe");
  });

  it("still lets a baseline rule elevate above a bland structured effect", () => {
    // The fix gates the clearing direction only. A feed publishing a bland
    // effect while its text announces an emergency is understating itself, and
    // the text is worth trusting there.
    const snapshot = interpretFixtureAlert([
      {
        id: "a1",
        effect: "DETOUR",
        description: "Emergency detour in effect.",
        routeIds: ["R1"],
      } as never,
    ]);

    expect(snapshot.alerts[0]?.severity).toBe("degraded");
  });

  it("keeps an unstructured alert that states nothing severe at normal severity", () => {
    // This input supplies prose only, with no structured effect to weigh.
    // Severity for such an alert is the fallback, so this pins that the
    // fallback is normal rather than degraded. It cannot also prove the
    // resolution rule fired, because that rule resolves to the same severity;
    // the baseline phrase table owns that fact.
    const snapshot = interpretFixtureAlert([
      { id: "a1", description: "Regular service has resumed.", routeIds: ["R1"] } as never,
    ]);

    expect(snapshot.alerts[0]?.severity).toBe("normal");
  });

  it("still derives a severe suspension from unstructured prose", () => {
    const snapshot = interpretFixtureAlert([
      { id: "a1", description: "There will be no service tonight.", routeIds: ["R1"] } as never,
    ]);

    expect(snapshot.alerts[0]?.kind).toBe("suspension");
    expect(snapshot.alerts[0]?.severity).toBe("severe");
  });
});

describe("French operator wording", () => {
  it.each(["Déviation d’urgence", "Déviation d'urgence"])(
    "keeps an emergency headline degraded ahead of standing-detour information: %s",
    (title) => {
      const manifest = makeTestProvider({
        alertInterpretation: {
          rules: [
            {
              priority: 360,
              match: { titleIncludes: ["déviation d’urgence", "déviation d'urgence"] },
              result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
            },
            {
              priority: 350,
              match: { titleIncludes: ["déviation"] },
              result: { kind: "information", severity: "normal", serviceChange: "detour" },
            },
          ],
        },
      }).manifest;
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "emergency",
            title: `${title} sur le circuit 20`,
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
        ]),
        { agencyId: "sample", now: NOW, manifest },
      );
      expect(snapshot.alerts[0]).toMatchObject({
        kind: "delay",
        severity: "degraded",
        serviceChange: "detour",
      });
    },
  );

  it("uses shared French vocabulary without an agency-specific rules table", () => {
    const suspension = interpretSnapshot(
      feed([
        {
          id: "baseline-french-suspension",
          title: "Aucun service entre North et South",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, schematic: metroSchematic as unknown as Schematic },
    );
    const detour = interpretSnapshot(
      feed([
        {
          id: "baseline-french-detour",
          title: "Déviation : Circuits 20 et 21",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW },
    );

    expect(suspension.alerts[0]).toMatchObject({ kind: "suspension", severity: "severe" });
    expect(detour.alerts[0]).toMatchObject({
      kind: "information",
      severity: "normal",
      serviceChange: "detour",
    });
  });

  it.each([
    "Circuit 42 suspendu près de la station Centrale",
    "Ligne 1 suspendue entre North et South",
    "Circuits 20 et 21 suspendus",
  ])("classifies a French suspended-service headline as severe like English: %s", (title) => {
    const snapshot = interpretSnapshot(
      feed([{ id: "french-suspended", title, startsAt: NOW - 1_000, updatedAt: NOW }]),
      { agencyId: "sample", now: NOW },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind: "suspension", severity: "severe" });
  });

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

  it("keeps a source-configured French detour informational and marked as a detour", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "french-detour",
          title: "Déviation : Circuits 20 et 21",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, manifest: frenchAlertManifest as unknown as AgencyManifest },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "information",
      severity: "normal",
      serviceChange: "detour",
    });
  });

  it("does not make the broad word perturbation a global severe rule", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "broad-perturbation",
          title: "Perturbation majeure du service",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind: "information", severity: "normal" });
  });

  it("lets an OC-style headline override keep a historical suspension phrase informational", () => {
    const ocStyleManifest = makeTestProvider({
      alertInterpretation: {
        rules: [
          {
            priority: 400,
            match: { titleIncludes: ["aucun service", "service suspendu"] },
            result: { kind: "suspension", severity: "severe" },
          },
          {
            priority: 350,
            match: { titleIncludes: ["déviation"] },
            result: { kind: "information", severity: "normal", serviceChange: "detour" },
          },
        ],
      },
    }).manifest;
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "historical-french-suspension",
          title: "Déviation : Circuit 20",
          description: "Hier, aucun service était offert pendant les travaux; le circuit a repris.",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, manifest: ocStyleManifest as unknown as AgencyManifest },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "information",
      severity: "normal",
      serviceChange: "detour",
    });
  });
});

describe("interpretSnapshot (Core alert interpretation)", () => {
  it("does not infer line identity from bus route ids when the agency declares no lines", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "kingston-2",
          title: "Princess Street closed",
          startsAt: NOW,
          updatedAt: NOW,
          routeIds: ["2"],
        },
      ]),
      {
        agencyId: "local",
        now: NOW,
        manifest: busManifest as unknown as AgencyManifest,
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      affectedRouteIds: ["2"],
    });
    expect(snapshot.alerts[0].affectedLineIds).toBeUndefined();
  });

  it.each([
    ["NO_SERVICE", "suspension", "severe"],
    ["REDUCED_SERVICE", "slow-service", "degraded"],
    ["SIGNIFICANT_DELAYS", "delay", "degraded"],
    ["DETOUR", "information", "normal"],
  ] as const)("prioritizes GTFS-RT effect %s", (effect, kind, severity) => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "a1",
          title: "Routine information",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect,
          routeIds: ["blue"],
        },
      ]),
      { agencyId: "metro", now: NOW, lineIds: ["blue"] },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind, severity, affectedLineIds: ["blue"] });
  });

  it.each<[string | number | undefined, string, string]>([
    ["ACCESSIBILITY_ISSUE", "accessibility", "normal"],
    [11, "accessibility", "normal"],
    ["accessibility issue", "accessibility", "normal"],
    ["DETOUR", "suspension", "severe"],
    [undefined, "suspension", "severe"],
  ])("applies a rule excluding accessibility to effect %s as %s", (effect, kind, severity) => {
    const snapshot = interpretSnapshot(
      feed([{ id: "lift", title: "Lift shut down", startsAt: NOW - 1, updatedAt: NOW, effect }]),
      {
        agencyId: "metro",
        now: NOW,
        rules: [
          {
            match: { textIncludes: ["shut down"], excludeEffects: ["ACCESSIBILITY_ISSUE"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind, severity });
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
    ["Route change", "The detour has been cancelled. Regular routing has resumed."],
    ["Stop Closure Cancelled", "The stop closure is cancelled. Regular service resumes."],
    ["Update", "Service is not suspended. Buses detour on Elm Street."],
    ["Update", "No service disruption expected."],
    ["Update", "Delays expected; no buses are cancelled."],
    ["Stop Closure Lifted", "The stop closure has been lifted."],
    ["Update", "The suspension on Route 5 has been lifted."],
    ["Update", "The suspension of stop 12 is now over."],
    ["Update", "The stop is not closed."],
    ["Update", "No further cancellations are expected."],
    ["Update", "Service hasn’t been suspended."],
    ["Cancelled: Stop Closure", "Buses call as usual."],
    ["Update", "Route 8 is back in service after being paused."],
    ["Update", "Route 8 was suspended earlier but has resumed."],
    ["Update", "Service restored after earlier suspension."],
    ["Update", "Cancellation of detour; normal routing"],
    ["Update", "Service has been reinstated, replacing the cancellation."],
    ["Update", "Trips were cancelled earlier; service now running."],
    ["Update", "Weather: buses are running, none paused or halted."],
    ["Update", "Stop 6451 closed earlier; service now running."],
    ["Update", "Buses will not be running past Oak Street stop."],
    ["Update", "Route 5 buses will not run beyond the Fictional Mall stop."],
    ["Update", "Trips do not run past 5th & Main stop due to a water main break."],
  ])("does not raise a restored or denied loss: %s. %s", (title, description) => {
    expect(rated(title, description)).toMatchObject({ severity: "degraded" });
  });

  it.each([
    ["Update", "The detour has been cancelled. Route 5 is suspended."],
    ["Update", "No stops are closed but buses are not running."],
    ["Update", "No service until further notice."],
    ["Update", "No buses will serve this stop."],
    ["Update", "Service is suspended until the closure is lifted."],
    ["Update", "Cancelled trips: detour in effect."],
    ["Stop Closure", "Cancelled trips on Route 5."],
    ["Young Street Stop Closure", "Routes 5. End date unknown."],
    ["Update", "Stop 12 closed. No further changes."],
    ["Update", "Detour - cancelled trips on Route 5."],
    ["Update", "Route 8 has resumed, but Route 5 is suspended."],
    ["Update", "Service restored after earlier suspension. Route 5 is suspended."],
    ["Update", "Weather: buses are running, none paused or halted. Route 5 is halted."],
    ["Update", "Route 8 was suspended earlier and remains suspended."],
    ["Update", "Trips were cancelled earlier; service on Route 5 is now cancelled."],
    ["Update", "Stop 6451 closed."],
    ["Update", "Stops 6451 is closed until further notice."],
    ["Update", "Route 5 will not be running."],
    ["Update", "Route 5 will not be running past 8 PM."],
    ["Update", "Route 5 will not run past Friday."],
    ["Update", "Route 5 will not run past December 24 at the Mall."],
    ["Update", "Route 5 will not be running past 17h on Main Street."],
    ["Update", "Route 5 will not be running past the terminal."],
    ["Update", "Buses are not running past Sample Station."],
    ["Update", "Buses will not run past the last stop; the line is closed."],
    [
      "Update",
      "Buses will not be running past Dec 24 because service is suspended on Main Street.",
    ],
    ["Update", "Buses will not be running past the weekend, all service cancelled at Main Street."],
    [
      "Update",
      "Buses will not be running past Oak Street stop. Route 5 will not be running tomorrow.",
    ],
  ])("still raises a loss stated beside or without a denial: %s. %s", (title, description) => {
    expect(rated(title, description)).toMatchObject({
      severity: "severe",
      raisedFrom: "degraded",
    });
  });

  it("keeps an excluded effect's notice unraised whatever further effects it carries", () => {
    const notice = { effect: "ACCESSIBILITY_ISSUE", raisingEffects: ["DETOUR"] };

    expect(rated("Lift", "The lift is closed.", notice)).toMatchObject({ severity: "degraded" });
  });

  it("compares copies of a notice without its raises", () => {
    expect(
      alertImpact(
        { id: "n", title: "Stop closed", startsAt: NOW - 1, updatedAt: NOW },
        { agencyId: "metro", rules: [standing, raising] },
      ).severity,
    ).toBe("degraded");
  });

  it("carries structured detour semantics to downstream presentation as informational service change", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "structured-detour",
          title: "Route change",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "DETOUR",
        },
      ]),
      { agencyId: "metro", now: NOW },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "information",
      severity: "normal",
      serviceChange: "detour",
    });
  });

  it.each([
    ["emergency detour ended on Route 58", "information", "normal"],
    ["regular service resumed on all lines", "information", "normal"],
    ["stops have reopened following construction", "information", "normal"],
    ["emergency detour around police investigation", "delay", "degraded"],
    ["no service between station A and B", "suspension", "severe"],
    ["service suspended due to weather", "suspension", "severe"],
    ["detour via alternate street", "information", "normal"],
  ] as const)(
    "classifies standard English alert phrase '%s' via baseline rules",
    (title, expectedKind, expectedSeverity) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "baseline-test",
            title,
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["blue"],
          },
        ]),
        { agencyId: "metro", now: NOW, lineIds: ["blue"] },
      );

      expect(snapshot.alerts[0]).toMatchObject({
        kind: expectedKind,
        severity: expectedSeverity,
      });
    },
  );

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

  it.each([
    "No service at the present time",
    "No service at the current time",
    "No service at that time",
    "No service at this time",
    "No service at this moment",
    "No service at the entire system",
    "No service at the whole network",
    "No service at either end of the line",
    "No service at most stops",
    "No service at all stops",
    "No service at any platform",
    "No service at stations between Foo and Bar",
    "No service at Christmas",
    "No service at 1700 today",
    "No service at 5 p.m. Friday",
    "No service December 25th",
    "Service suspended, no service at Elm Street",
    "Line closed, no service at Elm Street",
    "No service at this stop while the line is shut down",
    "No service at downtown due to weather",
    "No service at uptown",
    "No service at midtown today",
    "No service at the city centre",
    "No service at city center",
    "No service at the centre",
    "No service at the mall",
    "No service at university",
    "No service at college",
    "No service at campus",
    "No service at the hospital",
    "No service at the airport",
    "No service at terminal",
    "No service at Elm Street - Oak Park",
    "No service at Elm Street-Maple",
    "No service at Elm Street to Maple",
    "No service at Elm Street station to Oak Park station",
    "No service at Elm Street station through Maple",
    "No service at Elm Street until Maple",
    "No service at Elm Street - Station Road",
    "No service at Elm Street, Oak Park and all stops north",
    "No service at Elm Street, Maple and all stops north",
    "No service at Elm Street and all stops north",
    "No service at Elm Street all stops",
    "No service at Elm Street and Oak Park",
    "No service at Elm Street station, the Oak Park station",
    "No service at Elm Street / Oak Park",
    "No service at 9 St. - Oak Park",
    "No service at 9 St. to Oak Park",
    "No service at Elm Street and The Pines",
    "No service at Elm Street and 41",
    "No service at 41",
    "No service at Elm Street 全線",
    "No service at Elm Street весь",
    "No service at North Station station to Oak Park",
    "No service at Elm Street -",
    "No service at Elm Street, buses stop nearby",
    "No service at stop 1234 today",
    "No buses today, no service at stop #1234",
  ])("keeps the wider scope and severity of '%s'", (title) => {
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
  });

  it.each([
    "No service at this stop",
    "Stop notice: no service at this station",
    "No service at stop #1234",
    "No service at this stop.",
    "No service at stop #1234. Please use stop #5678 instead.",
    "No service at the northbound platform",
    "No service at platform 2",
    "No Service at Elm Street",
    "No service at the Elm Street station due to repairs",
    "No service at downtown station",
    "No service at the airport stop due to weather",
    "No service at Airport Station",
    "No service at Harbour Terminal",
    "No service at 9 St. due to repairs",
    "No service at Hawaiʻi Street",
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

  it.each([
    ["No service at this stop. No buses on any route today", ""],
    ["No service at this stop. All buses stop running", ""],
    ["No service at this stop or any other", ""],
    ["No service at this stop", "All routes suspended"],
    ["No service at this stop", "No buses on any route today"],
    ["No service at stop #12", "All buses stop running"],
    ["No service at this stop", "Use stop #5678 instead. All buses stop running"],
    ["No service at this stop", "No service at this stop or any other"],
    ["No service at stop #12 and all points north", ""],
    ["No service at stop #12 and every stop after it", ""],
    ["No service at stop #12 and other stops", ""],
    ["No service at stop #12 north of Elm Street", ""],
    ["No service at stop #12 and beyond", ""],
    ["No service at this stop at 5pm", ""],
    ["No service at this stop on Thanksgiving", ""],
    ["No service at this stop Sunday", ""],
    ["No service at this stop due to a strike on all routes", ""],
    ["No service at Elm Street", "Buses are not running"],
  ])("keeps '%s' / '%s' network or line wide with severe line status", (title, description) => {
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

  it.each([
    ["No service at this stop", ""],
    ["No service at stop #1234", ""],
    ["No service at stop #1234", "Use stop #5678 instead."],
    ["No service at this stop", "No service at this stop.\nPlease use stop #5678 instead."],
    ["No service at this stop due to construction", "Due to construction."],
  ])("keeps the stop-only notice '%s' / '%s' at the station", (title, description) => {
    expect(interpretClosure({ title, description, routeIds: ["blue"] })).toEqual({
      scope: "station",
      severity: "severe",
      line: "degraded",
    });
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["stop-only wording", {}],
    ["listed stations", { affectedStations: ["Elm Street"] }],
    ["stop targets", { targets: [{ stopId: "1700" }] }],
  ])("never narrows %s that the source marks as not stop scoped", (_, evidence) => {
    const alert = { title: "No service at this stop", stopScoped: false, ...evidence };

    expect(interpretClosure(alert)).toMatchObject({ scope: "network", severity: "severe" });
    expect(interpretClosure({ ...alert, routeIds: ["blue"] })).toEqual({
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

  const stopOnly = { title: "No service at this stop" };
  const replacement = { ...stopOnly, description: "Use stop #5 instead" };
  const withdrawal = { ...stopOnly, description: "All routes suspended" };

  it.each<[string, Partial<GenericAlert>[]]>([
    ["a later description", [replacement, withdrawal]],
    ["an earlier description", [withdrawal, replacement]],
    ["a third description", [stopOnly, replacement, withdrawal]],
    ["a later title", [stopOnly, { title: "All routes suspended" }]],
    ["a placeholder copy", [stopOnly, { title: "Transit Alert", description: "No buses today" }]],
  ])("keeps merged copies wide when %s withdraws more than the stop", (_, records) => {
    expectWide(records);
  });

  it.each<[string, Partial<GenericAlert>[]]>([
    ["replacement wording", [stopOnly, replacement]],
    ["an empty placeholder copy", [replacement, { title: "Transit Alert" }]],
  ])("keeps merged stop-only copies with %s at the station", (_, records) => {
    const snapshot = interpretRecords(records.map((record) => ({ ...record, routeIds: ["blue"] })));

    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["station"]);
    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("degraded");
  });

  // Feed stop IDs that the shared closure fixtures publish as a station.
  const stopNames: Readonly<Record<string, string>> = { "12": "Campus" };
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

  it.each<Partial<GenericAlert>>([
    { title: "Stop #12 at Main Street closed. All routes suspended" },
    { title: "Stop #1234 temporarily closed. All routes suspended" },
    { title: "(1234) Stop Closure\nAll routes suspended" },
    { title: "(1234) Stop Closure", description: "All routes suspended" },
    { title: "Stop #123456 has been closed and all routes are suspended" },
    { title: "No service at stop #12 at 5pm" },
    { title: "Stop #12 at Main Street closed and every other stop" },
    { title: "Stop #12 at Main Street and all stops north of Oak Road closed" },
    { title: "Service halted. Main Street (1234) Stop Closure" },
    { title: "Strike\nMain Street (1234) Stop Closure" },
    { title: "Transit Alert", description: "Stop #1234 temporarily closed.\nNo buses today" },
    { title: "System shutdown", description: "Stop #1234 temporarily closed" },
    { title: "No service at stop #12 at Oak Road to Pine Street" },
    { title: "No service at stop #12 at Oak Road through Pine Street" },
    { title: "No service at stop #12 at 5pm on Main Street" },
    { title: "Stop #12 at every stop on Main Street closed" },
    { title: "Stop #12 at 全線 Road closed" },
    { title: "(1234) Stop Closure", description: "No service at Elm Street 全線" },
    { title: "Trains halted on Oak Road (1234) Stop Closure" },
    { title: "Network shut either way (1234) Stop Closure" },
    { title: "Everyone must find another way\n(1234) Stop Closure" },
    { title: "No service at stop #12 at 5 PM Main Street" },
    { title: "No service at stop #12 at 9AM-5PM Main Street" },
    { title: "Network Shut Either Way (1234) Stop Closure" },
    { title: "System Shutdown Oak Road (1234) Stop Closure" },
    { title: "TRAINS HALTED NEAR OAK ROAD (1234) STOP CLOSURE" },
  ])("keeps the wider notice %j wide with its stop attached", (alert) => {
    const text = `${alert.title} ${alert.description ?? ""}`;
    const stopId = /(?:#|\()(\d+)/.exec(text)![1]!;

    expectWide([alert], identifiedStops, [stopNames[stopId] ?? stopId]);
  });

  it("keeps merged copies wide when one identified stop notice withdraws more", () => {
    const title = "Stop #1234 temporarily closed";

    expectWide(
      [
        { title, description: "Use stop #5 instead" },
        { title, description: "All routes suspended" },
      ],
      identifiedStops,
      ["1234"],
    );
  });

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

  it.each([
    "All routes are suspended",
    "All Metro service is cancelled",
    "All bus and ferry services have been canceled",
    "We are suspending all trips",
    "Service is suspended system-wide",
    "Buses are not running system-wide",
    "No service on all routes",
    "Buses won’t run on the entire network",
    "Transit service has been halted",
    "Every route is shut down",
    "Tous les circuits sont annulés",
    "Service interrompu sur l’ensemble du réseau",
  ])("widens a stop-marked notice saying '%s'", (description) => {
    const snapshot = interpretRecords([
      { title: "Stop notice", description, stopScoped: true, effect: "NO_SERVICE" },
    ]);

    expect(snapshot.alerts[0]).toMatchObject({ scope: "network", severity: "severe" });
  });

  it.each([
    "Stop temporarily closed",
    "Service to this stop is suspended",
    "Stop closed. All routes will use the temporary stop",
    "All routes continue to run; this stop is cancelled",
    "Metro Transit Service Update: this stop is cancelled",
    "Tous les circuits utilisent l’arrêt temporaire",
  ])("keeps a stop-marked notice saying '%s' at the station", (description) => {
    const snapshot = interpretRecords([
      { title: "Stop notice", description, stopScoped: true, effect: "NO_SERVICE" },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("station");
  });

  it("widens a stop notice when only a merged copy says all routes are suspended", () => {
    const copy = { title: "Stop closure", stopScoped: true, affectedStations: ["1700"] };
    const snapshot = interpretRecords([
      { ...copy, description: "Use the next stop" },
      { ...copy, description: "All routes suspended" },
    ]);

    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["network"]);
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
    "All routes: no service changes this holiday",
    "Not all routes are suspended",
    "All routes are running and none are cancelled",
    "All routes are not suspended",
    "All trips won’t be cancelled",
    "All routes are no longer suspended",
    "Aucune annulation sur l’ensemble du réseau",
    "Tous les circuits circulent normalement, aucune interruption",
    "Tous les circuits ne sont pas suspendus",
    "Fare payment is suspended system-wide",
    "All bus fares are cancelled for election day",
    "We are suspending all fares system-wide",
    "Nous ne suspendons pas le service sur l’ensemble du réseau",
    "All stops on these bus routes are cancelled",
  ])("keeps a stop-marked notice without a service loss at the station: '%s'", (description) => {
    const snapshot = interpretRecords([
      { title: "Stop notice", description, stopScoped: true, effect: "NO_SERVICE" },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("station");
  });

  it.each([
    "No fare changes, but all routes are suspended",
    "All routes suspended, fares are cancelled",
    "All routes and fares are suspended",
    "All fare-free service suspended",
    "Not suspended last week, all routes are suspended today",
    "No cancellations expected until all service is halted",
    "No service on all routes until further notice",
    "La société suspend tous les services",
    "All service and all fares are suspended",
    "All service and monthly fares are suspended",
    "We have suspended all bus fares and all routes",
    "All routes suspended fares will be refunded",
    "We are suspending fare payments and all routes",
    "All routes & fares are suspended",
    "We are suspending fares & all routes",
    "All services suspended fares will be refunded",
    "All buses suspended fares will be refunded",
    "All trips suspended fares will be refunded",
    "All lines suspended fares will be refunded",
    "All trains suspended fares will be refunded",
    "All ferries are now suspended fares refunded",
    "Every route is suspended fares will be refunded",
    "All routes are suspended fares will be refunded",
    "All routes have been suspended fares will be refunded",
    "All routes will be suspended fares refunded",
    "All service temporarily suspended fares will be refunded",
    "All transit suspended fares refunded",
    "All of our transit has been suspended fares refunded",
    "All service was suspended fares refunded",
    "All routes were suspended fares refunded",
    "All service remains suspended fares refunded",
    "All routes remained suspended fares refunded",
    "All routes are being suspended fares refunded",
    "All routes are currently suspended fares refunded",
    "All routes are also suspended fares refunded",
    "System-wide suspended fares refunded",
    "No services are cancelled, but all routes are suspended",
    "Aucun service n’est annulé, mais tous les circuits sont suspendus",
    "Tous les services et les tarifs sont suspendus",
    "Tous les services et la perception des tarifs sont suspendus",
    "Les tarifs sont suspendus et tous les circuits aussi",
    "Les tarifs sont suspendus sur tout le réseau, tout comme le service",
    "Tous les circuits sont annulés, les tarifs sont suspendus",
    "Les tarifs sont suspendus sur tout le réseau. Le service aussi.",
    "Les tarifs sont suspendus sur tout le réseau; le service aussi",
    "Le service et\nles tarifs sont suspendus sur tout le réseau",
  ])("widens a stop-marked notice that still states a loss: '%s'", (description) => {
    const snapshot = interpretRecords([
      { title: "Stop notice", description, stopScoped: true, effect: "NO_SERVICE" },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("network");
  });

  it.each<Partial<GenericAlert>>([
    { title: "No service is suspended system-wide" },
    { title: "Transit Alert", description: "No transit services have been cancelled." },
    { title: "No services are cancelled on all routes" },
    { title: "No bus service will be suspended system-wide today" },
    { title: "On all routes, no trip has been canceled tonight!" },
    { title: "Aucun service n’est annulé sur l’ensemble du réseau" },
    { title: "Aucune ligne ne sera suspendue sur tout le réseau aujourd’hui" },
    {
      title: "No service is suspended system-wide",
      sourceTranslations: [
        { field: "title", text: "Aucun service n’est suspendu sur tout le réseau" },
      ],
    },
  ])("keeps a notice that only denies a loss at the station: %j", (alert) => {
    const snapshot = interpretRecords([{ ...alert, stopScoped: true, effect: "NO_SERVICE" }]);

    expect(snapshot.alerts[0]?.scope).toBe("station");
  });

  it.each([
    "No trips are cancelled except on all rural routes",
    "No buses are cancelled except on all rural routes",
    "No routes are suspended other than all school routes",
    "No trains are cancelled apart from all trains on Line 2",
    "No service is cancelled, but all routes are on hold",
    "Aucun service n’est annulé sauf sur tous les circuits ruraux",
    "Aucun circuit n’est suspendu à l’exception de tous les circuits scolaires",
    "No trips are cancelled - all routes are stopped",
    "No services are cancelled on all routes. Rural ones excepted.",
    "No services are cancelled on all routes\nexcept rural ones",
    "Except on all rural routes, no trips are cancelled",
    "No service is suspended system-wide?",
  ])("widens a lone notice whose denial is qualified: '%s'", (title) => {
    const snapshot = interpretRecords([{ title, stopScoped: true, effect: "NO_SERVICE" }]);

    expect(snapshot.alerts[0]?.scope).toBe("network");
  });

  it.each<[string, Partial<GenericAlert>[]]>([
    ["a heading", [{ title: "Stop notice", description: "No service is suspended system-wide" }]],
    [
      "a description",
      [{ title: "No services are cancelled on all routes", description: "Rural ones excepted" }],
    ],
    [
      "a translation",
      [
        {
          title: "No service is suspended system-wide",
          sourceTranslations: [{ field: "title", text: "Sauf les circuits ruraux" }],
        },
      ],
    ],
    [
      "a merged copy",
      [{ title: "No service is suspended system-wide" }, { title: "Rural routes excepted" }],
    ],
  ])("widens a denial that %s may qualify", (_, records) => {
    const snapshot = interpretRecords(records.map((record) => ({ ...record, stopScoped: true })));

    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["network"]);
  });

  it("widens a stop notice when only a translation says all routes are suspended", () => {
    const snapshot = interpretRecords([
      {
        title: "Avis",
        stopScoped: true,
        sourceTranslations: [{ field: "description", text: "All routes suspended" }],
      },
    ]);

    expect(snapshot.alerts[0]?.scope).toBe("network");
  });

  const reachSchematic = makeStationSchematic(["Elm Street", "Oak Park"], "blue");
  const reach: Partial<InterpretSnapshotOptions> = {
    ...identifiedStops,
    schematic: reachSchematic,
    stationIndex: reachSchematic.stationIndex!.map((station) =>
      station.name === "Elm Street" ? { ...station, platformIds: ["912"] } : station,
    ),
  };

  it("keeps the closed stop's card and riders on a wider stop-ID notice", () => {
    const snapshot = interpretRecords(
      [{ title: "Stop #912 at Main Street closed. All routes suspended", routeIds: ["blue"] }],
      reach,
    );
    const rider = {
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName: "Elm Street" }],
      favouriteSurfaceRoutes: [],
    } as unknown as PushSubscriptionRecord;

    expect(snapshot.alerts[0]?.scope).toBe("line");
    expect(snapshot.alerts[0]?.targets?.map((target) => target.station?.stationName)).toEqual([
      "Elm Street",
    ]);
    expect(
      filterStationAlerts(snapshot.alerts, "elm-street" as SchematicStationId, "Elm Street", [
        "blue",
      ]),
    ).toHaveLength(1);
    expect(doesAlertMatchSubscription(snapshot.alerts[0]!, rider, "metro").matches).toBe(true);
  });

  it.each<[string, string, AgencyAlert["scope"]]>([
    ["a described span", "No buses between Elm Street and Oak Park", "segment"],
    ["an equipment subject", "Elm Street elevator closed", "station"],
  ])("bounds a wider stop-ID notice by %s, as without the pattern", (_, evidence, scope) => {
    const snapshot = interpretRecords(
      [{ title: `${evidence}. Stop #912 temporarily closed`, routeIds: ["blue"] }],
      reach,
    );

    expect(snapshot.alerts[0]).toMatchObject({
      scope,
      affectedStations: [{ stationName: "Elm Street" }],
    });
  });

  it.each<[Partial<GenericAlert>, string[]]>([
    [{ title: "Stop #912 at Main Street closed" }, ["912"]],
    [{ title: "Stop #912 at Main St. closed due to construction." }, ["912"]],
    [{ title: "No service at stop #912 at Main Street" }, ["912"]],
    [
      {
        title: "Transit Alert",
        description: "Stop #1234 (West Road) will be temporarily closed.\nUse Stop #5678 instead.",
      },
      ["1234"],
    ],
    [{ title: "Stop #1234 temporarily closed" }, ["1234"]],
    [{ title: "(1234) Stop Closure" }, ["1234"]],
    [{ title: "Oak Road before 9 Ave NW (1234) Stop Closure" }, ["1234"]],
    [{ title: "Stop closure", description: "(1234) Stop Closure\nUse stop #5 instead." }, ["1234"]],
    [{ title: "Stop #123456 has been closed" }, ["123456"]],
    [{ title: "Stops #123456 and #123457 have been temporarily relocated" }, ["123456", "123457"]],
  ])("keeps the identified stop-only notice %j at the station", (alert, stops) => {
    const snapshot = interpretRecords([{ ...alert, routeIds: ["blue"] }], identifiedStops);

    expect(snapshot.alerts[0]).toMatchObject({
      scope: "station",
      severity: "severe",
      affectedStations: stops.map((stationName) => ({ stationName })),
    });
    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("degraded");
  });

  it.each([
    [undefined, false],
    [true, false],
    [false, true],
    [false, undefined],
  ])(
    "lets a not-stop-scoped mark win an untimed notice merge (timed %s, untimed %s)",
    (timed, untimed) => {
      const notice = {
        title: "No service at Elm Street",
        description: "Crews are on site.",
        routeIds: ["blue"],
        affectedStations: ["Elm Street"],
      };
      const snapshot = interpretRecords(
        [
          { ...notice, id: "timed", endsAt: NOW + 1_000, stopScoped: timed },
          { ...notice, id: "web", startsAt: 0, stopScoped: untimed },
        ],
        { interpretation: { reconcileUntimedNotices: true } },
      );

      expect(snapshot.alerts.map((alert) => [alert.id, alert.scope])).toEqual([["timed", "line"]]);
      expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
    },
  );

  it.each([
    [true, undefined, undefined],
    [undefined, true, undefined],
    [true, true, true],
  ] as const)(
    "marks an untimed notice merge partial-source only when both copies are (timed %s, untimed %s)",
    (timed, untimed, expected) => {
      const notice = {
        title: "No service at Elm Street",
        description: "Crews are on site.",
        routeIds: ["blue"],
        affectedStations: ["Elm Street"],
      };
      const snapshot = interpretRecords(
        [
          { ...notice, id: "timed", endsAt: NOW + 1_000, partialSourceOnly: timed },
          { ...notice, id: "web", startsAt: 0, partialSourceOnly: untimed },
        ],
        { interpretation: { reconcileUntimedNotices: true } },
      );

      expect(snapshot.alerts.map((alert) => alert.partialSourceOnly)).toEqual([expected]);
    },
  );

  it.each([
    ["timed", "Use stop #5 instead", "Use stop #5 instead\nAll routes suspended"],
    ["untimed", "Use stop #5 instead\nAll routes suspended", "Use stop #5 instead"],
  ])(
    "keeps an untimed notice merge wide when only the %s copy is stop-only",
    (_, untimed, timed) => {
      const title = "Stop #1234 temporarily closed";
      const snapshot = interpretRecords(
        [
          { id: "timed", title, description: timed, endsAt: NOW + 1_000, routeIds: ["blue"] },
          { id: "web", title, description: untimed, startsAt: 0, routeIds: ["blue"] },
        ],
        {
          interpretation: { ...identifiedStops.interpretation, reconcileUntimedNotices: true },
        },
      );

      expect(snapshot.alerts.map((alert) => [alert.id, alert.scope])).toEqual([["timed", "line"]]);
      expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
    },
  );

  const spanEnds = ["Elm Street", "Oak Park"];
  const denied = { title: "No service", stopScoped: false, affectedStations: spanEnds };

  it.each<[string, Partial<GenericAlert>[]]>([
    ["its source", [denied]],
    ["a merged copy", [{ ...denied, stopScoped: undefined }, denied]],
  ])(
    "keeps two listed stations from bounding a notice %s marks as not stop scoped",
    (_, records) => {
      for (const [routeIds, scope] of [
        [undefined, "network"],
        [["blue"], "line"],
      ] as const) {
        const snapshot = interpretRecords(
          records.map((record) => ({ ...record, routeIds })),
          reach,
        );

        expect(snapshot.alerts).toHaveLength(1);
        expect(snapshot.alerts[0]).toMatchObject({
          scope,
          severity: "severe",
          fromStation: { stationName: "Elm Street" },
          toStation: { stationName: "Oak Park" },
        });
        expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
      }
    },
  );

  it("keeps a span the source publishes on a notice it marks as not stop scoped", () => {
    const snapshot = interpretRecords(
      [
        {
          title: "No service",
          stopScoped: false,
          fromStationId: "Elm Street",
          toStationId: "Oak Park",
          routeIds: ["blue"],
        },
      ],
      reach,
    );

    expect(snapshot.alerts[0]?.scope).toBe("segment");
    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("degraded");
  });

  const equipmentNotice = {
    title: "Elm Street elevator closed",
    description: "All routes suspended. Board at Oak Park station.",
    stopScoped: false,
  };
  const elmStreet = "elm-street" as SchematicStationId;

  it.each<[string, Partial<GenericAlert>[]]>([
    ["its source", [equipmentNotice]],
    ["a merged copy", [{ ...equipmentNotice, stopScoped: undefined }, equipmentNotice]],
  ])(
    "shows a wide equipment notice %s marks as not stop scoped on the named station's card",
    (_, records) => {
      for (const [routeIds, scope] of [
        [undefined, "network"],
        [["blue"], "line"],
      ] as const) {
        const snapshot = interpretRecords(
          records.map((record) => ({ ...record, routeIds })),
          reach,
        );
        const alert = snapshot.alerts[0]!;
        const cards = filterStationAlerts(snapshot.alerts, elmStreet, "Elm Street", ["blue"]);

        expect(snapshot.alerts).toHaveLength(1);
        expect(alert).toMatchObject({
          scope,
          severity: "severe",
          equipmentOutages: [{ location: "Elm Street" }],
        });
        expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
        expect(cards).toEqual([alert]);
        expect(getStationOverallStatus(cards, ["blue"], elmStreet, "Elm Street").text).toBe(
          "No Service",
        );
      }
    },
  );

  const allSuspended = { title: "All routes suspended", effect: "NO_SERVICE" };

  it("widens a segment that two listed stops alone bound", () => {
    const snapshot = interpretRecords([{ ...allSuspended, affectedStations: spanEnds }], reach);

    expect(snapshot.alerts[0]?.scope).toBe("network");
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["both published ends", { fromStationId: "Elm Street", toStationId: "Oak Park" }],
    ["a published start", { fromStationId: "Elm Street", affectedStations: spanEnds }],
    ["a published end", { toStationId: "Oak Park", affectedStations: spanEnds }],
    ["a span in its wording", { title: "All trains suspended between Elm Street and Oak Park" }],
  ])("keeps the segment of an all-routes notice with %s", (_, span) => {
    const snapshot = interpretRecords([{ ...allSuspended, ...span }], reach);

    expect(snapshot.alerts[0]?.scope).toBe("segment");
  });

  const elmStreetCard = (records: readonly Partial<GenericAlert>[]) => {
    const { alerts } = interpretRecords(records, reach);
    return filterStationAlerts(alerts, elmStreet, "Elm Street", ["blue"]);
  };

  it("reads no title station on a stop-scoped equipment notice that lists no stop", () => {
    const notice = { ...equipmentNotice, description: "Board at Oak Park station." };

    expect(elmStreetCard([{ ...notice, stopScoped: true, routeIds: ["blue"] }])).toEqual([]);
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["an affected station", { affectedStations: ["Oak Park"] }],
    ["a stop target", { targets: [{ stopId: "Oak Park" }] }],
    ["a span start", { fromStationId: "Oak Park" }],
    ["a span end", { toStationId: "Oak Park" }],
  ])("reads no title station on a denied equipment notice that lists %s", (_, listed) => {
    expect(elmStreetCard([{ ...equipmentNotice, ...listed, routeIds: ["blue"] }])).toEqual([]);
  });

  it("keeps the line overlay and prose riders of a denied equipment notice", () => {
    const snapshot = interpretRecords([{ ...equipmentNotice, routeIds: ["blue"] }], reach);
    const projection = deriveMapProjection(snapshot, buildMapModel(reachSchematic));
    const rider = {
      favouriteLines: [],
      favouriteStations: [{ agencyId: "metro", stationName: "Oak Park" }],
      favouriteSurfaceRoutes: [],
    } as unknown as PushSubscriptionRecord;

    expect(projection.statusOverlaySegments.map((segment) => segment.lineId)).toEqual(["blue"]);
    expect(projection.stationSeverities.get(elmStreet)).toBe("severe");
    expect(doesAlertMatchSubscription(snapshot.alerts[0]!, rider, "metro").matches).toBe(true);
  });

  it("does not bound a denied notice by the stations its equipment title names", () => {
    const snapshot = interpretRecords(
      [
        {
          title: "Elm Street and Oak Park elevators closed",
          description: "All routes suspended",
          stopScoped: false,
          routeIds: ["blue"],
        },
      ],
      reach,
    );

    expect(snapshot.alerts[0]?.scope).toBe("line");
    expect(snapshot.alerts[0]?.fromStation).toBeUndefined();
    expect(snapshot.alerts[0]?.copyStationScopes?.map(({ station }) => station.stationId)).toEqual([
      "elm-street",
      "oak-park",
    ]);
  });

  it.each<[boolean, [string, AgencyAlert["scope"]][]]>([
    [
      false,
      [
        ["text", "line"],
        ["elm", "station"],
        ["oak", "line"],
      ],
    ],
    [true, [["text", "line"]]],
  ])(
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

  it("caps a route-attributed stop closure at degraded line status, even under an agency rule", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "closure",
          title: "No Service at stop #1234",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["blue"],
        },
      ]),
      {
        agencyId: "metro",
        now: NOW,
        lineIds: ["blue"],
        rules: [
          {
            priority: 200,
            match: { titleIncludes: ["no service"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    );

    expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("degraded");
  });

  it("leaves unstructured operator prose informational and preserves lifecycle", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "fr-1",
          title: "Détour prévu ce week-end",
          description: "Travaux sur la ligne",
          startsAt: NOW - 60_000,
          endsAt: NOW + 120_000,
          updatedAt: NOW,
          routeIds: ["Viva Blue"],
        },
      ]),
      {
        agencyId: "metro",
        now: NOW,
        lineIds: ["blue"],
        routeLineMap: { "Viva Blue": "blue" },
      },
    );

    expect(snapshot).toMatchObject({ agencyId: "metro", freshness: "live" });
    expect(snapshot.alerts[0]).toMatchObject({
      kind: "information",
      severity: "normal",
      lifecycle: "active",
      affectedRouteIds: ["Viva Blue"],
      affectedLineIds: ["blue"],
    });
  });

  // A suffixed family drawn as one line needs EVERY branch in the map. An unmapped
  // sibling is not a declared line id either, so it attributes to nothing and fails
  // silently: the half-written map looks healthy while that route's alerts go
  // unattributed and the line keeps showing normal.
  it.each([
    ["12A", "12"],
    ["12B", "12"],
    ["12C", undefined],
  ] as const)(
    "folds suffixed route %s onto its parent line, or attributes nothing when unmapped",
    (routeId, lineId) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: `family-${routeId}`,
            title: "Route change",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "DETOUR",
            routeIds: [routeId],
          },
        ]),
        {
          agencyId: "test",
          now: NOW,
          lineIds: ["12"],
          routeLineMap: { "12A": "12", "12B": "12" },
        },
      );

      expect(snapshot.alerts[0]?.affectedRouteIds).toEqual([routeId]);
      expect(snapshot.alerts[0]?.affectedLineIds).toEqual(lineId ? [lineId] : undefined);
    },
  );

  it("uses the highest-priority matching manifest rule without agency code", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "priority-rule",
          title: "Service interruption at the terminal",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["blue"],
        },
      ]),
      {
        agencyId: "metro",
        now: NOW,
        lineIds: ["blue"],
        rules: [
          {
            priority: 10,
            match: { textIncludes: ["service interruption"] },
            result: { kind: "delay", severity: "degraded" },
          },
          {
            priority: 20,
            match: { textIncludes: ["service interruption"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind: "suspension", severity: "severe" });
  });

  it.each([
    {
      title: "Platform relocation",
      description: "No service last month; alternate stops now serve all trips.",
      category: "Detours",
      severity: "normal",
    },
    {
      title: "Route 42 service suspended",
      description: "No trains between Campus and West.",
      category: "General Message",
      severity: "severe",
    },
    {
      title: "Emergency detour: Route 42",
      description: "No service between Campus and West.",
      category: "Detours",
      severity: "severe",
    },
    {
      title: "Emergency detour: Route 42",
      description: "Buses use parallel streets.",
      category: "Detours",
      severity: "degraded",
    },
  ])(
    "limits operational rules to current headline semantics: $title / $severity",
    ({ title, description, category, severity }) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "notice",
            title,
            description,
            routeIds: ["42"],
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            sourceFields: { rssCategory: category },
          },
        ]),
        {
          agencyId: "sample",
          now: NOW,
          lineIds: ["42"],
          rules: [
            {
              priority: 375,
              match: { titleIncludes: ["emergency detour"], textIncludes: ["no service"] },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 375,
              match: { titleIncludes: ["service suspended"] },
              result: { kind: "suspension", severity: "severe" },
            },
            {
              priority: 350,
              match: { titleIncludes: ["emergency detour"] },
              result: { kind: "delay", severity: "degraded" },
            },
            {
              priority: 200,
              match: { sourceField: "rssCategory", sourceValue: "Detours" },
              result: { kind: "information", severity: "normal" },
            },
          ],
        },
      );
      expect(snapshot.alerts[0]!.severity).toBe(severity);
      expect(deriveLineStatuses(snapshot.alerts, ["42"])["42"]!.severity).toBe(severity);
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

  it.each([
    [NOW - 59_000, "live"],
    [NOW - 60_000, "live"],
    [NOW - 180_000, "live"],
    [0, "unavailable"],
  ] as const)(
    "uses successful receipt freshness despite feed header age",
    (timestamp, freshness) => {
      const snapshot = interpretSnapshot(feed([], timestamp), { agencyId: "regional", now: NOW });
      expect(snapshot.freshness).toBe(freshness);
      expect(snapshot.sourceUpdatedAt).toBe(timestamp);
    },
  );

  it("marks a partially failed feed set stale even when one source was received", () => {
    const snapshot = interpretSnapshot(feed([], NOW - 180_000), {
      agencyId: "regional",
      now: NOW,
      feedIsStale: true,
    });

    expect(snapshot.freshness).toBe("stale");
  });

  describe("manifest-driven route interpretation", () => {
    it("canonicalizes versioned route IDs in both alert scope and stop targets", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "versioned",
            title: "Stop closure",
            startsAt: NOW - 1000,
            updatedAt: NOW,
            routeIds: ["version-7", "unknown"],
            targets: [{ routeId: "version-7", stopId: "platform" }],
          },
        ]),
        {
          agencyId: "sample",
          now: NOW,
          manifest: {
            alertInterpretation: {
              lineIds: ["R"],
              routeIdNormalization: { aliases: { "version-7": "R" } },
            },
          },
        },
      );
      expect(snapshot.alerts[0]).toMatchObject({
        affectedRouteIds: ["R", "unknown"],
        affectedLineIds: ["R"],
        targets: [{ routeId: "R", station: { stationName: "platform" } }],
      });
    });
    const ttcNormalization = {
      stripPrefix: "line",
      extractPattern: "\\b([12456])\\b",
    } as const;
    const ruleManifest = {
      alertInterpretation: {
        lineIds: ["1", "2", "4", "5", "6"],
        rules: [
          {
            priority: 100,
            match: { textIncludes: ["reduced speed zone", "slower than usual"] },
            result: { kind: "slow-service", severity: "degraded" },
          },
        ],
        routeIdNormalization: { ...ttcNormalization },
      },
    } as const;

    it("normalizes raw decoder route ids through the manifest rule", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-1",
            title: "Delay on Line 1",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "SIGNIFICANT_DELAYS",
            routeIds: ["Line 1", "97"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0]).toMatchObject({
        affectedRouteIds: ["1", "97"],
        affectedLineIds: ["1"],
      });
    });

    it("passes route ids through untouched without a normalization rule", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-2",
            title: "Delay on Line 1",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "SIGNIFICANT_DELAYS",
            routeIds: ["Line 1", "97"],
          },
        ]),
        { agencyId: "sample", now: NOW },
      );

      expect(snapshot.alerts[0]).toMatchObject({ affectedRouteIds: ["Line 1", "97"] });
    });

    it("preserves route-stop target pairs while normalizing their route ids", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "target-pairs",
            title: "Station disruption",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "NO_SERVICE",
            routeIds: ["Line 1", "97"],
            targets: [{ routeId: "Line 1", stopId: "opaque-stop-a" }, { routeId: "97" }],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0]).toMatchObject({
        affectedRouteIds: ["1", "97"],
        affectedLineIds: ["1"],
        targets: [{ routeId: "1", station: { stationName: "opaque-stop-a" } }, { routeId: "97" }],
        scope: "station",
      });
      expect(deriveLineStatuses(snapshot.alerts, ["1"])["1"]?.severity).toBe("degraded");
    });

    it("prefers a per-call normalization override over the manifest rule", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-3",
            title: "Delay on Line 1",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "SIGNIFICANT_DELAYS",
            routeIds: ["Line 1"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest, routeIdNormalization: {} },
      );

      expect(snapshot.alerts[0]).toMatchObject({ affectedRouteIds: ["Line 1"] });
    });

    it("infers line and span fallbacks from normalized routes and stops", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-4",
            title: "No service",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "NO_SERVICE",
            routeIds: ["Line 5"],
            affectedStations: ["station-a", "station-b"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0]).toMatchObject({
        affectedRouteIds: ["5"],
        affectedLineIds: ["5"],
        fromStation: { stationName: "station-a" },
        toStation: { stationName: "station-b" },
      });
    });

    it("does not infer a continuous line span when more than two stops are affected", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "multi-stop",
            title: "Construction",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["Line 5"],
            affectedStations: ["stop-1", "stop-2", "stop-3"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0].fromStation).toBeUndefined();
      expect(snapshot.alerts[0].toStation).toBeUndefined();
    });

    it("classifies detour advisories as delay even when mentioning road closures or cancelled stops", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "detour-alert",
            title: "Transit Alert",
            description:
              "Princess Street closed between Division and Concession. Route 4 to detour via Brock. No service to stops A and B.",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["4"],
          },
        ]),
        {
          agencyId: "local",
          now: NOW,
          lineIds: ["4"],
          rules: [
            {
              priority: 100,
              match: { textIncludes: ["detour"] },
              result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
            },
          ],
        },
      );

      expect(snapshot.alerts[0].kind).toBe("delay");
      expect(snapshot.alerts[0].severity).toBe("degraded");
    });

    it("classifies an alert as degraded when only a subset of platforms at a station are closed", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "bay-closure",
            title: "Transit Alert",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "NO_SERVICE",
            routeIds: ["2"],
            affectedStations: ["bay-1"],
          },
        ]),
        {
          agencyId: "local",
          now: NOW,
          lineIds: ["2"],
          stationIndex: [
            {
              id: "bus-terminal",
              schematicId: "bus-terminal",
              name: "Bus Terminal",
              lat: 44.25,
              lon: -76.5,
              lines: ["2"],
              platformIds: ["bay-1", "bay-2"],
            },
          ],
        },
      );

      expect(snapshot.alerts[0].kind).toBe("delay");
      expect(snapshot.alerts[0].severity).toBe("degraded");
    });

    it("keeps explicit feed line and span values over inference", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-5",
            title: "No service",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "NO_SERVICE",
            lineId: "2",
            routeIds: ["Line 5"],
            fromStationId: "station-x",
            affectedStations: ["station-a", "station-b"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0]).toMatchObject({
        affectedLineIds: expect.arrayContaining(["2"]),
        fromStation: { stationName: "station-x" },
      });
    });

    it("derives equipment outages from alert text with default keywords", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-6",
            title: "Elevator outage at Union",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["1"],
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: ruleManifest },
      );

      expect(snapshot.alerts[0]?.equipmentOutages).toEqual([
        expect.objectContaining({ id: "raw-6", type: "elevator" }),
      ]);
    });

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

    it("does not classify ordinary French stairs as an escalator outage", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "ordinary-stairs",
            title: "Escalier fermé",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
      );

      expect(snapshot.alerts[0]?.equipmentOutages).toBeUndefined();
    });

    it("preserves accented equipment identifiers and does not consume descriptive words", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "french-escalator-id",
            title: "Escalier mécanique É2 fermé",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
          {
            id: "french-escalator-descriptive",
            title: "Escalier mécanique hors service à la station",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
      );

      expect(snapshot.alerts[0]?.equipmentOutages?.[0]).toMatchObject({
        type: "escalator",
        equipment: "Escalier mécanique É2",
        rawText: "Escalier mécanique É2 fermé ",
      });
      expect(snapshot.alerts[1]?.equipmentOutages?.[0]).toMatchObject({
        type: "escalator",
        equipment: "Escalier mécanique",
        rawText: "Escalier mécanique hors service à la station ",
      });
    });

    it.each([
      ["Escalator B2 out of service at Union", "Escalator B2", "escalator"],
      ["Elevator out of service at Union", "Elevator", "elevator"],
      ["Escalator unavailable at Union", "Escalator", "escalator"],
    ])("extracts the equipment name from %s without its status", (title, equipment, type) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "english-escalator",
            title,
            startsAt: NOW - 1_000,
            updatedAt: NOW,
          },
        ]),
        { agencyId: "sample", now: NOW, manifest: defaultManifest as unknown as AgencyManifest },
      );

      expect(snapshot.alerts[0]?.equipmentOutages?.[0]).toMatchObject({
        type,
        equipment,
        rawText: `${title} `,
      });
    });

    it("derives equipment outages from manifest equipment keywords", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-7",
            title: "Lift outage at Union",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["R1"],
          },
        ]),
        {
          agencyId: "regional",
          now: NOW,
          manifest: {
            alertInterpretation: { equipmentKeywords: { lift: ["lift"] } },
          },
        },
      );

      expect(snapshot.alerts[0]?.equipmentOutages).toEqual([
        expect.objectContaining({ id: "raw-7", type: "other", equipment: "Lift outage" }),
      ]);
    });

    it("derives no outage when manifest keywords do not match", () => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "raw-8",
            title: "Elevator outage at Union",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            routeIds: ["R1"],
          },
        ]),
        {
          agencyId: "regional",
          now: NOW,
          manifest: {
            alertInterpretation: { equipmentKeywords: { lift: ["lift"] } },
          },
        },
      );

      expect(snapshot.alerts[0]?.equipmentOutages).toBeUndefined();
    });
  });

  it("derives ranked line status while leaving systemwide alerts unattributed", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "line-1",
          title: "Delay",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "SIGNIFICANT_DELAYS",
          routeIds: ["1"],
        },
        {
          id: "systemwide",
          title: "Information",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["1", "2"] },
    );

    const statuses = deriveLineStatuses(snapshot.alerts, ["1", "2"]);
    expect(statuses["1"]).toMatchObject({ lineId: "1", severity: "degraded" });
    expect(statuses["2"]).toMatchObject({ lineId: "2", severity: "normal", alerts: [] });
  });

  it("canonicalizes GTFS station ids before downstream station filtering and map projection", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "union-closure",
          title: "No service at Union",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["1"],
          fromStationId: "feed-hub",
          affectedStations: ["feed-hub"],
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        manifest: { alertInterpretation: { lineIds: ["1"] } },
        stationIndex: metroSchematic.stationIndex,
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      fromStation: { stationId: "hub", stationName: "Hub" },
      affectedStations: [{ stationId: "hub", stationName: "Hub" }],
    });
  });

  it("resolves aliases to schematic identity while preserving unknown names without guessing", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "alias-and-unknown",
          title: "No service",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          fromStationId: "old-campus",
          toStationId: "Future Station",
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        schematic: metroSchematic as unknown as Schematic,
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      fromStation: { stationId: "campus", stationName: "Campus" },
      toStation: { stationName: "Future Station" },
    });
  });

  it.each([
    { from: "North Campus", to: "South", fromId: "north-campus", toId: "south" },
    { from: "South", to: "Campus North", fromId: "south", toId: "campus-north" },
  ])("preserves complete station names in $from to $to spans", ({ from, to, fromId, toId }) => {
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
      fromStation: { stationId: fromId, stationName: from },
      toStation: { stationId: toId, stationName: to },
    });
  });

  it("retains bounded and ambiguous station spans across a batch of alerts", () => {
    const schematic = makeStationSchematic(["Campus", "South", "Central East", "Central West"]);
    const snapshot = interpretSnapshot(
      feed(
        [
          "No service between Old Campus and South",
          "Delay between Central and South",
          "Closure between Unlisted and South",
        ].map((title, index) => ({ id: `span-${index}`, title, startsAt: NOW, updatedAt: NOW })),
      ),
      {
        agencyId: "sample",
        now: NOW,
        schematic: {
          ...schematic,
          stationAliases: { "Old Campus": "campus" },
          stations: schematic.stations.map((station) => ({
            ...station,
            name: station.name.startsWith("Central") ? "Central" : station.name,
          })),
        },
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      fromStation: { stationId: "campus", stationName: "Campus" },
      toStation: { stationId: "south", stationName: "South" },
    });
    expect(snapshot.alerts[1]).toMatchObject({
      fromStation: { stationName: "Central" },
      toStation: { stationId: "south", stationName: "South" },
    });
    expect(snapshot.alerts[1]?.fromStation?.stationId).toBeUndefined();
    expect(snapshot.alerts[2]?.fromStation).toBeUndefined();
    expect(snapshot.alerts[2]?.toStation).toBeUndefined();
  });

  it("does not infer a subway line from digits embedded in a surface route id", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "streetcar-506",
          title: "506 detour",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          routeIds: ["506"],
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["1", "2", "4", "5", "6"] },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      affectedRouteIds: ["506"],
      affectedLineIds: undefined,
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
    ["There will be no train service tonight", "REDUCED_SERVICE", "upcoming", "normal"],
    ["There will be no train service tonight", "NO_SERVICE", "suspension", "severe"],
    ["Trains are running at reduced speed", "REDUCED_SERVICE", "slow-service", "degraded"],
  ] as const)(
    "applies an advance-notice rule only to its declared wording and effect: %s / %s",
    (title, effect, kind, severity) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: "closure-notice",
            title,
            effect,
            routeIds: ["R1"],
            // The notice's publication window includes the present, even when
            // its text describes work that will happen later.
            startsAt: NOW - 60_000,
            updatedAt: NOW,
          },
        ]),
        {
          agencyId: "sample",
          now: NOW,
          lineIds: ["R1"],
          rules: [
            {
              match: {
                effects: ["REDUCED_SERVICE"],
                titleIncludes: ["there will be no train service"],
              },
              result: { kind: "upcoming", severity: "normal" },
            },
          ],
        },
      );

      expect(snapshot.alerts[0]).toMatchObject({ kind, severity });
      expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe(severity);
      expect(toUpcomingClosures(snapshot.alerts)).toHaveLength(kind === "upcoming" ? 1 : 0);
      expect(toServiceAlerts(snapshot.alerts)).toHaveLength(kind === "upcoming" ? 0 : 1);
    },
  );

  it("uses declared reduced-speed semantics instead of the broad delay effect", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "ttc-rsz",
          title: "Subway trains will move slower than usual between stations",
          category: "Reduced Speed Zone",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "SIGNIFICANT_DELAYS",
          routeIds: ["1"],
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        lineIds: ["1"],
        rules: [
          {
            priority: 100,
            match: { textIncludes: ["reduced speed zone"] },
            result: { kind: "slow-service", severity: "degraded" },
          },
        ],
      },
    );

    expect(snapshot.alerts[0]).toMatchObject({ kind: "slow-service", severity: "degraded" });
  });

  it("classifies the Campus pedestrian-bridge closure as an active station accessibility warning", () => {
    const snapshot = interpretFixtureAlert([
      {
        id: "go-campus-bridge",
        title: "Campus - Pedestrian Bridge South of Campus - Construction",
        description:
          "Until further notice, the pedestrian bridge over Main Street will be closed for repairs. Customers wishing to access to the path to the Campus, will have to cross the street at West Street and Main Street and proceed to the north stairway on Main Street. This will add an additional 10 minutes to your commute.",
        startsAt: NOW - 1_000,
        updatedAt: NOW,
        effect: "NO_SERVICE",
        routeIds: ["R1"],
        affectedStations: ["feed-campus"],
      },
    ]);

    expect(snapshot).toMatchObject({
      agencyId: "regional",
      freshness: "live",
      alerts: [
        {
          id: "go-campus-bridge",
          kind: "accessibility",
          severity: "normal",
          lifecycle: "active",
          affectedLineIds: ["R1"],
          affectedRouteIds: ["R1"],
          affectedStations: [{ stationId: "campus", stationName: "Campus" }],
          title: "Campus - Pedestrian Bridge South of Campus - Construction",
        },
      ],
    });
    expect(snapshot.alerts[0]?.description).toContain("pedestrian bridge over Main Street");

    const projection = deriveMapProjection(snapshot, buildMapModel(railSchematic));
    expect(projection.stationAccessibilityOutages.has("campus")).toBe(true);
    expect(projection.stationSeverities.has("campus")).toBe(false);
    expect(projection.statusOverlaySegments).toEqual([]);

    const serviceAlert = toServiceAlerts(snapshot.alerts, railSchematic)[0];
    expect(serviceAlert).toMatchObject({
      kind: "accessibility",
      lineId: undefined,
      scope: "station",
    });
  });

  it.each(["pedestrian bridge", "station access", "access route", "stairway"] as const)(
    "uses explicit facility-access vocabulary for %s closures",
    (phrase) => {
      const snapshot = interpretFixtureAlert([
        {
          id: `go-${phrase.replaceAll(" ", "-")}`,
          title: `Campus - ${phrase} closure`,
          description: "Customers have a temporary alternative route.",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "NO_SERVICE",
          routeIds: ["R1"],
          affectedStations: ["feed-campus"],
        },
      ]);

      expect(snapshot.alerts[0]).toMatchObject({
        kind: "accessibility",
        severity: "normal",
        lifecycle: "active",
        affectedStations: [{ stationId: "campus" }],
      });
    },
  );

  it("keeps an unrelated NO_SERVICE alert as a severe suspension", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "go-signal-failure",
          title: "Rail line service suspended",
          description: "Trains are not running because of a signal failure.",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          effect: "NO_SERVICE",
          routeIds: ["R1"],
        },
      ]),
      { agencyId: "regional", now: NOW, manifest: railManifest as unknown as AgencyManifest },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      kind: "suspension",
      severity: "severe",
      lifecycle: "active",
      affectedLineIds: ["R1"],
    });
  });

  it.each([
    [
      "generic station construction delay",
      "regional",
      railManifest as unknown as AgencyManifest,
      "Station construction delay",
      "Construction work is causing delays near the station.",
      "SIGNIFICANT_DELAYS",
      "delay",
      "degraded",
    ],
    [
      "same closure under another agency",
      "sample",
      undefined,
      "Campus - Pedestrian Bridge South of Campus - Construction",
      "Until further notice, the pedestrian bridge over Main Street will be closed for repairs.",
      "NO_SERVICE",
      "suspension",
      "severe",
    ],
  ] as const)(
    "does not broaden facility-access semantics at the %s boundary",
    (_caseName, agencyId, manifest, title, description, effect, kind, severity) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: `${agencyId}-boundary`,
            title,
            description,
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect,
            routeIds: agencyId === "regional" ? ["R1"] : ["1"],
          },
        ]),
        {
          agencyId,
          now: NOW,
          manifest,
          lineIds: agencyId === "regional" ? undefined : ["1"],
        },
      );

      expect(snapshot.alerts[0]).toMatchObject({ kind, severity });
    },
  );

  it.each([
    ["12/25: No Service on Christmas Day", "December 25th", "2026-12-25", "upcoming"],
    ["1/1/27: No Service on New Years Day", "January 1st , 2027", "2027-01-01", "upcoming"],
    ["11/26: No Service on Thanksgiving Day", "November 26", "2026-11-26", "expired"],
    ["12/25: No Service on Christmas Day", "December 26th", undefined, "active"],
    ["12/25: Route 1 detour", "December 25th", undefined, "active"],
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
    [
      "Service ending early on Christmas Eve",
      "Service ends at 8:50 p.m. on Thursday, December 24th.",
      true,
    ],
    [
      "Holiday Closure",
      "Closed for Christmas Eve, Thursday, December 24. Regular service will resume on December 26.",
      true,
    ],
    ["Holiday closures", "No service December 24, December 25 and January 1.", false],
    ["Holiday closures", "No service December 24 and 25.", false],
    ["Holiday closures", "No service December 24-26.", false],
    ["Holiday closures", "No service December 24 & Christmas Day.", false],
    ["Holiday Service Changes", "No evening service from December 24 through January 2.", false],
    ["Holiday Detour Downtown", "Starting December 24, routes detour until further notice.", false],
    ["Holiday Closure", "Closed December 24. Regular service will resume on January 4.", false],
    ["Holiday Closure", "Closed December 24 and Friday.", false],
    ["Holiday Closure", "Closed the week of December 24.", false],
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

  it.each([
    "Oct. 17-18: Regional line service adjustments",
    "October 17-18, 2026: Regional line service adjustments",
    "17-18 oct. : Ajustements du service régional",
    "Ce week-end, le service sera ajusté.",
    "This weekend, service will be adjusted due to planned construction.",
  ])("keeps a published advance notice out of current severe status: %s", (title) => {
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
  });

  it.each([
    ["2026-10-17T00:00:00-04:00", "active", "severe"],
    ["2026-10-18T23:59:59-04:00", "active", "severe"],
    ["2026-10-19T00:00:00-04:00", "expired", "severe"],
  ] as const)("uses the title impact window at %s", (time, lifecycle, severity) => {
    const now = Date.parse(time);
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
    expect(snapshot.alerts[0]).toMatchObject({ lifecycle, severity });
    expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"]?.severity).toBe(
      lifecycle === "active" ? "severe" : "normal",
    );
  });

  it.each([
    ["Oct. 17-18: Service adjustments", undefined],
    ["Service suspended", "America/Toronto"],
    ["Oct. 32-33: Service adjustments", "America/Toronto"],
    ["Service suspended, repairs expected Oct. 17-18", "America/Toronto"],
  ])(
    "preserves feed timing without an opted-in valid title date: %s",
    (title, titleDateTimezone) => {
      const now = Date.parse("2026-10-16T12:00:00-04:00");
      const snapshot = interpretSnapshot(
        feed(
          [
            {
              id: "current-suspension",
              title,
              effect: "NO_SERVICE",
              startsAt: now - 60_000,
              updatedAt: now,
            },
          ],
          now,
        ),
        { agencyId: "sample", now, interpretation: { titleDateTimezone } },
      );
      expect(snapshot.alerts[0]).toMatchObject({
        lifecycle: "active",
        severity: "severe",
        startsAt: now - 60_000,
      });
    },
  );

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
    ["2026-12-15T12:00:00-05:00", "upcoming", "normal"],
    ["2026-12-24T23:59:59-05:00", "upcoming", "normal"],
    ["2026-12-25T00:00:00-05:00", "active", "severe"],
    ["2026-12-25T23:54:59-05:00", "active", "severe"],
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
    [
      "a second date in the sentence",
      { description: "There will be no service on 12/25/26 and 1/1/27." },
    ],
    [
      "a second dated sentence",
      { description: `${holidayText} There will be no service on New Year's Day, 1/1/27.` },
    ],
    ["a range", { description: "There will be no service on 12/19/26 through 12/25/26." }],
    ["another loss", { description: `${holidayText} Route 9 is suspended.` }],
    ["another denial of service", { description: `${holidayText} Buses will not run today.` }],
    ["a loss in the title", { title: "All service suspended" }],
    ["an impossible date", { description: "There will be no service on 2/31/26." }],
    ["a day outside the feed period", { description: "There will be no service on 11/26/26." }],
    ["a published effect", { effect: "NO_SERVICE" }],
  ])("keeps feed timing for a no-service notice with %s", (_case, alert) => {
    const snapshot = interpretHoliday("2026-12-15T12:00:00-05:00", alert);
    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "active",
      severity: "severe",
      startsAt: Date.parse("2026-12-10T01:00:00-05:00"),
    });
  });

  it("keeps feed timing for a dated no-service notice without the opt-in", () => {
    const now = "2026-12-15T12:00:00-05:00";
    expect(interpretHoliday(now, {}, "").alerts[0]).toMatchObject({
      lifecycle: "active",
      severity: "severe",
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

  it("merges two same-id notices that have no start time", () => {
    const snapshot = interpretTitleDated([
      undated({ id: "shared", title: "Route 1 service suspended", routeIds: ["1"] }),
      undated({ id: "shared", title: "Route 2 detour", routeIds: ["2"] }),
      {
        id: "other",
        title: "Route 3 detour",
        routeIds: ["3"],
        startsAt: NOW - 1_000,
        updatedAt: NOW,
      },
    ]);

    expect(snapshot.alerts).toMatchObject([
      {
        id: "shared",
        lifecycle: "active",
        severity: "severe",
        startsAt: 0,
        affectedRouteIds: ["1", "2"],
      },
      { id: "other", affectedRouteIds: ["3"] },
    ]);
    expect(() => Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(snapshot)).not.toThrow();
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

  it("keeps same-content advisories with disjoint windows separate", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "weekend-1",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW - 10_000,
          endsAt: NOW - 5_000,
          updatedAt: NOW,
        },
        {
          id: "weekend-2",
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
    expect(snapshot.alerts.map((alert) => alert.lifecycle)).toEqual(["expired", "upcoming"]);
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

  it("merges an open-ended window while retaining any preceding gap", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "closure-a",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW - 10_000,
          endsAt: NOW - 5_000,
          updatedAt: NOW,
        },
        {
          id: "closure-b",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: NOW + 5_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW, lineIds: ["R7"] },
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "upcoming",
      activePeriods: [{ startsAt: NOW - 10_000, endsAt: NOW - 5_000 }, { startsAt: NOW + 5_000 }],
      endsAt: undefined,
    });
  });

  it("keeps gaps in a multi-range alert inactive", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "recurring-closure",
          title: "Track closure",
          routeIds: ["R7"],
          startsAt: 1_000,
          endsAt: 9_500,
          activePeriods: [
            { startsAt: 1_000, endsAt: 2_000 },
            { startsAt: 9_000, endsAt: 9_500 },
          ],
          impactPeriods: [{ startsAt: 1_500, endsAt: 2_000 }],
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: 5_000, lineIds: ["R7"] },
    );

    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "upcoming",
      activePeriods: [
        { startsAt: 1_000, endsAt: 2_000 },
        { startsAt: 9_000, endsAt: 9_500 },
      ],
      impactPeriods: [{ startsAt: 1_500, endsAt: 2_000 }],
    });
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

  it("uses feed presence when an alert has impact time without display time", () => {
    const snapshot = interpretFixtureAlert(
      [
        {
          id: "impact-only",
          title: "Track closure",
          startsAt: NOW,
          updatedAt: NOW,
          routeIds: ["R1"],
          impactPeriods: [{ startsAt: NOW + 1_000, endsAt: NOW + 2_000 }],
        },
      ],
      NOW + 3_000,
    );

    expect(snapshot.alerts[0]).toMatchObject({
      lifecycle: "active",
      impactPeriods: [{ startsAt: NOW + 1_000, endsAt: NOW + 2_000 }],
    });
  });

  it("merges cross-feed copies with different ids when one has opaque station ids", () => {
    const title = "Line 5: No service between North and South";
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "gtfs-75064",
          title: "No service between North and South",
          description: "Service disruption reported by GTFS-RT",
          cause: "ACCIDENT",
          lineId: "5",
          routeIds: ["5"],
          fromStationId: "feed-north",
          toStationId: "feed-south",
          affectedStations: ["feed-south", "feed-middle", "feed-north"],
          effect: "NO_SERVICE",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
        {
          id: "json-75064",
          title,
          lineId: "5",
          routeIds: ["5"],
          fromStationId: "North",
          toStationId: "South",
          affectedStations: ["South", "Middle", "North"],
          effect: "NO_SERVICE",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        lineIds: ["1", "2", "4", "5", "6"],
        interpretation: { stripLinePrefixFromTitle: true },
        stationIndex: metroSchematic.stationIndex,
      },
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]).toMatchObject({
      fromStation: { stationId: "north", stationName: "North" },
      toStation: { stationId: "south", stationName: "South" },
      affectedStations: [
        { stationId: "south", stationName: "South" },
        { stationId: "middle", stationName: "Middle" },
        { stationId: "north", stationName: "North" },
      ],
    });
  });

  it.each([
    ["a placeholder", "Transit Alert"],
    ["a publisher category", "Information"],
  ])("keeps distinct advisories that share %s title and route", (_kind, title) => {
    const placeholder = (id: string, description: string | undefined, startsAt = NOW - 1_000) => ({
      id,
      title,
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

  it("still merges a placeholder-titled text alert with its description-less twin", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "text",
          title: "Transit Alert",
          description: "Detour on Main Street.",
          routeIds: ["101"],
          effect: "NO_SERVICE",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
        {
          id: "stops",
          title: "Transit Alert",
          routeIds: ["101"],
          targets: [{ routeId: "101", stopId: "2400" }],
          effect: "NO_SERVICE",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      { agencyId: "sample", now: NOW },
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]?.description).toBe("Detour on Main Street.");
  });

  it("retains translated safety evidence when cross-feed copies are merged", () => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "english-copy",
          title: "Transit Alert",
          routeIds: ["5"],
          effect: undefined,
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
        {
          id: "french-copy",
          title: "Line 5: Transit Alert",
          routeIds: ["5"],
          sourceTranslations: [{ field: "title", text: "Aucun service", language: "fr" }],
          effect: undefined,
          startsAt: NOW - 1_000,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        interpretation: { stripLinePrefixFromTitle: true },
      },
    );

    expect(snapshot.alerts).toHaveLength(1);
    expect(snapshot.alerts[0]).toMatchObject({ kind: "suspension", severity: "severe" });
  });

  it("keeps same-name stations with distinct schematic IDs as separate alerts", () => {
    const stationIndex = [
      {
        id: "feed-east",
        schematicId: "central-east",
        name: "Central",
        lat: 43,
        lon: -79,
        lines: ["1"],
        platformIds: [],
      },
      {
        id: "feed-west",
        schematicId: "central-west",
        name: "Central",
        lat: 43.1,
        lon: -79.1,
        lines: ["1"],
        platformIds: [],
      },
    ];
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "central-east-alert",
          title: "Central disruption",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          affectedStations: ["feed-east"],
        },
        {
          id: "central-west-alert",
          title: "Central disruption",
          startsAt: NOW - 1_000,
          updatedAt: NOW,
          affectedStations: ["feed-west"],
        },
      ]),
      { agencyId: "test", now: NOW, stationIndex },
    );

    expect(snapshot.alerts).toHaveLength(2);
    expect(snapshot.alerts.map((alert) => alert.affectedStations?.[0]?.stationId)).toEqual([
      "central-east",
      "central-west",
    ]);
  });

  it.each([
    ["sample", ["1", "2", "4", "5", "6"]],
    ["regional", ["R1", "MI", "KI", "BR", "R1", "ST", "LE", "UP"]],
    ["metro", ["blue", "purple", "orange", "yellow"]],
    ["local", undefined],
    ["via-rail", undefined],
  ] as const)(
    "keeps the interpreted snapshot wire shape consistent for %s",
    (agencyId, lineIds) => {
      const snapshot = interpretSnapshot(
        feed([
          {
            id: `${agencyId}-alert`,
            title: "Service suspended",
            startsAt: NOW - 1_000,
            updatedAt: NOW,
            effect: "NO_SERVICE",
            routeIds: [lineIds?.[0] ?? "route-1"],
          },
        ]),
        { agencyId, now: NOW, lineIds },
      );

      expect(snapshot).toMatchObject({
        agencyId,
        generatedAt: NOW,
        freshness: "live",
        alerts: [{ kind: "suspension", severity: "severe", lifecycle: "active" }],
      });
    },
  );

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

    it("folds attributed alerts onto their line by severity rank, defaulting to normal", () => {
      const statuses = deriveLineStatuses(
        [sampleAlert("a", "degraded", ["2"]), sampleAlert("b", "severe", ["2"])],
        LINE_IDS,
      );

      expect(statuses["2"].severity).toBe("severe");
      expect(statuses["2"].alerts.map((alert) => alert.id)).toEqual(["a", "b"]);
      expect(statuses["1"]).toEqual({ lineId: "1", severity: "normal", alerts: [] });
    });

    it("attaches multi-line alerts to every attributed line", () => {
      const statuses = deriveLineStatuses(
        [sampleAlert("syswide", "degraded", ["1", "2"])],
        LINE_IDS,
      );

      expect(statuses["1"].alerts.map((alert) => alert.id)).toEqual(["syswide"]);
      expect(statuses["2"].alerts.map((alert) => alert.id)).toEqual(["syswide"]);
    });

    it("attaches no line to an alert below network scope that names none", () => {
      const statuses = deriveLineStatuses(
        [
          { ...sampleAlert("vague", "severe"), scope: "route" },
          { ...sampleAlert("empty", "severe", []), scope: "station" },
        ],
        LINE_IDS,
      );

      for (const lineId of LINE_IDS) {
        expect(statuses[lineId]).toEqual({ lineId, severity: "normal", alerts: [] });
      }
    });

    it("ignores attribution to lines outside declared schematic ids", () => {
      const statuses = deriveLineStatuses([sampleAlert("ghost", "degraded", ["9"])], LINE_IDS);

      expect(statuses["1"].alerts).toEqual([]);
      expect(statuses["2"].alerts).toEqual([]);
    });

    it("derives nothing for agencies without declared lines", () => {
      expect(deriveLineStatuses([sampleAlert("a", "degraded")], [])).toEqual({});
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

    it("does not degrade line status for station-scoped informational alerts", () => {
      const statuses = deriveLineStatuses(
        [
          {
            ...sampleAlert("info", "normal", ["2"]),
            kind: "information",
            scope: "station",
          },
        ],
        LINE_IDS,
      );

      expect(statuses["2"].severity).toBe("normal");
      expect(statuses["2"].alerts.map((alert) => alert.id)).toEqual(["info"]);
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

  it("keeps a severe trip copy's unplaced trips in the copies that hold all-clears", () => {
    const [alert] = run([
      base({ id: "merged", title: "Service notice", routeIds: ["7"], effect: "MODIFIED_SERVICE" }),
      base({
        id: "merged",
        title: "Service notice",
        routeIds: ["7"],
        tripIds: ["t1", "t2", "t3"],
        tripScoped: true,
        unresolvedTrips: true,
        effect: "NO_SERVICE",
      }),
    ]);
    expect(alert?.severeCopies).toEqual([
      expect.objectContaining({ scope: "trip", unresolvedTrips: true }),
    ]);
  });

  it("keeps the route's severity when the alert also names the whole route", () => {
    const [alert] = run([
      base({ id: "mixed", routeIds: ["7"], tripIds: ["t1"], effect: "NO_SERVICE" }),
    ]);
    expect(alert).toMatchObject({ scope: "route", kind: "suspension", severity: "severe" });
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

  it("folds a placeholder machine twin into a descriptive headline with identical scope", () => {
    const targets = [{ routeId: "R", stopId: "a" }];
    const alerts = run([
      base({
        id: "text",
        title: "Elm Street construction",
        description: "Stops closed for construction.",
        routeIds: ["R"],
        targets,
        effect: "OTHER_EFFECT",
      }),
      base({ id: "machine", routeIds: ["R"], targets, effect: "NO_SERVICE" }),
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      title: "Elm Street construction",
      scope: "station",
      severity: "severe",
    });
  });

  it("folds split machine twins only when their combined feed scope equals the text notice", () => {
    const targets = [{ routeId: "R", stopId: "a" }, { stopId: "b" }];
    const alerts = interpretSnapshot(
      feed([
        base({
          id: "text",
          description: "Elm Street stops closed.",
          routeIds: ["R"],
          targets,
          affectedStations: ["a", "b"],
          effect: "OTHER_EFFECT",
        }),
        base({
          id: "route-stop",
          routeIds: ["R"],
          targets: [targets[0]!],
          affectedStations: ["a"],
          effect: "NO_SERVICE",
        }),
        base({
          id: "stop-only",
          targets: [targets[1]!],
          affectedStations: ["b"],
          effect: "NO_SERVICE",
        }),
      ]),
      {
        agencyId: "sample",
        now: NOW,
        stationIndex: [
          {
            id: "hub",
            schematicId: "hub",
            name: "Hub",
            platformIds: ["a", "b"],
            lat: 0,
            lon: 0,
            lines: ["R"],
          },
        ],
      },
    ).alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: "text", scope: "station", severity: "severe" });
    expect(alerts[0]?.targets).toHaveLength(2);
  });

  it("keeps machine records separate when several text notices match their scope and period", () => {
    const targets = [{ stopId: "a" }];
    const alerts = run([
      base({ id: "first", title: "Construction", description: "Road work.", targets }),
      base({ id: "second", title: "Stop relocation", description: "Use adjacent stop.", targets }),
      base({ id: "machine", targets, effect: "NO_SERVICE" }),
    ]);
    expect(alerts.map((alert) => alert.id)).toEqual(["first", "second", "machine"]);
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

  it("does not combine split machine records from different declared lines", () => {
    const alerts = run([
      base({
        id: "text",
        lineId: "A",
        description: "Stops closed.",
        targets: [{ stopId: "a" }, { stopId: "b" }],
      }),
      base({ id: "first", lineId: "A", targets: [{ stopId: "a" }], effect: "NO_SERVICE" }),
      base({ id: "second", lineId: "B", targets: [{ stopId: "b" }], effect: "NO_SERVICE" }),
    ]);
    expect(alerts.map((alert) => alert.id)).toEqual(["text", "first", "second"]);
  });

  it("keeps a twin apart when its stops differ at all", () => {
    const alerts = run([
      base({
        id: "ft",
        description: "Stops closed.",
        targets: [{ stopId: "1" }, { stopId: "2" }],
        effect: "OTHER_EFFECT",
      }),
      base({ id: "ds", targets: [{ stopId: "1" }], effect: "NO_SERVICE" }),
    ]);
    expect(alerts.map((alert) => alert.id)).toEqual(["ft", "ds"]);
  });

  describe("feed and page advisories", () => {
    const page = (alert: Partial<GenericAlert> = {}): GenericAlert => ({
      id: "page",
      title: "East End detour",
      description: "Beginning June 29, routes 12 and 16 detour for the Pacific Avenue bridge.",
      routeIds: ["12", "16"],
      effect: "DETOUR",
      startsAt: NOW - 500,
      updatedAt: NOW,
      ...alert,
    });
    const copy = (alert: Partial<GenericAlert> = {}) =>
      base({
        id: "ft",
        description:
          "Due to the Pacific Ave bridge, routes 12 and 16 are on detour beginning June 29.",
        routeIds: ["12", "16"],
        effect: "OTHER_EFFECT",
        startsAt: NOW - 3 * 24 * 3_600_000,
        ...alert,
      });

    it("keeps a route feed notice and page advisory separate with both descriptions", () => {
      const alerts = run([copy(), page()]);
      expect(alerts.map((alert) => alert.id)).toEqual(["ft", "page"]);
      expect(alerts.map((alert) => alert.description)).toEqual([
        "Due to the Pacific Ave bridge, routes 12 and 16 are on detour beginning June 29.",
        "Beginning June 29, routes 12 and 16 detour for the Pacific Avenue bridge.",
      ]);
    });

    it("keeps unrelated open-ended notices on the same routes and start week apart", () => {
      const alerts = run([
        copy({
          description: "Routes 12 and 16 are detouring around Victoria Park.",
          startsAt: NOW - 3 * 24 * 3_600_000,
        }),
        page(),
      ]);
      expect(alerts.map((alert) => alert.id)).toEqual(["ft", "page"]);
    });

    it("keeps stop closures separate from route-level page advisory scope", () => {
      const advisory = page({ routeIds: ["15"], affectedStations: ["1869", "1298"] });
      const alerts = run([
        base({
          id: "closure",
          description: "Stops closed.",
          routeIds: ["15"],
          targets: [{ routeId: "15", stopId: "1869" }],
          effect: "NO_SERVICE",
        }),
        base({
          id: "wider",
          description: "Another stop.",
          routeIds: ["15"],
          targets: [{ routeId: "15", stopId: "9999" }],
          effect: "OTHER_EFFECT",
        }),
        advisory,
      ]);
      expect(alerts.map((alert) => alert.id)).toEqual(["closure", "wider", "page"]);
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
});

describe("published advisory impact captions", () => {
  it.each([
    [
      "No Service on Civic Day",
      "Please note that there will be no Northport bus service on Civic Day November 11th.",
      "2026-11-11T00:00:00-05:00",
      "2026-11-12T00:00:00-05:00",
    ],
    [
      "No Service",
      "<p>Regular Route will not be running on  Founders Day November 11 2026!</p><p>The regional shuttle will run as usual.</p>",
      "2026-11-11T00:00:00-05:00",
      "2026-11-12T00:00:00-05:00",
    ],
    [
      "Updated construction detour: August 24 – September 4, 2026",
      "",
      "2026-08-24T00:00:00-04:00",
      "2026-09-05T00:00:00-04:00",
    ],
    [
      "Festival service changes",
      "Road closures run June 12 and June 13, with a Transit detour on June 13.",
      "2026-06-13T00:00:00-04:00",
      "2026-06-14T00:00:00-04:00",
    ],
    [
      "Regional detour | Sept. 21 – Oct. 16, 2026",
      "",
      "2026-09-21T00:00:00-04:00",
      "2026-10-17T00:00:00-04:00",
    ],
    [
      "Route cancellation | October 22, 2026",
      "",
      "2026-10-22T00:00:00-04:00",
      "2026-10-23T00:00:00-04:00",
    ],
    [
      "Holiday affected services",
      "A prior phase ended September 30. Service impacts concern Heritage Day, which occurs on Monday, October 12. Another phase starts November 1.",
      "2026-10-12T00:00:00-04:00",
      "2026-10-13T00:00:00-04:00",
    ],
    [
      "Regional detour | December 20 – January 5, 2027",
      "",
      "2026-12-20T00:00:00-05:00",
      "2027-01-06T00:00:00-05:00",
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

  it.each([
    ["Detour | December 20, 2026 – January 5, 2026", ""],
    ["Detour | June 31", ""],
    ["Detour | February 29, 2027", ""],
    ["Detour: June 28 - June 31", ""],
    ["Monday, June 31, there will be no transit service", ""],
    ["Detour", "Route 1 detour on June 31"],
    ["Detour", "There is no bus service on June 31"],
    ["Holiday service", "No buses on June 31"],
    ["Jour du Souvenir", "Aucun autobus le 31 juin"],
    ["Detour | June 5, 1960", ""],
  ])("keeps feed times when a date can't be read: %s %s", (title, description) => {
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
  });

  it("attributes coordinated published route names to both fictional routes", () => {
    const s = interpretSnapshot(
      feed([
        {
          id: "joint",
          title: "Detours on both routes",
          description: "Both the Northport and Southport transit routes are detoured.",
          startsAt: NOW,
          updatedAt: NOW,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        lineIds: ["A", "B"],
        interpretation: {
          routeNames: { A: ["Northport route", "Northport and Southport"], B: ["Southport"] },
        },
      },
    );
    expect(s.alerts[0]).toMatchObject({
      affectedRouteIds: ["A", "B"],
      affectedLineIds: ["A", "B"],
    });
  });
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

  it.each<[string, GenericAlert[]]>([
    ["a later text", [copy({}), suspension]],
    ["an earlier text", [suspension, copy({})]],
    [
      "a later effect",
      [copy({ effect: "DETOUR" }), copy({ effect: "NO_SERVICE", routeIds: ["2"] })],
    ],
  ])("rates the merged notice from %s", (_, records) => {
    const snapshot = interpret(records);

    expect(snapshot.alerts).toMatchObject([
      { id: "shared", kind: "suspension", severity: "severe" },
    ]);
    expect([...snapshot.alerts[0]!.affectedRouteIds!].sort()).toEqual(["1", "2"]);
    expect(deriveLineStatuses(snapshot.alerts, lineIds)["2"]?.severity).toBe("severe");
  });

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

  const bayTargets = { targets: [{ stopId: "bay-1" }] };
  it.each<[string, Partial<GenericAlert>, string]>([
    ["targets a bay under the shown title", { title: "Bay work", ...bayTargets }, "degraded"],
    ["targets a bay under its own title", { title: "Route 1 suspended", ...bayTargets }, "severe"],
    ["lists its own bays", { title: "Bay work", affectedStations: ["bay-1"] }, "severe"],
  ])("judges a copy that %s", (_, record, severity) => {
    const snapshot = interpretSnapshot(
      feed([
        copy({ title: "Bay work", affectedStations: ["bay-1", "bay-2"], routeIds: ["1", "2"] }),
        copy({ description: "Closed stops: bay 1", effect: "NO_SERVICE", ...record }),
      ]),
      {
        agencyId: "sample",
        now: NOW,
        stationIndex: [
          {
            id: "hub",
            schematicId: "hub" as SchematicStationId,
            name: "Hub",
            lines: ["1", "2"],
            platformIds: ["bay-1", "bay-2", "bay-3"],
            lat: 43.5,
            lon: -79.5,
          },
        ],
      },
    );

    expect(snapshot.alerts).toMatchObject([{ severity }]);
  });

  it("caps a trips-only copy as it would read alone", () => {
    const snapshot = interpret([
      copy({ effect: "DETOUR" }),
      copy({ effect: "NO_SERVICE", tripScoped: true }),
    ]);

    expect(snapshot.alerts).toMatchObject([{ severity: "degraded", scope: "line" }]);
  });

  it("keeps an equipment notice's kind when a worse copy raises it", () => {
    const snapshot = interpret([copy({ effect: "ACCESSIBILITY_ISSUE" }), suspension]);

    expect(snapshot.alerts).toMatchObject([{ kind: "accessibility", severity: "severe" }]);
  });

  it.each([
    ["2027-06-05T12:00:00-04:00"],
    ["2027-06-10T12:00:00-04:00"],
    ["2027-06-01T12:00:00-04:00"],
  ])("keeps an undated worse copy current beside a dated one at %s", (time) => {
    const startsAt = Date.parse("2027-05-30T12:00:00-04:00");
    const snapshot = interpret(
      [
        copy({ title: "June 5: Route 1 detour", startsAt, updatedAt: startsAt }),
        { ...suspension, startsAt, updatedAt: startsAt },
      ],
      Date.parse(time),
      "America/Toronto",
    );

    expect(snapshot.alerts).toMatchObject([{ lifecycle: "active", severity: "severe" }]);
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

  it.each([
    ["a worse copy", "June 5: Route 1 detour", "June 10: Route 2 suspended", "severe"],
    // The June 5 suspension is over, so only the delays copy rates the notice.
    ["a milder copy", "June 5: Route 1 suspended", "June 10: Route 2 delays", "degraded"],
  ])("keeps the own date of %s", (_, first, second, severity) => {
    const startsAt = Date.parse("2027-05-30T12:00:00-04:00");
    const snapshot = interpret(
      [
        copy({ title: first, startsAt, updatedAt: startsAt }),
        {
          ...suspension,
          title: second,
          effect: "SIGNIFICANT_DELAYS",
          startsAt,
          updatedAt: startsAt,
        },
      ],
      Date.parse("2027-06-10T12:00:00-04:00"),
      "America/Toronto",
    );

    expect(snapshot.alerts).toMatchObject([{ lifecycle: "active", severity }]);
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

  it.each<[string, GenericAlert[], number]>([
    ["two directions", [toward(0), toward(1)], 2],
    ["three directions", [toward(0), toward(1), toward(2)], 3],
    ["five directions", [0, 1, 2, 3, 4].map((direction) => toward(direction)), 5],
    [
      "directions listed in another order",
      [toward(2), toward(0, { description: "Crews." }), toward(1)],
      3,
    ],
    [
      // The merge rules still join the two stop copies.
      "stop and route scopes that differ",
      [
        copy({ targets: [{ routeId: "1", stopId: "a" }], stopScoped: true }),
        copy({ targets: [{ routeId: "1", stopId: "b" }], stopScoped: true }),
        copy({ targets: [{ routeId: "1" }] }),
      ],
      2,
    ],
  ])("lists every copy once for %s", (_, records, listed) => {
    const snapshot = interpret(records);

    expect(snapshot.alerts).toHaveLength(listed);
    expect(new Set(snapshot.alerts.map((alert) => alert.id)).size).toBe(listed);
    expect(() => decode(snapshot)).not.toThrow();
  });

  it("lists a copy whose window never overlaps the others", () => {
    const snapshot = interpret([toward(0), toward(1), toward(2, later)]);

    expect(snapshot.alerts).toHaveLength(3);
    expect(() => decode(snapshot)).not.toThrow();
  });

  it("keeps the first copy's own id and the same ids on every read", () => {
    const records = [toward(0), toward(1), toward(2)];
    const first = interpret(records);
    const again = interpret(records, NOW + 1_000);

    expect(first.alerts.map((alert) => alert.id)[0]).toBe("shared");
    expect(again.alerts.map((alert) => alert.id)).toEqual(first.alerts.map((alert) => alert.id));
  });

  it("does not change an ID that main already kept unique", () => {
    const snapshot = interpret([copy({ id: "other" }), toward(0), toward(1)]);
    const again = interpret([toward(0), toward(1)]);

    expect(snapshot.alerts.map((alert) => alert.id).sort()).toEqual(
      ["other", ...again.alerts.map((alert) => alert.id)].sort(),
    );
  });

  it("keeps each copy's own lifecycle and rating", () => {
    const snapshot = interpret([
      copy({ title: "Route 1 delays", effect: "SIGNIFICANT_DELAYS" }),
      copy({ title: "Route 1 delays", effect: "NO_SERVICE", ...later }),
    ]);

    expect(snapshot.alerts.map(({ lifecycle, severity }) => `${lifecycle}:${severity}`)).toEqual([
      "active:degraded",
      "upcoming:normal",
    ]);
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

  it("reads the closure it names as degraded, whatever its feed effect", () => {
    expect(read({})).toMatchObject({ kind: "delay", severity: "degraded" });
  });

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
  it("retires the explicitly matched cancellation at the later restoration publication", () => {
    const snapshot = interpretSnapshot(feed([cancellation, restoration]), options);
    expect(snapshot.alerts.find((a) => a.id === "cancel")).toMatchObject({
      lifecycle: "expired",
      endsAt: restoration.updatedAt,
    });
    expect(deriveLineStatuses(snapshot.alerts, ["A"]).A?.severity).toBe("normal");
    expect(() => Schema.decodeUnknownSync(AgencySnapshotSchema)(snapshot)).not.toThrow();
  });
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
    [
      "with another suspension under its ID",
      [
        cancellation,
        {
          ...cancellation,
          title: "Westport route suspended | September 11, 2026",
          effect: "NO_SERVICE",
        },
      ],
      options,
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
  it("keeps a relocation open while an undated severe copy extends it", () => {
    const move: GenericAlert = {
      ...cancellation,
      id: "move",
      title: "Eastport stop relocation | September 11, 2026",
      description: "Buses stop at Harbour Hub.",
    };
    const snapshot = interpretSnapshot(
      feed([
        move,
        { ...move, title: "Transit Alert", description: undefined, effect: "NO_SERVICE" },
        { ...restoration, description: "Eastport buses have moved back to Harbour Hub." },
      ]),
      unruled,
    );
    expect(snapshot.alerts.find((a) => a.id === "move")?.lifecycle).toBe("active");
  });
  it.each([
    { ...restoration, updatedAt: cancellation.updatedAt },
    { ...restoration, description: "Service is operational after roadworks have been resolved." },
    { ...restoration, title: "Westport transit route operational | September 11, 2026" },
    { ...restoration, title: "Eastport transit route operational | September 12, 2026" },
  ])("preserves cancellations without an unambiguous later matching restoration", (candidate) => {
    const snapshot = interpretSnapshot(feed([cancellation, candidate]), options);
    expect(snapshot.alerts.find((a) => a.id === "cancel")?.lifecycle).toBe("active");
  });
});

it("interprets linked operator words as advisory prose", () => {
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "holiday",
        title: "Heritage Day",
        description:
          "There will be no [City Transit](https://example.test/transit) service on Monday.",
        startsAt: NOW - 100,
        updatedAt: NOW,
      },
    ]),
    {
      agencyId: "fictional",
      now: NOW,
      interpretation: {
        rules: [
          {
            match: { textIncludes: ["no City Transit service"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    },
  );
  expect(snapshot.alerts[0]).toMatchObject({ kind: "suspension", severity: "severe" });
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
  const sentence =
    "12 Harbour View Outbound Alder Rd Before Birch Cr (4501) stop is closed for Construction";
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
  const translated = (text: string): Partial<GenericAlert> => ({
    sourceTranslations: [{ field: "description", text, language: "en" }],
  });

  it.each<[string, Partial<GenericAlert>, string[], string[]]>([
    ["its labels", {}, ["12"], ["4501"]],
    ["a second description", translated(sentence), ["12"], ["4501"]],
    [
      "several routes and stops",
      {
        description: [...lines, "Terminal Bay 5 (4502)"]
          .join("\n")
          .replace("Routes: 12 Harbour View Outbound", "Routes affected: 9A, 9B"),
      },
      ["9A", "9B"],
      ["4501", "4502"],
    ],
    ["a title alone", { description: undefined }, [], ["4501"]],
  ])("stays at the closed stops and their routes, read from %s", (_, record, routes, stops) => {
    const [alert, ...others] = read(record);

    expect(others).toEqual([]);
    expect(alert).toMatchObject({ scope: "station", severity: "severe" });
    expect(alert?.affectedRouteIds ?? []).toEqual(routes);
    expect(alert?.affectedStations?.map((station) => station.stationName)).toEqual(stops);
  });

  it.each<[string, Partial<GenericAlert>]>([
    ["an added sentence", { description: [...lines, "All routes suspended"].join("\n") }],
    ["an unfamiliar line", { description: [...lines, "Expect no buses tonight"].join("\n") }],
    [
      "its route label",
      { description: lines.join("\n").replace("12 Harbour View Outbound", "All Routes") },
    ],
    ["its cause", { description: lines.join("\n").replace("Stop Closed Construction", "Strike") }],
    ["its title", { title: `${title}. Service suspended` }],
    ["a second description", translated(`${sentence}. Route 12 is suspended`)],
    [
      "a stop the pattern missed",
      {
        description: lines
          .join("\n")
          .replace("Location: Alder Rd", "Location: Cedar Rd (4503)\nAlder Rd"),
      },
    ],
  ])("stays network-wide when %s says more than the closure", (_, record) => {
    expect(read(record)).toMatchObject([{ scope: "network", severity: "severe" }]);
  });

  it("keeps a route's own suspension on the route", () => {
    const description = [...lines, "Route 12 is suspended"].join("\n");

    expect(read({ description, routeIds: ["12"] })).toMatchObject([
      { scope: "route", severity: "severe", affectedRouteIds: ["12"] },
    ]);
  });

  it("widens when a merged copy states a wider loss", () => {
    const [alert, ...others] = read({}, { description: "All routes suspended" });

    expect(others).toEqual([]);
    expect(alert).toMatchObject({ scope: "network", severity: "severe" });
    expect(alert?.affectedRouteIds).toBeUndefined();
  });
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

it.each([
  ["ACCESSIBILITY_ISSUE", "accessibility", "normal"],
  ["SIGNIFICANT_DELAYS", "delay", "degraded"],
  ["DETOUR", "information", "normal"],
  ["NO_SERVICE", "suspension", "severe"],
])(
  "preserves the published %s effect when a station also groups bus bays",
  (effect, kind, severity) => {
    const snapshot = interpretSnapshot(
      feed([
        {
          id: "notice",
          title: "Station notice",
          startsAt: NOW - 1000,
          updatedAt: NOW,
          routeIds: ["R"],
          affectedStations: ["rail-a", "rail-b"],
          effect,
        },
      ]),
      {
        agencyId: "sample",
        now: NOW,
        manifest: makeTestProvider({ alertInterpretation: { lineIds: ["R"] } }).manifest,
        stationIndex: [
          {
            id: "hub",
            schematicId: "hub",
            name: "Hub",
            lat: 0,
            lon: 0,
            lines: ["R"],
            platformIds: ["rail-a", "rail-b", "bus-bay"],
            departureRouteIds: ["R", "BUS"],
          },
        ],
      },
    );
    expect(snapshot.alerts[0]).toMatchObject({ kind, severity });
    expect(deriveLineStatuses(snapshot.alerts, ["R"])["R"].severity).toBe(
      severity === "severe" ? "degraded" : severity,
    );
  },
);

it.each([
  ["an unstructured", undefined, "R"],
  ["a route-less", "NO_SERVICE", undefined],
])("keeps %s partial platform closure degraded", (_label, effect, lineId) => {
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "closure",
        title: "Platform closed",
        startsAt: NOW - 1000,
        updatedAt: NOW,
        lineId,
        affectedStations: ["a"],
        effect,
      },
    ]),
    {
      agencyId: "sample",
      now: NOW,
      lineIds: ["R"],
      stationIndex: [
        {
          id: "hub",
          schematicId: "hub",
          name: "Hub",
          lat: 0,
          lon: 0,
          lines: ["R"],
          platformIds: ["a", "b"],
        },
      ],
    },
  );
  expect(snapshot.alerts[0]).toMatchObject({ kind: "delay", severity: "degraded" });
});

it.each([
  ["a platform", "a", "degraded"],
  ["a stop the card only lists departures from", "street", "severe"],
])("rates a published no-service notice on %s as %s", (_label, stopId, severity) => {
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "closure",
        title: "Stop closed",
        startsAt: NOW - 1000,
        updatedAt: NOW,
        affectedStations: [stopId],
        effect: "NO_SERVICE",
      },
    ]),
    {
      agencyId: "sample",
      now: NOW,
      lineIds: ["R"],
      stationIndex: [
        {
          id: "hub",
          schematicId: "hub",
          name: "Hub",
          lat: 0,
          lon: 0,
          lines: ["R"],
          platformIds: ["a", "b"],
          departureStopIds: ["street"],
        },
      ],
    },
  );
  expect(snapshot.alerts[0]).toMatchObject({ severity });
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

it.each([undefined, 0, "NO_EFFECT", "STOP_MOVED"])(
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

it.each([
  [undefined, "Temporary stop relocation"],
  [undefined, "No service"],
  ["STOP_MOVED", "Temporary stop relocation"],
  ["NO_SERVICE", "Temporary stop relocation"],
])("shows a trip-resolved platform alert as a delay at its station: %s, %s", (effect, title) => {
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
});

it("keeps a platform suspension severe when its route covers only part of the station", () => {
  expect(
    interpretSharedHubAlert({
      effect: "NO_SERVICE",
      routeIds: ["R"],
      targets: [{ routeId: "R", stopId: "a" }],
    }).alert,
  ).toMatchObject({ kind: "suspension", severity: "severe" });
});

it("keeps a foreign-route accessibility notice for part of a station on its card", () => {
  expect(
    interpretSharedHubAlert(
      { title: "Elevator notice", routeIds: ["X"], targets: [{ routeId: "X", stopId: "a" }] },
      {
        rules: [
          {
            match: { textIncludes: ["elevator"] },
            result: { kind: "accessibility", severity: "normal" },
          },
        ],
      },
    ),
  ).toMatchObject({ alert: { kind: "accessibility" }, shown: 1 });
});

it("keeps stronger wording severe on an unrated platform alert for part of the station", () => {
  expect(interpretSharedHubAlert({ title: "No service", routeIds: ["R"] }).alert).toMatchObject({
    severity: "severe",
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

it.each([
  { shape: "a drawn route", route: "R", effect: 1, station: "Service Delay", marker: "degraded" },
  { shape: "a drawn route", route: "R", effect: 0, station: "Service Delay", marker: "degraded" },
  { shape: "another route", route: "Q", effect: 1, station: "No Service", marker: "severe" },
  { shape: "another route", route: "Q", effect: 0, station: "Service Delay", marker: "degraded" },
])(
  "keeps a station marked when $shape sits beside a trip at its stop (effect $effect)",
  ({ route, effect, station, marker }) => {
    expect(
      interpretStopSelectors([{ routeId: route }, { tripId: "t", stopId: "a" }], { effect }),
    ).toMatchObject({ shown: 1, station, marker });
  },
);

it("keeps a station named only in the text on its card beside a trip's undrawn route", () => {
  const stationId = "hub" as SchematicStationId;
  const decoded = decodeGtfsRealtimeSync(
    encodeFeed(NOW / 1000, [
      encodeAlertEntity({ id: "named", selectors: [{ tripId: "t" }], effect: 1 }),
    ]),
    { tripRoutes: new Map([["t", { routeId: "X", directionId: 0 }]]) },
  );
  const snapshot = interpretSnapshot(
    { ...decoded, alerts: [{ ...decoded.alerts[0]!, fromStationId: "Hub", toStationId: "End" }] },
    { agencyId: "sample", now: NOW, schematic: makeStationSchematic(["Hub", "End"], "R") },
  );

  expect(filterStationAlerts(snapshot.alerts, stationId, "Hub", ["R"])).toHaveLength(1);
});

it("closes a two-line station for a trip's stop, whatever route the trip resolves to", () => {
  expect(
    interpretStopSelectors([{ routeId: "Q" }, { tripId: "t", stopId: "a" }], {
      lines: ["R", "S"],
    }),
  ).toMatchObject({ shown: 1, station: "No Service", marker: "severe" });
});

it("shows an undrawn route's stop notice at a station a drawn route also reaches", () => {
  expect(interpretStopSelectors([{ routeId: "R" }, { routeId: "Q", stopId: "a" }])).toMatchObject({
    shown: 1,
    marker: "degraded",
  });
});

it.each([
  { effect: 1, selectors: [{ agencyId: "sample" }, { tripId: "t" }] },
  { effect: 1, selectors: [{ tripId: "t" }, { agencyId: "sample" }] },
  { effect: 1, selectors: [{ agencyId: "sample" }, { tripId: "t", stopId: "a" }] },
])("keeps an agency-wide closure network-wide beside a trip: %o", ({ selectors, effect }) => {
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
});

it("shows an agency-wide closure as no service at a two-line station its trip does not serve", () => {
  expect(
    interpretStopSelectors([{ agencyId: "sample" }, { tripId: "t", stopId: "a" }], {
      lines: ["R", "S"],
    }),
  ).toMatchObject({ station: "No Service", marker: "severe" });
});

it("keeps an agency-wide closure severe beside a same-worded stop notice", () => {
  const decoded = decodeGtfsRealtimeSync(
    encodeFeed(NOW / 1000, [
      encodeAlertEntity({
        id: "stop",
        selectors: [
          { routeId: "X", stopId: "a" },
          { tripId: "t", stopId: "a" },
        ],
        effect: 0,
      }),
      encodeAlertEntity({
        id: "agency",
        selectors: [{ agencyId: "sample" }, { tripId: "t" }],
        effect: 0,
      }),
    ]),
    { tripRoutes: new Map([["t", { routeId: "X", directionId: 0 }]]) },
  );
  const snapshot = interpretSnapshot(
    { ...decoded, alerts: decoded.alerts.map((alert) => ({ ...alert, title: "No service" })) },
    {
      agencyId: "sample",
      now: NOW,
      stationIndex: [{ ...twoBayHub, lines: ["X"], platformIds: ["a", "b"] }],
    },
  );

  expect(snapshot.alerts).toMatchObject([
    { scope: "network", severity: "severe", affectedStations: [{ stationId: "hub" }] },
  ]);
});

it.each([
  { coverage: "cover", routeIds: ["R", "X"] },
  { coverage: "miss part of", routeIds: ["Q"] },
])("labels a raised detour as a detour when its routes $coverage the station", ({ routeIds }) => {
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
  expect(classifySurfaceAlert(alert).label).toBe("Detour");
});

it("removes only the publisher-declared open-ended retirement sentinel", () => {
  const sentinel = 32_503_694_400_000;
  const input = feed([
    {
      id: "closure",
      updatedAt: NOW,
      title: "Stop closure",
      startsAt: NOW - 1000,
      endsAt: sentinel,
      activePeriods: [{ startsAt: NOW - 1000, endsAt: sentinel }],
    },
  ]);
  const snapshot = interpretSnapshot(input, {
    agencyId: "sample",
    now: NOW,
    interpretation: { openEndedEndTimestamp: sentinel },
  });
  expect(snapshot.alerts[0].endsAt).toBeUndefined();
  expect(snapshot.alerts[0].activePeriods).toEqual([{ startsAt: NOW - 1000, endsAt: undefined }]);
  expect(interpretSnapshot(input, { agencyId: "sample", now: NOW }).alerts[0].endsAt).toBe(
    sentinel,
  );
});

it("keeps a published stop restriction at station scope without inventing a stop", () => {
  const snapshot = interpretSnapshot(
    feed([
      {
        id: "closure",
        title: "Stop closure",
        startsAt: NOW - 1000,
        updatedAt: NOW,
        routeIds: ["R1"],
        stopScoped: true,
        effect: "NO_SERVICE",
      },
    ]),
    { agencyId: "sample", now: NOW, lineIds: ["R1"] },
  );
  expect(snapshot.alerts[0]).toMatchObject({ scope: "station", affectedRouteIds: ["R1"] });
  expect(deriveLineStatuses(snapshot.alerts, ["R1"])["R1"].severity).toBe("normal");
});

it("does not merge an unidentified stop restriction into an otherwise identical route notice", () => {
  const alert: GenericAlert = {
    id: "notice",
    title: "Construction",
    startsAt: NOW - 1000,
    updatedAt: NOW,
    routeIds: ["R1"],
  };
  const snapshot = interpretSnapshot(feed([alert, { ...alert, stopScoped: true }]), {
    agencyId: "sample",
    now: NOW,
    lineIds: ["R1"],
  });
  expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["line", "station"]);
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

it.each([
  { description: "Take the shuttle between Oak Park and Pine Road instead." },
  { description: "No trains between Oak Park and Pine Road." },
  {
    description:
      "Use the shuttle between Elm Street and Cedar Hill. No trains between Oak Park and Pine Road.",
  },
  {
    description: "Take the shuttle between Oak Park and Pine Road instead.",
    routeIds: undefined,
    targets: [{ routeId: "blue" }],
  },
  {
    description: "Take the shuttle between Oak Park and Pine Road instead.",
    title: "Elevator closed",
    affectedStations: ["Elm Street"],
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

it.each([
  "Take the shuttle between Elm Street and Oak Park instead.",
  "Take the shuttle between Oak Park and Elm Street instead.",
  "Use the other entrance.",
  "The elevator between the street and the platform is closed.",
])("keeps an outage at its own station: %s", (description) => {
  expect(interpretEquipment({ description }).alerts[0]).toMatchObject({ scope: "station" });
});

it.each([
  { description: "Use the shuttle bus." },
  { description: "Shuttles replace trains." },
  { description: "Prenez la navette." },
  { description: "Take the shuttle between Mill Lane and Fox Court instead." },
  { description: "Take the shuttle between Mill Lane and Fox Court. Wait at Elm Street." },
])("keeps a shuttle notice wide while still reaching its station: %o", (alert) => {
  const snapshot = interpretEquipment(alert);

  expect(snapshot.alerts[0]).toMatchObject({ scope: "line", severity: "severe" });
  expect(deriveLineStatuses(snapshot.alerts, ["blue"]).blue?.severity).toBe("severe");
  expect(reach(snapshot)).toEqual({
    dots: ["elm-street"],
    segments: [],
    notified: ["Elm Street"],
  });
});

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
  [undefined, [{ routeId: "50" }, { station: { stationId: "elm-street" } }]],
])(
  "keeps route selectors beside the station an equipment title names (%s)",
  (routeIds, targets) => {
    const snapshot = interpretEquipment({ routeIds, targets: [{ routeId: "50" }] });

    expect(snapshot.alerts[0]?.targets).toMatchObject(targets);
    expect(snapshot.alerts[0]?.targets).toHaveLength(2);
    expect(reach(snapshot)).toMatchObject({ dots: ["elm-street"], notified: ["Elm Street"] });
  },
);

const pageNotice: GenericAlert = {
  id: "page-notice",
  title: "All service suspended",
  effect: "UNKNOWN_EFFECT",
  category: "sample-board",
  sourceFields: { category: "sample-board" },
  routeIds: [],
  stopScoped: false,
  startsAt: 0,
  updatedAt: NOW,
};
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

it.each([
  ["page first", [pageNotice, oneBayTwin]],
  ["feed first", [oneBayTwin, pageNotice]],
])("keeps a stop-denying notice severe beside its one-bay twin, %s", (_order, alerts) => {
  const snapshot = interpretSnapshot(feed(alerts), {
    agencyId: "sample",
    now: NOW,
    manifest: makeTestProvider({
      alertInterpretation: {
        rules: [
          {
            match: { sourceField: "category", sourceValue: "sample-board" },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      },
    }).manifest,
    stationIndex: [twoBayHub],
  });

  expect(snapshot.alerts).toMatchObject([{ scope: "network", severity: "severe" }]);
});

it.each([
  { title: "Pier notice", severity: "degraded" },
  { title: "Buses relocated", severity: "degraded" },
  { title: "No buses today", severity: "severe" },
])(
  "floors a stop-denying notice on one bay at degraded: $title reads $severity",
  ({ title, severity }) => {
    const snapshot = interpretSnapshot(feed([{ ...oneBayTwin, title, stopScoped: false }]), {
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
    });

    expect(snapshot).toMatchObject({ freshness: "live", alerts: [{ severity }] });
  },
);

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
    "reads a route-less listing as station-wide, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      expect(alerts).toHaveLength(1);
      for (const stationId of ["junction", "orchard"])
        expect(read(alerts, stationId)).toEqual({
          status: "No Service",
          cards: 1,
          dot: "severe",
        });
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "adds no targets to the merged alert, $order",
    ({ copies }) => {
      const alert = interpret(copies).alerts[0]!;

      expect(alert.targets?.map((target) => [target.routeId, target.station?.stationId])).toEqual([
        ["R1", "junction"],
        ["R1", "orchard"],
      ]);
      expect(alert.affectedRouteIds).toEqual(["R1"]);
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "lists the merged alert once on its targeted line, $order",
    ({ copies }) => {
      expect(toServiceAlerts(interpret(copies).alerts, schematic)).toMatchObject([
        { id: "works", lineId: "R1", severity: "severe" },
      ]);
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "pushes to a rider saving a station both copies name, $order",
    ({ copies }) => {
      const subscription: PushSubscriptionRecord = {
        id: "sub",
        endpoint: "https://push.example.test/sub",
        p256dh: "key",
        auth: "auth",
        favouriteLines: [],
        favouriteStations: [{ agencyId: "sample", stationName: "Orchard" }],
        favouriteSurfaceRoutes: [],
        commuteSchedules: [],
        timezone: "America/Toronto",
        createdAt: 0,
        updatedAt: 0,
      };

      expect(
        doesAlertMatchSubscription(interpret(copies).alerts[0]!, subscription, "sample"),
      ).toEqual({ matches: true, lineId: "R1" });
    },
  );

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

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "leaves line status as the merged alert states it, $order",
    ({ copies }) => {
      expect(deriveLineStatuses(interpret(copies).alerts, ["R1"]).R1?.severity).toBe("degraded");
    },
  );

  it("states each station's scope once when listings repeat", () => {
    const { alerts } = interpret([listing, { ...listing }, targeted]);

    expect(alerts[0]?.copyStationScopes?.map(({ station }) => station.stationId)).toEqual([
      "junction",
      "orchard",
    ]);
  });

  const unrouted = ["feed-junction", "feed-orchard"].map((stopId) => ({
    ...copy,
    affectedStations: [stopId],
    targets: [{ routeId: "R1", stopId }],
  }));

  it.each(bothOrders<GenericAlert>(unrouted[0]!, unrouted[1]!))(
    "does not widen a copy whose targets bind its station, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      expect(read(alerts, "junction").status).toBe("Service Delay");
    },
  );

  const mapped = makeTestProvider({
    alertInterpretation: { lineIds: ["R1", "R2", "R3"], routeLineMap: { "501": "R1" } },
  }).manifest;

  it.each(
    bothOrders<GenericAlert>(
      { ...copy, affectedStations: ["Quarry"], routeIds: ["501"] },
      targeted,
    ),
  )("reads a listing's route on the line it maps to, $order", ({ copies }) => {
    expect(read(interpret(copies, mapped).alerts, "quarry")).toMatchObject({
      cards: 1,
      dot: "severe",
    });
  });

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

  it.each(bothOrders<GenericAlert>({ ...listing, routeIds: ["R2"] }, targeted))(
    "adds a routed listing's own lines at the stations it names, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      expect(read(alerts, "junction").status).toBe("No Service");
      expect(read(alerts, "orchard")).toMatchObject({ cards: 1, dot: "severe" });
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

  it.each(bothOrders<GenericAlert>({ ...listing, routeIds: ["R2"] }, listing))(
    "keeps a route-less listing station-wide beside a routed one, $order",
    ({ copies }) => {
      const { alerts } = interpret(copies);

      expect(read(alerts, "junction").status).toBe("No Service");
      expect(read(alerts, "orchard").cards).toBe(1);
    },
  );

  // The merge keeps the better-named span end, so the listing's feed ID is dropped.
  it.each(
    bothOrders<GenericAlert>(
      { ...copy, fromStationId: "feed-quarry", toStationId: "feed-quarry" },
      { ...targeted, fromStationId: "Junction", toStationId: "Junction" },
    ),
  )("keeps a span end the merge drops, $order", ({ copies }) => {
    expect(read(interpret(copies).alerts, "quarry")).toEqual({
      status: "No Service",
      cards: 1,
      dot: "severe",
    });
  });

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "keeps the scope through a later directional copy, $order",
    ({ copies }) => {
      const directional = {
        ...targeted,
        id: "works-again",
        targets: targeted.targets.map((target) => ({ ...target })),
      };
      const { alerts } = interpret([...copies, directional]);

      expect(alerts).toHaveLength(1);
      expect(read(alerts, "orchard").status).toBe("No Service");
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "still folds a placeholder twin into the merged text notice, $order",
    ({ copies }) => {
      const twin = {
        ...targeted,
        id: "machine",
        title: "Transit Alert",
        affectedStations: listing.affectedStations,
      };
      const { alerts } = interpret([
        ...copies.map((entry) => ({ ...entry, description: "Buses replace trains." })),
        twin,
      ]);

      expect(alerts.map(({ id }) => id)).toEqual(["works"]);
      expect(read(alerts, "orchard").status).toBe("No Service");
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "does not let an untimed route notice replace the merged closure text, $order",
    ({ copies }) => {
      const untimed = {
        ...targeted,
        id: "untimed",
        description: "Reduced service.",
        effect: "REDUCED_SERVICE",
        startsAt: 0,
      };
      const closure = copies.map((entry) => ({
        ...entry,
        description: "No service.",
        endsAt: NOW + 1_000,
      }));
      const { alerts } = interpret([...closure, untimed]);

      expect(alerts.find(({ id }) => id === "works")?.description).toBe("No service.");
      expect(read(alerts, "orchard").status).toBe("No Service");
    },
  );

  it.each(bothOrders<GenericAlert>(listing, targeted))(
    "keeps the scope of merged untimed copies folded into their timed notice, $order",
    ({ copies }) => {
      const body = { description: "Station closed." };
      const timed = { ...targeted, ...body, endsAt: NOW + 1_000 };
      const untimed = copies.map((entry) => ({ ...entry, ...body, id: "untimed", startsAt: 0 }));
      const { alerts } = interpret([timed, ...untimed]);

      expect(alerts.map(({ id }) => id)).toEqual(["works"]);
      expect(read(alerts, "orchard").status).toBe("No Service");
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

  it.each<[string, Partial<GenericAlert>, AgencyAlert["severity"]]>([
    ["no effect", {}, "normal"],
    ["a bland effect", { effect: "ADDITIONAL_SERVICE" }, "normal"],
    ["restoration wording", { effect: "OTHER_EFFECT", title: "Service has resumed" }, "normal"],
    [
      "one closed platform",
      { effect: "NO_SERVICE", affectedStations: ["orchard-east"] },
      "degraded",
    ],
  ])("raises a notice with %s to a severe suspension", (_, alert, otherwise) => {
    expect(interpret(alert).severity).toBe(otherwise);
    expect(interpret(alert, "severe")).toMatchObject({ kind: "suspension", severity: "severe" });
  });

  it("keeps the published detour label", () => {
    expect(interpret({ effect: "DETOUR" }, "severe")).toMatchObject({
      severity: "severe",
      serviceChange: "detour",
    });
  });

  it.each<[string, Partial<GenericAlert>, Partial<AgencyAlert>]>([
    ["a trip-only notice", { tripScoped: true }, { scope: "trip", severity: "degraded" }],
    ["an upcoming notice", { startsAt: NOW + 60_000 }, { kind: "upcoming", severity: "normal" }],
  ])("leaves %s capped", (_, alert, expected) => {
    expect(interpret(alert, "severe")).toMatchObject(expected);
  });
});
