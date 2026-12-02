import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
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

  it("does not reclassify severe-looking prose without interpreted semantics", () => {
    const presentation = classifySurfaceAlert(
      makeAlert({
        title: "Service suspended and detoured",
        kind: "delay",
        severity: "degraded",
      }),
    );

    expect(presentation.severity).toBe("degraded");
    expect(presentation.label).toBe("Delay");
  });
});

describe("parseDirectionalScope", () => {
  it("parses explicit eastbound bound form", () => {
    expect(parseDirectionalScope(makeAlert({ title: "97 Yonge: Eastbound delays" }))).toBe(
      "eastbound",
    );
  });

  it("parses the EB abbreviation", () => {
    expect(parseDirectionalScope(makeAlert({ description: "EB service disruption" }))).toBe(
      "eastbound",
    );
  });

  it("parses a direction word when it explicitly modifies bound", () => {
    expect(parseDirectionalScope(makeAlert({ title: "Westbound delays on 504 King" }))).toBe(
      "westbound",
    );
  });

  it("treats explicit both-directions text as both", () => {
    expect(
      parseDirectionalScope(makeAlert({ title: "510 Spadina: Delays in both directions" })),
    ).toBe("both");
  });

  it("treats an east-west pair as both", () => {
    expect(
      parseDirectionalScope(makeAlert({ title: "504 King: East and west delays reported" })),
    ).toBe("both");
  });

  it("defaults to both when no direction is mentioned", () => {
    expect(parseDirectionalScope(makeAlert({ title: "97 Yonge: General delays" }))).toBe("both");
  });

  it("does not treat bounded words like 'bus' as a compass hit", () => {
    expect(parseDirectionalScope(makeAlert({ title: "Bus detour on 97 Yonge" }))).toBe("both");
  });

  it("parses the WB abbreviation as westbound", () => {
    expect(parseDirectionalScope(makeAlert({ description: "WB disruption on 504" }))).toBe(
      "westbound",
    );
  });

  it("treats east/west slash form as both", () => {
    expect(
      parseDirectionalScope(makeAlert({ title: "504 King: east/west service affected" })),
    ).toBe("both");
  });

  it("parses 'North' from a NextBus-style headsign in the title", () => {
    expect(
      parseDirectionalScope(makeAlert({ title: "North - 510 Spadina towards Spadina Station" })),
    ).toBe("northbound");
  });

  it("parses NB abbreviation as northbound", () => {
    expect(parseDirectionalScope(makeAlert({ description: "NB delays on 97 Yonge" }))).toBe(
      "northbound",
    );
  });

  it("parses SB abbreviation as southbound", () => {
    expect(parseDirectionalScope(makeAlert({ description: "SB delays on 97 Yonge" }))).toBe(
      "southbound",
    );
  });

  it.each([
    ["French southbound phrase", "Retards en direction du sud sur la ligne 97", "southbound"],
    ["French abbreviated southbound phrase", "Service interrompu en direction sud", "southbound"],
    ["French abbreviated northbound phrase", "Service interrompu en direction nord", "northbound"],
    ["French abbreviated eastbound phrase", "Service interrompu en direction est", "eastbound"],
    ["French abbreviated westbound phrase", "Service interrompu en direction ouest", "westbound"],
    ["French eastbound phrase with straight apostrophe", "Détour vers l'est", "eastbound"],
    ["French eastbound phrase with curly apostrophe", "Détour vers l’est", "eastbound"],
    ["French westbound phrase", "Retards en direction de l'ouest", "westbound"],
    ["French northbound phrase", "Service dévié vers le nord", "northbound"],
    ["French explicit both-directions phrase", "Service touché dans les deux sens", "both"],
    ["French north-south pair", "Travaux sur l'axe nord-sud", "both"],
    ["English eastbound phrase remains supported", "Eastbound delays on route 97", "eastbound"],
  ] as const)("recognizes %s", (_label, title, expected) => {
    expect(parseDirectionalScope(makeAlert({ title }))).toBe(expected);
  });

  it.each([
    ["a station name containing a compass word", "Detour near Dundas West Station"],
    ["a place name containing north", "Delays at North York Centre"],
    ["an unqualified compass word", "West delays on 504 King"],
    ["French copula est", "Le service est interrompu près de la station centrale"],
    ["French intercardinal southwest", "Service interrompu vers le sud-ouest"],
    ["French intercardinal northeast", "Service interrompu en direction du nord-est"],
    ["a malformed French east phrase", "Le service est ralenti en direction estival"],
    ["a malformed French south phrase", "Travaux vers sud sur la ligne 97"],
    ["a southern location", "Travaux au sud de la station centrale"],
    ["a station name containing sud", "Détour près de Sudbury Station"],
    ["an English partial compass word", "Delay near Eastwood Station"],
  ] as const)("does not infer a directional scope from %s", (_label, title) => {
    expect(parseDirectionalScope(makeAlert({ title }))).toBe("both");
  });

  it.each([
    ["a heading phrase", "Route 97 heading west", "westbound"],
    ["a travel phrase", "Route 97 is travelling east", "eastbound"],
    ["a hyphenated bound word", "East-bound service on Route 97", "eastbound"],
    ["spacing within a bound phrase", "East  bound service on Route 97", "eastbound"],
    ["a NextBus direction title", "North - 510 Spadina towards Spadina Station", "northbound"],
  ] as const)("recognizes %s as directional", (_label, title, expected) => {
    expect(parseDirectionalScope(makeAlert({ title }))).toBe(expected);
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

  it("does not mutate the input array", () => {
    const input = [makeAlert({ id: "a" }), makeAlert({ id: "b" })];
    const originalOrder = input.map((a) => a.id);
    sortSurfaceAlerts(input);
    expect(input.map((a) => a.id)).toEqual(originalOrder);
  });
});

describe("toggleAlertId", () => {
  it.each([
    ["adds an absent id", new Set(["a"]), "b", ["a", "b"]],
    ["removes a present id", new Set(["a", "b"]), "a", ["b"]],
    ["adds an id to an empty set", new Set(), "only", ["only"]],
  ])("%s", (_label, input, id, expected) => {
    const next = toggleAlertId(input as Set<string>, id);
    expect(next).toEqual(new Set(expected));
  });

  it("returns a fresh set, never mutating its input, and toggling twice round-trips", () => {
    const input = new Set(["x"]);
    const added = toggleAlertId(input, "y");
    expect(added).not.toBe(input);
    expect(input.has("y")).toBe(false);

    const removed = toggleAlertId(added, "y");
    expect([...removed]).toEqual(["x"]);
  });
});

describe("matchAlertsForRoute boundary matching and accessibility filtering", () => {
  it.each([
    ["start of title", "97 Yonge: Construction delays", "97", true],
    ["end of title/string", "Delay on the 25", "25", true],
    ["explicit 'route N' form", "Heavy traffic on route 97", "97", true],
    ["followed by mode suffix", "25 bus detour via Lawrence", "25", true],
    ["embedded inside larger number", "125 Don Mills Rd: Construction delays", "25", false],
    ["multi-route corridor substring", "506/106 Carlton: Signal issue", "6", false],
    ["3-digit prefix overlap", "141 Downview: Buses rerouted", "41", false],
    ["1510 vs 510", "1510 Don Mills: Bus rerouted", "510", false],
    ["a longer labeled route", "Route 95 detour", "9", false],
    ["a street ordinal", "Stop moved to 8TH AVE", "8", false],
    ["another street ordinal", "No service on 21st between stops", "21", false],
    ["a bay label", "Stops on 5th Ave - BAY 5 will not be served", "5", false],
    ["a numbered bay label", "Board at Bay #12", "12", false],
    ["a route beside its own ordinal street", "Route 8 detour via 8th Ave", "8", true],
    ["a destination ending in bay", "57 Crystal Bay\n61 Northside detour", "61", true],
    ["a branch letter", "14a short turn", "14", true],
    ["a route label glued to a prefixed id", "RouteN7 detour", "N7", true],
    ["a longer prefixed id", "SIM1 buses detoured", "M1", false],
    ["a glued word after a lettered id", "XM3 and M3Cand more detoured", "M3C", true],
    ["a number opening the description", "Detour at Crystal Bay", "5", true, "5 buses detoured"],
    ["a plural route label glued to a prefixed id", "RoutesN7 detoured", "N7", true],
    ["a short route label glued to a prefixed id", "RtN1 detoured", "N1", true],
    ["a bus label glued to a prefixed id", "BusN1 detoured", "N1", true],
    ["another longer prefixed id", "BXM1 buses detoured", "M1", false],
    ["a labelled route glued to a street name", "Route 5St. Clair closed", "5", true],
    ["a plural label glued to a street name", "Routes 4 and 5St. Clair closed", "5", true],
    ["an abbreviated label glued to a street name", "Rte 5St. Clair closed", "5", true],
    ["an unlabelled id with a foreign suffix", "Detour on 5St. Clair", "5", true],
    ["a place name ending in bay", "North Bay 3 suspended", "3", true],
    ["a clock time after bay", "Thunder Bay 2:30 trip cancelled", "2", false],
    ["a bay label opening the description", "Stop change", "2", false, "Bay 2 is closed"],
    ["a station bay label", "Fictional Station Bay: 6 closed", "6", false],
    ["a transit centre bay label", "Fictional Transit Centre Bay - 4", "4", false],
    ["the first of two bays", "Buses leave from Bays 5 and 6", "5", false],
    ["the second of two bays", "Buses leave from Bays 5 and 6", "6", false],
    ["an id glued after a route number and a connector", "M2andM3 detour", "M3", true],
    ["a labelled list joined by a glued connector", "RoutesN1andN2 detoured", "N2", true],
    ["a branch letter before a glued connector", "N1XandN2 detoured", "N2", true],
    ["an id glued after a standalone connector", "andN7 detoured", "N7", true],
    ["a shuttle label glued to a prefixed id", "ShuttleN7 detour", "N7", true],
    ["a plural shuttle label glued to a prefixed id", "ShuttlesN7 detour", "N7", true],
    ["a word ending in a connector", "BrandM1 buses detoured", "M1", false],
    ["a prefixed id after a glued connector", "M2andSIM1 detoured", "M1", false],
    ["an id glued after a multi-letter branch", "Q4XYZandQ20 detoured", "Q20", true],
    ["a route after a single bay and a connector", "Board at Bay 3 and 12 detour", "12", true],
    ["a number after a single bay and an ampersand", "Board at Bay 5 & 6", "6", true],
    ["a route after a bay pair and a comma", "From Bays 5 and 6, and 7 is detoured", "7", true],
    ["a route after a second connector", "From Bays 5 and 6 and 12 detour", "12", true],
    ["a route ending an unclosed bay list", "Terminal Bays 1, 2, 3, 504 detour", "504", true],
    ["a route after one bay and a serial comma", "From Bays 5, and 7 detoured", "7", true],
    ["a lettered route closing a bay-like list", "From Bays 1, 2 and 99B", "99B", true],
    ["a short lettered route closing a bay-like list", "From Bays 1, 2 and 7A", "7A", true],
    ["a long number inside a bay-like list", "From Bays 1, 504 and 505", "504", true],
    ["a long number after another long number", "From Bays 1, 504 and 505", "505", true],
    ["a long number closing a bay-like list", "From Bays 5, 6 and 504", "504", true],
    ["a number leading a list with a lettered item", "From Bays 5, 7A and 9", "5", true],
    ["a number leading an unclosed list with a long number", "From Bays 5, 504", "5", true],
    ["a route after a glued connector and a comma", "From Bays 5and, 7 and 9", "7", true],
    ["a route closing a list after a glued connector", "From Bays 5and, 7 and 9", "9", true],
    ["a bay pair joined without spaces", "Buses leave from Bays 5and6", "6", false],
    ["a two-digit bay", "Buses leave from Bays 11, 12 and 14", "14", false],
    ["the middle of a bay list", "Buses leave from Bays 5, 6 and 7", "6", false],
    ["the end of a bay list", "Buses leave from Bays 5, 6 and 7", "7", false],
    ["the end of a serial-comma bay list", "Buses leave from Bays 5, 6, and 7", "7", false],
    ["a route after a bay list", "Buses leave from Bays 5 and 6; Route 7 detoured", "7", true],
    ["a route after a comma following one bay", "Board at Bay 5, 7 detoured", "7", true],
    ["a route after a comma closing a bay list", "From Bays 5 and 6, 7 detoured", "7", true],
    ["a letter route inside a longer word", "Route C suspended", "D", false],
    ["a letter route inside a plural word", "Buses cancelled", "B", false],
    ["a letter route as a word's first letter", "Detour via Main St", "D", false],
    ["a letter route before an accented letter", "Détour via Main St", "D", false],
    ["a letter route after an accented letter", "Zémo delayed", "M", false],
    ["a letter route as a contraction ending", "Don't board here", "T", false],
    ["a letter route as a typographic contraction ending", "It’s closed", "S", false],
    ["a letters-only id after a French elision", "Transport avec l'Aqua des Monts", "aqua", true],
    ["a letter route after a French elision", "Suspension de l'S ce soir", "S", true],
    ["a letter route after another French elision", "Retard d'M ce matin", "M", true],
    ["a two-letter id after a French elision", "Détour de l'RE ce soir", "RE", true],
    ["a letter route after a long French elision", "Jusqu'T est fermée", "T", true],
    ["a letter route after a French negation", "Ce n'T plus desservi", "T", true],
    ["a possessive on a contraction-set id", "Route S's schedule", "S", true],
    ["a contraction ending after I", "I'm waiting for the bus", "M", false],
    ["a contraction ending after a pronoun", "We'd like to know", "D", false],
    ["a contraction ending after you", "You're late", "RE", false],
    ["a contraction ending after a plural", "They've left", "VE", false],
    ["a contraction ending after a name", "Tom'll wait here", "LL", false],
    ["a letter route glued to a digit", "D2 buses detoured", "D", false],
    ["a letter route after a digit", "Route 2D detoured", "D", false],
    ["a labelled letter route", "Route D suspended", "D", true],
    ["a letter route followed by a mode", "D line suspended", "D", true],
    ["a hyphenated letter route", "D-Line suspended", "D", true],
    ["a bracketed letter route", "Service on (D) resumes", "D", true],
    ["the first of a slashed pair", "D/E trains delayed", "D", true],
    ["the second of a slashed pair", "D/E trains delayed", "E", true],
    ["a letter route opening the text", "D delayed", "D", true],
    ["a letter route closing the text", "Delays on D", "D", true],
    ["a letter route ending a sentence", "Delays on D.", "D", true],
    ["a possessive letter route", "D's service is delayed", "D", true],
    ["a lowercase letter route", "route d detoured", "D", true],
    ["a letter route after a colon", "Alert:D suspended", "D", true],
    ["a letters-only id inside a longer word", "Horizon closed", "zon", false],
    ["a letters-only id opening a longer word", "Reduced service", "red", false],
    ["a letters-only id as a whole word", "ZON trains delayed", "zon", true],
    ["a letters-only id before a mode", "Red Line delayed", "red", true],
    ["a letters-only id glued to a digit", "Red2 detoured", "red", false],
    ["a short number inside a longer number", "Route 10 detour", "1", false],
    ["a two-digit number inside a longer number", "Route 120 detour", "12", false],
    ["a lettered number inside a longer number", "Route 120A detour", "12A", false],
    ["a glued compound of a word id", "Redline delayed", "red", false],
    ["a letter route before a Han particle", "D線が運休", "D", true],
    ["a letter route between Han characters", "地铁D线暂停", "D", true],
    ["a letter route before Han and a number", "D号线停运", "D", true],
    ["a letter route before a Hangul word", "D노선 운행 중단", "D", true],
    ["a letter route after katakana", "ラインD", "D", true],
    ["a letter route before a hiragana particle", "Dが遅延", "D", true],
    ["a letter route before a Han suffix and a space", "A線 運休", "A", true],
    ["a letter route before a Thai word", "รถ D ล่าช้า", "D", true],
    ["a letter route glued to a Thai word", "รถDล่าช้า", "D", true],
    ["a letter route glued to a Khmer word", "ឡានD យឺត", "D", true],
    ["a letter route glued to a Myanmar word", "ကားDနောက်ကျ", "D", true],
    ["a letter route glued to a digit after Han", "日本語D2", "D", false],
    ["a letter route inside a Latin word beside Han", "地铁Detour暂停", "D", false],
  ])("matches %s correctly: '%s' for route %s -> %s", (...row) => {
    const [, text, routeId, shouldMatch, description = text] = row;
    const alerts = [makeAlert({ title: text, description })];
    const matched = matchAlertsForRoute(routeId, alerts);
    expect(matched.length > 0).toBe(shouldMatch);
  });

  // The self-hosted server runs on Bun, whose regex engine gives up where Node's does not.
  it("reads a route after a very long bay list under Bun", { timeout: 15_000 }, () => {
    const script = `
      import { matchAlertsForRoute } from "./src/domain/surface/surfaceAlerts.ts";
      import { makeAgencyAlert } from "./tests/helpers/fixtures.ts";
      const lists = [
        "at bays " + "1, ".repeat(2000),
        "at bays " + "1 and ".repeat(2000),
        ("at bays " + "1, ".repeat(20) + "and 1 ").repeat(500),
      ];
      const found = lists.map((list) => {
        const title = list + "x route 1";
        return matchAlertsForRoute("1", [makeAgencyAlert({ title })]).length;
      });
      console.log(JSON.stringify(found));
    `;
    const result = spawnSync("bun", ["-e", script], {
      cwd: resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.error, "`bun` did not run to completion (is it on PATH?)").toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([1, 1, 1]);
  });

  it("excludes alerts with kind accessibility even if route number matches", () => {
    const alerts = [
      makeAlert({
        id: "alert-service",
        title: "504 King: Streetcar detour via Queen",
        kind: "delay",
      }),
      makeAlert({
        id: "alert-elevator",
        title:
          "Elevator Alert: Broadview Station - Line 2 to 504 King platform elevator out of service",
        kind: "accessibility",
      }),
    ];
    const matched = matchAlertsForRoute("504", alerts);
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe("alert-service");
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

  it("does not match a route-shaped number in text when structured routeIds attribute the alert elsewhere", () => {
    // Route chips stay strict — a Line 1
    // alert whose text mentions "97" (the fixture's "97 Yonge" title) never
    // surfaces under route 97 via text. Text-rescue lives only on
    // matchAlertsForSubscribedRoute, the favourite/notification seam.
    const alerts = [makeAlert({ id: "subway-1", affectedRouteIds: ["1"] })];
    expect(matchAlertsForRoute("97", alerts)).toHaveLength(0);
  });

  it("matches an attributed alert whose text never mentions the queried route", () => {
    const alerts = [
      makeAlert({
        id: "surface-97",
        title: "Yonge St: Construction delays",
        description: "North of Eglinton",
        affectedRouteIds: ["97"],
      }),
    ];
    const matched = matchAlertsForRoute("97", alerts);
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe("surface-97");
  });

  it("applies the declared route rule to query IDs and stored attribution tokens", () => {
    const normalization = {
      stripPrefix: "rapid",
      extractPattern: "\\b([78])\\b",
    };
    const alerts = [
      makeAlert({
        id: "rapid7-attributed",
        title: "Rapid 7 disruption",
        affectedRouteIds: ["7"],
      }),
      makeAlert({
        id: "rapid8-attributed",
        title: "Rapid 8 disruption",
        affectedRouteIds: ["8"],
      }),
    ];
    expect(matchAlertsForRoute("Rapid 7", alerts, normalization).map((a) => a.id)).toEqual([
      "rapid7-attributed",
    ]);
    expect(matchAlertsForRoute("Rapid 8", alerts, normalization).map((a) => a.id)).toEqual([
      "rapid8-attributed",
    ]);
  });

  it("still falls back to text matching when routeIds is present but empty", () => {
    const alerts = [makeAlert({ id: "unattributed", affectedRouteIds: [] })];
    expect(matchAlertsForRoute("97", alerts)).toHaveLength(1);
  });

  it("excludes an attributed alert via its accessibility kind even when affectedRouteIds match", () => {
    // Equipment outages (elevators, escalators) are always classified
    // kind:"accessibility" by ingest, so the kind check subsumes the old
    // structural equipmentOutages exclusion at the Agency contract boundary.
    const alerts = [
      makeAlert({
        id: "attributed-excluded",
        title: "Service advisory",
        kind: "accessibility",
        affectedRouteIds: ["97"],
      }),
    ];
    expect(matchAlertsForRoute("97", alerts)).toHaveLength(0);
  });
});

describe("whole-word route ids", () => {
  const normalization = {
    wholeWordRouteIds: true,
    aliases: { "RED SATURDAY": "RED", REDHOPPER: "RED" },
  };
  const attributed = (title: string) =>
    makeAlert({ title, description: "", affectedRouteIds: ["BLUE"] });

  it.each([
    ["a word containing it", "Service reduced and detour required", "RED", false],
    ["a word starting with it", "Stops linked to the library", "LINK", false],
    ["a word ending with it", "Evergreen Court closed", "GREEN", false],
    ["a glued number", "Gate RED2 closed", "RED", false],
    ["the word itself", "Red buses detoured", "RED", true],
    ["punctuation around it", "Detour (Red/Blue)", "RED", true],
    ["a variant folded to it", "Red buses detoured", "RED SATURDAY", true],
    ["a variant word that folds to it", "Redhopper buses detoured", "RED", true],
    ["its plural", "All Reds detoured", "RED", true],
    ["a plural ending in es", "Both Oranges detoured", "ORANGE", true],
    ["a plural adding es", "Both Redes detoured", "RED", true],
    ["a plural of a folded variant", "Stop closed for Redhoppers", "RED", true],
    ["its possessive", "Red's stop closed", "RED", true],
    ["its curly possessive", "Redhopper’s stop closed", "RED", true],
    ["a capitalised glued word", "Stop closed for RedExpress riders", "RED", true],
    ["a word that only ends like a plural", "Boards altered across town", "RED", false],
  ])("treats %s: '%s' for route %s -> %s", (_, title, routeId, shouldMatch) => {
    const matched = matchAlertsForSubscribedRoute(routeId, [attributed(title)], normalization);
    expect(matched.length > 0).toBe(shouldMatch);
  });

  it("matches a variant subscription through the folded attribution", () => {
    const alert = makeAlert({ title: "Notice", affectedRouteIds: ["RED"] });
    expect(matchAlertsForRoute("RED SATURDAY", [alert], normalization)).toEqual([alert]);
  });
});

describe("matchAlertsForSubscribedRoute (notification-seam rescue)", () => {
  it("matches an attributed alert whose structured tokens cover the queried route", () => {
    const alerts = [
      makeAlert({ id: "surface-97", title: "Yonge St closure", affectedRouteIds: ["97"] }),
    ];
    const matched = matchAlertsForSubscribedRoute("97", alerts);
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe("surface-97");
  });

  it("rescues a favourited route by title text when structured attribution misses", () => {
    // Notification recall: ingest attributed this severe suspension to route
    // 999 only; the subscriber's favourited 504 appears solely in its title.
    const alerts = [
      makeAlert({
        id: "misattributed-suspension",
        kind: "suspension",
        severity: "severe",
        affectedRouteIds: ["999"],
        title: "504 King: Service suspended both directions",
      }),
    ];
    const matched = matchAlertsForSubscribedRoute("504", alerts);
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe("misattributed-suspension");
  });

  it("keeps chip strictness out of the rescue path: an attributed-miss alert naming the route via elevator text stays excluded", () => {
    // Attribution misses toward route 97 and the text names "97 Yonge", but
    // the accessibility secondary filter must hold on the notification path
    // too — elevator outages never page surface-route subscribers.
    const alerts = [
      makeAlert({
        id: "attributed-elevator",
        affectedRouteIds: ["1"],
        title: "97 Yonge station: Elevator outage on the concourse level",
      }),
    ];
    expect(matchAlertsForSubscribedRoute("97", alerts)).toHaveLength(0);
  });

  it("still text-matches unattributed alerts exactly like the strict matcher", () => {
    const alerts = [makeAlert({ id: "unattributed-delay", affectedRouteIds: [] })];
    expect(matchAlertsForSubscribedRoute("97", alerts)).toHaveLength(1);
  });
});
