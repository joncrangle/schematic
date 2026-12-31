import { describe, expect, it } from "vitest";
import {
  classifySurfaceAlert,
  formatDirectionalChip,
  matchAlertsForRoute,
  matchAlertsForSubscribedRoute,
  parseDirectionalScope,
  sortSurfaceAlerts,
  surfaceAlertLabel,
  toggleAlertId,
} from "~/domain/surface/surfaceAlerts";
import { makeAgencyAlert as makeAlert } from "../helpers/fixtures";

const now = Date.now();

describe("classifySurfaceAlert", () => {
  it("shows a suspension as severe even when its severity is degraded", () => {
    const alert = makeAlert({ kind: "suspension", severity: "degraded" });
    expect(classifySurfaceAlert(alert).severity).toBe("severe");
  });
});

describe("surfaceAlertLabel", () => {
  it.each([
    ["Service Suspension", { kind: "suspension", serviceChange: "detour" }],
    ["Stop closure", { kind: "suspension", scope: "station" }],
    ["Detour", { serviceChange: "detour" }],
    ["Service alert", { kind: "information", title: "Main St stop moved" }],
    ["Service alert", { kind: "delay", title: "Main St stop relocated to Elm St" }],
    ["Detour", { kind: "delay", title: "Buses divert via Elm St" }],
    ["Delay", { kind: "delay", title: "Police activity at Main St" }],
    ["Delay", { kind: "information", title: "All buses are running with delays" }],
    ["Service alert", { kind: "information", title: "Stop moved, no delays expected" }],
    ["Delay", { kind: "information", title: "Retards sur la ligne" }],
    ["Delay", { kind: "information", title: "Retrasos en la línea" }],
    ["Service alert", { kind: "delay", title: "La parada estará cerrada" }],
  ] as const)("reads %s from %o", (label, overrides) => {
    expect(surfaceAlertLabel(makeAlert({ description: undefined, ...overrides }))).toBe(label);
  });
});

describe("parseDirectionalScope", () => {
  it("parses the EB abbreviation", () => {
    expect(parseDirectionalScope(makeAlert({ description: "EB service disruption" }))).toBe(
      "eastbound",
    );
  });
});

describe("formatDirectionalChip", () => {
  it("formats all supported scopes as bracket chips", () => {
    expect(formatDirectionalChip("eastbound")).toBe("[Eastbound]");
    expect(formatDirectionalChip("westbound")).toBe("[Westbound]");
    expect(formatDirectionalChip("northbound")).toBe("[Northbound]");
    expect(formatDirectionalChip("southbound")).toBe("[Southbound]");
    expect(formatDirectionalChip("both")).toBe("[Both Directions]");
  });
});

describe("sortSurfaceAlerts", () => {
  it("sorts severe alerts before degraded alerts", () => {
    const severe = makeAlert({ id: "severe_1", severity: "severe" });
    const degraded = makeAlert({ id: "degraded_1", severity: "degraded" });
    expect(sortSurfaceAlerts([degraded, severe]).map((a) => a.id)).toEqual([
      "severe_1",
      "degraded_1",
    ]);
  });

  it("keeps a delay ahead of a newer routine notice", () => {
    const delay = makeAlert({ id: "delay", updatedAt: now - 10_000 });
    const moved = makeAlert({
      id: "moved",
      kind: "information",
      severity: "normal",
      title: "Main St stop moved",
      description: undefined,
      updatedAt: now,
    });
    expect(sortSurfaceAlerts([moved, delay]).map((a) => a.id)).toEqual(["delay", "moved"]);
  });

  it("breaks severity ties by most recently updated first", () => {
    const older = makeAlert({ id: "older_1", updatedAt: now - 10_000 });
    const newer = makeAlert({ id: "newer_1", updatedAt: now });
    expect(sortSurfaceAlerts([older, newer]).map((a) => a.id)).toEqual(["newer_1", "older_1"]);
  });
});

describe("toggleAlertId", () => {
  it("removes a present id", () => {
    const input = new Set(["a", "b"]);

    const expected = ["b"];

    const next = toggleAlertId(input as Set<string>, "a");
    expect(next).toEqual(new Set(expected));
  });
});

describe("matchAlertsForRoute boundary matching and accessibility filtering", () => {
  it.each([
    ["another street ordinal", "No service on 21st between stops", "21", false],
    ["a route after one bay and a serial comma", "From Bays 5, and 7 detoured", "7", true],
    ["a letter route before an accented letter", "Détour via Main St", "D", false],
    ["a letter route after another French elision", "Retard d'M ce matin", "M", true],
    ["a number leading a list with a lettered item", "From Bays 5, 7A and 9", "5", true],
  ])("matches %s correctly: '%s' for route %s -> %s", (...row) => {
    const [, text, routeId, shouldMatch, description = text] = row;
    const alerts = [makeAlert({ title: text, description })];
    const matched = matchAlertsForRoute(routeId, alerts);
    expect(matched.length > 0).toBe(shouldMatch);
  });

  it.each([
    ["Dec 28 - 10 is suspended", ["28", "10"], ["10"]],
    ["January 1 and 2 trains are suspended until January 5", ["1", "2", "5"], ["1", "2"]],
    ["In January 10 will be suspended, from January 7", ["10", "7"], ["10"]],
    ["10 - 3:30 PM trips suspended, as is the 9:45", ["10", "3", "9"], ["10", "3"]],
    ["Buses 5, 10 PM suspended until 7 PM", ["5", "10", "7"], ["5", "10"]],
    ["At this stop 62 has no service. Call 555-123-4567", ["62", "555"], ["62"]],
    [
      "Starting January 10 won't run. Routes 101-102-1034 are out until January 5",
      ["10", "102", "5"],
      ["10", "102"],
    ],
    ["8.5% of riders on 8, and 40 % on 9, are detoured", ["8", "5", "40", "9"], ["8", "9"]],
    ["Detour map: example.test/8%20detour", ["8"], ["8"]],
    // Only a number inside a lettered route the notice is filed under is no route of its own.
    ["AB3 is replaced by AB2", ["3", "2"], ["2"], ["AB3"]],
    ["AB3 and 3 are detoured", ["3"], ["3"], ["AB3"]],
    ["RT3 and N3A are detoured", ["3", "3A", "N3"], ["3", "N3"], ["RT3", "N3A"]],
    [
      "Ligne1, Línea2, No3 et Tram4",
      ["1", "2", "3", "4"],
      ["1", "2", "3", "4"],
      ["Ligne1", "Línea2", "No3", "Tram4"],
    ],
    ["Routes 8,10% fewer trips", ["8", "10"], ["8"]],
    ["Routes 9A, 9B detoured", ["9", "9B"], ["9", "9B"], ["9A"]],
  ])(
    "reads only the routes among the numbers of '%s'",
    (title, routeIds, named, filed = ["99"]) => {
      const alerts = [makeAlert({ title, description: title, affectedRouteIds: filed })];
      const matched = routeIds.filter((id) => matchAlertsForSubscribedRoute(id, alerts).length > 0);
      expect(matched).toEqual(named);
    },
  );

  it.each([
    ["A Line suspended", true],
    ["Delays on the a line of track", true],
    ["Retrasos en la línea a", true],
    ["a/b/g lines are closed", true],
    ["lines b, a and g are closed", true],
    ["a line is closed", true],
    ["Expect a line of cars", false],
    ["a line will form", false],
    ["N Line a.m. trips and a shuttle", false],
  ])("tells a declared A route from the article in '%s': %s", (title, expected) => {
    const alerts = [makeAlert({ title, description: "", affectedRouteIds: ["B"] })];
    const matched = matchAlertsForSubscribedRoute("A", alerts, { caseSensitiveRouteIds: ["A"] });
    expect(matched.length > 0).toBe(expected);
  });

  it("requires resolved route attribution for trip-scoped cancellation notices", () => {
    const unresolved = makeAlert({
      id: "unresolved-trip-cancel",
      title: "7:45 PM County Park trips cancelled",
      scope: "trip",
      affectedRouteIds: undefined,
    });
    const resolved = makeAlert({
      id: "resolved-trip-cancel",
      title: "7:45 PM County Park trips cancelled",
      scope: "trip",
      affectedRouteIds: ["12"],
    });

    expect(matchAlertsForRoute("7", [unresolved, resolved])).toEqual([]);
    expect(matchAlertsForRoute("12", [unresolved, resolved]).map((alert) => alert.id)).toEqual([
      "resolved-trip-cancel",
    ]);
    expect(matchAlertsForSubscribedRoute("7", [unresolved, resolved])).toEqual([]);
    expect(
      matchAlertsForSubscribedRoute("12", [unresolved, resolved]).map((alert) => alert.id),
    ).toEqual(["resolved-trip-cancel"]);
  });

  it("does not match a route-shaped number in text when structured routeIds attribute the alert elsewhere", () => {
    // Route chips stay strict — a Line 1
    // alert whose text mentions "97" (the fixture's "97 Yonge" title) never
    // surfaces under route 97 via text. Text-rescue lives only on
    // matchAlertsForSubscribedRoute, the favourite/notification seam.
    const alerts = [makeAlert({ id: "subway-1", affectedRouteIds: ["1"] })];
    expect(matchAlertsForRoute("97", alerts)).toHaveLength(0);
  });

  it("does not put upcoming work into an active route banner", () => {
    const matched = matchAlertsForRoute("97", [
      makeAlert({
        id: "future-97",
        kind: "upcoming",
        lifecycle: "upcoming",
        affectedRouteIds: ["97"],
        title: "97 planned diversion",
      }),
    ]);

    expect(matched).toEqual([]);
  });
});

describe("whole-word route ids", () => {
  const normalization = {
    wholeWordRouteIds: true,
    aliases: { "RED SATURDAY": "RED", REDHOPPER: "RED" },
  };
  const attributed = (title: string) =>
    makeAlert({ title, description: "", affectedRouteIds: ["BLUE"] });

  it("treats a variant word that folds to it: 'Redhopper buses detoured' for route RED -> true", () => {
    const matched = matchAlertsForSubscribedRoute(
      "RED",
      [attributed("Redhopper buses detoured")],
      normalization,
    );
    expect(matched.length > 0).toBe(true);
  });
});
