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
    ["1 and 2 trains are not running on January 3", ["1", "2", "3"], ["1", "2"]],
    [
      "From December 31, 2026 to January 1 and 2 trains are suspended",
      ["31", "1", "2"],
      ["1", "2"],
    ],
    [
      "Routes 5 and 10 PM trips are suspended between 1 and 3 pm",
      ["5", "10", "1", "3"],
      ["5", "10"],
    ],
    ["At this stop 62 is suspended; stops 7, 8 and 9 are closed", ["62", "7", "8", "9"], ["62"]],
    ["10 Main Street buses detour at 12 Main Street", ["10", "12"], ["10"]],
    ["62-10 minute delays; 5-15 minute waits", ["62", "10", "5", "15"], ["62"]],
    ["The 7 is suspended; taxis are $1.50", ["7", "1", "50"], ["7"]],
  ])("reads only the routes among the numbers of '%s'", (title, routeIds, named) => {
    const alerts = [makeAlert({ title, description: title, affectedRouteIds: ["99"] })];
    const matched = routeIds.filter((id) => matchAlertsForSubscribedRoute(id, alerts).length > 0);
    expect(matched).toEqual(named);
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
