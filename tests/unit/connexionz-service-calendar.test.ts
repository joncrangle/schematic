import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { toServiceAlerts } from "~/domain/serviceAlerts";
import { decodeConnexionzServiceCalendar } from "~/infrastructure/realtime/connexionzServiceCalendarParser";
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

  it("leaves a route named in the wording network-wide when the agency declares none", () => {
    expect(toServiceAlerts(interpret("Route 9 service suspended", ""))).toMatchObject([
      { scope: "systemwide", severity: "severe" },
    ]);
  });
});
