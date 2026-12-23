import { describe, expect, it } from "vitest";
import {
  classifySurfaceAlert,
  formatDirectionalChip,
  matchAlertsForRoute,
  matchAlertsForSubscribedRoute,
  parseDirectionalScope,
  sortSurfaceAlerts,
  toggleAlertId,
} from "~/domain/surface/surfaceAlerts";
import { makeAgencyAlert as makeAlert } from "../helpers/fixtures";

const now = Date.now();

describe("classifySurfaceAlert", () => {
  it.each([
    {
      label: "maps severe severity to severe presentation",
      overrides: { severity: "severe" as const },
      severity: "severe" as const,
      labelText: "Delay",
    },
    {
      label: "maps suspension kind to severe even when severity is degraded",
      overrides: { kind: "suspension" as const, severity: "degraded" as const },
      severity: "severe" as const,
      labelText: "Delay",
    },
    {
      label: "classifies a delay as degraded",
      overrides: {},
      severity: "degraded" as const,
      labelText: "Delay",
    },
    {
      label: "labels a detour",
      overrides: {
        serviceChange: "detour" as const,
      },
      severity: "degraded" as const,
      labelText: "Detour",
    },
    {
      label: "keeps severe severity on a detour",
      overrides: {
        severity: "severe" as const,
        serviceChange: "detour" as const,
      },
      severity: "severe" as const,
      labelText: "Detour",
    },
  ] as const)("$label", ({ overrides, severity, labelText }) => {
    const presentation = classifySurfaceAlert(makeAlert(overrides));

    expect(presentation).toMatchObject({
      severity,
      label: labelText,
    });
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
