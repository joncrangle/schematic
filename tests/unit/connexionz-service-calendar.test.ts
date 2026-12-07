import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toServiceAlerts } from "~/domain/serviceAlerts";
import { decodeConnexionzServiceCalendar } from "~/infrastructure/realtime/connexionzServiceCalendarParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { makeStationSchematic } from "../helpers/agency-fixtures";

interface Case {
  readonly name: string;
  readonly html: string;
  readonly routeNames?: Readonly<Record<string, readonly string[]>>;
  readonly partial?: boolean;
  readonly notices?: readonly Partial<GenericAlert>[];
  readonly error?: boolean;
}

const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/connexionz-service-calendar/contract.json", import.meta.url),
    "utf8",
  ),
) as {
  readonly source: string;
  readonly timeZone: string;
  readonly now: number;
  readonly cases: readonly Case[];
};
const decode = (html: string, routeNames?: Case["routeNames"]) =>
  decodeConnexionzServiceCalendar(
    html,
    contract.source,
    contract.now,
    contract.timeZone,
    routeNames,
  );

describe("Connexionz service calendar", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry.html, entry.routeNames);

    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: entry.partial,
      alerts: entry.notices!.map((notice) => ({
        ...notice,
        sourceFields: { category: notice.category },
        updatedAt: contract.now,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => entry.error))("rejects: $name", (entry) => {
    expect(() => decode(entry.html, entry.routeNames)).toThrow();
  });
});

const board = (route: string, detail: string) =>
  `<!DOCTYPE html><html><body><table class="tableAmendment"><tr><th>Date</th><th>Service</th></tr><tfoot><tr><td colspan="2">No service amendments at present.</td></tr></tfoot></table><table class="tableAlert"><tr><th>Routes</th><th>Detail</th></tr><tr><td>${route}</td><td><b>${detail}</b></td></tr></table></body></html>`;

describe("service calendar notices rated by category", () => {
  const routeNames = { "7": ["7"], "9": ["9"] };
  const interpret = (detail: string, route = "9", names?: typeof routeNames) =>
    interpretSnapshot(decode(board(route, detail), names), {
      agencyId: "sample",
      now: contract.now,
      lineIds: ["7", "9"],
      schematic: makeStationSchematic(["Cedar Park Station", "Elm Street Station"]),
      rules: [
        {
          match: {
            sourceField: "category",
            sourceValue: "Service calendar",
            excludeEffects: ["DETOUR"],
          },
          result: { kind: "suspension", severity: "severe" },
        },
        {
          match: { effects: ["DETOUR"] },
          result: { kind: "delay", severity: "degraded", serviceChange: "detour" },
        },
      ],
    }).alerts;

  it.each(["Buses will skip this stop", "Holiday timetable"])(
    "shows '%s' as a severe systemwide disruption",
    (detail) => {
      expect(toServiceAlerts(interpret(detail))).toMatchObject([
        { scope: "systemwide", severity: "severe" },
      ]);
    },
  );

  it.each([
    "Route 9 detour",
    "Stop closed for construction",
    "Buses rerouted via Sample Avenue",
    "Route 9 stop closures during construction",
  ])("rates '%s' as a degraded detour, not a suspension", (detail) => {
    expect(toServiceAlerts(interpret(detail))).toMatchObject([
      { severity: "degraded", kind: "delay" },
    ]);
  });

  it.each([
    "Route 9 detour: service suspended",
    "Construction closes the route, trips cancelled",
    "No service on Quarry Road during construction",
    "Buses not running past Elm Street Station while the road is reconstructed",
  ])("keeps '%s' severe", (detail) => {
    expect(toServiceAlerts(interpret(detail))).toMatchObject([{ severity: "severe" }]);
  });

  it.each([
    { detail: "Rt 7 stop closure during construction", cell: "7", lines: ["7"] },
    { detail: "Detour for Routes 7 and 9", cell: "", lines: ["7", "9"] },
  ])("scopes '$detail' to the routes it names", ({ detail, cell, lines }) => {
    const alerts = toServiceAlerts(interpret(detail, cell, routeNames));

    expect(alerts.map((alert) => alert.scope)).toEqual(["line"]);
    expect(alerts.flatMap((alert) => alert.badges.map((badge) => badge.name))).toEqual(lines);
  });

  it.each([
    "Holiday timetable",
    "Detour for all routes, including Route 9",
    "Route 40 detour",
    "Route 9 service suspended",
    "No service except Route 9",
  ])("keeps '%s' network-wide beside declared route names", (detail) => {
    expect(toServiceAlerts(interpret(detail, "", routeNames))).toMatchObject([
      { scope: "systemwide" },
    ]);
  });

  it("leaves a route named in the wording network-wide when the agency declares none", () => {
    expect(toServiceAlerts(interpret("Route 9 service suspended", ""))).toMatchObject([
      { scope: "systemwide", severity: "severe" },
    ]);
  });

  it.each([
    "No service between Cedar Park Station and Elm Street Station",
    "Escalator work at Elm Street Station - all service suspended",
    "No service at this stop",
    "No service at stop #12",
    "No service at Cedar Park Station",
  ])("keeps '%s' severe and network-wide", (detail) => {
    expect(interpret(detail, "")).toMatchObject([{ scope: "network", severity: "severe" }]);
  });
});

describe("service calendar freshness", () => {
  const alertFeed = "https://example.test/alerts";
  const snapshot = (calendar: string) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          { type: "gtfs-rt", url: alertFeed, format: "json" },
          { type: "web", parser: "connexionz-service-calendar", url: contract.source },
        ],
        fetch: (async (input: RequestInfo | URL) =>
          new Response(
            String(input) === alertFeed
              ? JSON.stringify({
                  header: { gtfs_realtime_version: "2.0", timestamp: contract.now / 1000 },
                  entity: [],
                })
              : calendar,
          )) as typeof fetch,
        now: () => contract.now,
        timeZone: contract.timeZone,
      }),
    );
  const readable = board("9", "Holiday timetable");

  it.each([
    { calendar: readable, state: "a readable", freshness: "live" },
    { calendar: readable.slice(0, -20), state: "a cut-off", freshness: "stale" },
    { calendar: "<html><body></body></html>", state: "an unrecognized", freshness: "stale" },
  ])("reads $state calendar as $freshness", async ({ calendar, freshness }) => {
    await expect(snapshot(calendar)).resolves.toMatchObject({ freshness });
  });
});
