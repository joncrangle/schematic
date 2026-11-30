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
const decode = (html: string) =>
  decodeConnexionzServiceCalendar(html, contract.source, contract.now, contract.timeZone);

describe("Connexionz service calendar", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry.html);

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
    expect(() => decode(entry.html)).toThrow();
  });
});

const board = (route: string, detail: string) =>
  `<!DOCTYPE html><html><body><table class="tableAmendment"><tr><th>Date</th><th>Service</th></tr><tfoot><tr><td colspan="2">No service amendments at present.</td></tr></tfoot></table><table class="tableAlert"><tr><th>Routes</th><th>Detail</th></tr><tr><td>${route}</td><td><b>${detail}</b></td></tr></table></body></html>`;

describe("service calendar notices rated by category", () => {
  const interpret = (detail: string, route = "9") =>
    interpretSnapshot(decode(board(route, detail)), {
      agencyId: "sample",
      now: contract.now,
      lineIds: ["7", "9"],
      schematic: makeStationSchematic(["Cedar Park Station", "Elm Street Station"]),
      rules: [
        {
          match: { sourceField: "category", sourceValue: "Service calendar" },
          result: { kind: "suspension", severity: "severe" },
        },
      ],
    }).alerts;

  it.each(["Buses will skip this stop", "Route 9 detour", "Holiday timetable"])(
    "shows '%s' as a severe systemwide disruption",
    (detail) => {
      expect(toServiceAlerts(interpret(detail))).toMatchObject([
        { scope: "systemwide", severity: "severe" },
      ]);
    },
  );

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
