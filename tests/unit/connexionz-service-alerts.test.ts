import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { normalizeConnexionzServiceAlerts } from "~/infrastructure/realtime/connexionzServiceAlerts";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

interface Case {
  readonly name: string;
  readonly projectTag: number;
  readonly timeZone: string;
  readonly routeIds: readonly string[];
  readonly payload: unknown;
  readonly expected?: unknown;
}

const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/connexionz-service-alerts/contract.json", import.meta.url),
    "utf8",
  ),
) as { readonly valid: readonly Case[]; readonly invalid: readonly Case[] };
const read = (entry: Case) =>
  normalizeConnexionzServiceAlerts(entry.payload, {
    projectTag: entry.projectTag,
    timeZone: entry.timeZone,
    routeIds: new Set(entry.routeIds),
  });

describe("Connexionz service alerts", () => {
  it.each(contract.valid)("$name", (entry) => {
    expect(read(entry)).toEqual(entry.expected);
  });

  it.each(contract.invalid)("rejects $name", (entry) => {
    expect(() => read(entry)).toThrow();
  });
});

describe("a declared Connexionz service alert source", () => {
  const snapshot = (body: unknown, routeIds?: readonly string[]) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          {
            type: "json",
            parser: "connexionz-service-alerts",
            projectTag: 7,
            url: "https://boards.test/api/transit/ServiceAlert",
          },
        ],
        fetch: (async () => Response.json(body)) as typeof fetch,
        now: () => Date.parse("2027-01-12T20:18:00Z"),
        timeZone: "America/Los_Angeles",
        ...(routeIds
          ? {
              getSourceAgencyScope: () =>
                Effect.succeed({
                  agencyIds: new Set<string>(),
                  routeIds: new Set(routeIds),
                  stopIds: new Set<string>(),
                  routesByShortName: new Map(),
                  stopsByCode: new Map(),
                }),
            }
          : {}),
      }),
    );
  const board = (alerts: unknown[]) => ({ Projects: [{ Tag: 7, Alerts: alerts }] });

  it("never reads an empty board as all clear", async () => {
    expect(await snapshot(board([]))).toMatchObject({ freshness: "stale", alerts: [] });
  });
});
