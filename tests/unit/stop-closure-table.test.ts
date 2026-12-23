import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeStopClosureTable } from "~/infrastructure/realtime/stopClosureTableParser";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
type Case = {
  name: string;
  html: string;
  routeNames?: Record<string, string[]>;
  notices?: Omit<GenericAlert, "updatedAt">[];
  /** The daemon's JSON output for the same page. */
  wire?: unknown[];
  error?: boolean;
};
const contract: { cases: Case[] } = JSON.parse(
  readFileSync(new URL("../fixtures/stop-closure-table/contract.json", import.meta.url), "utf8"),
);
const expectedAlerts = (notices: NonNullable<Case["notices"]>) =>
  notices.map((notice) => ({ ...notice, updatedAt: 1234 }));
describe("stop closure table", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    expect(
      decodeStopClosureTable(
        entry.html,
        "https://example.test/status",
        1234,
        "America/Regina",
        entry.routeNames,
      ).alerts,
    ).toEqual(expectedAlerts(entry.notices!));
  });
  it.each(contract.cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() =>
      decodeStopClosureTable(
        entry.html,
        "https://example.test/status",
        1234,
        "America/Regina",
        entry.routeNames,
      ),
    ).toThrow();
  });
});

it("resolves explicit public codes through pinned identities for web notices", async () => {
  const Effect = await import("effect/Effect");
  const { fetchAgencyAlerts } = await import("~/infrastructure/realtime/fetchAgencyAlerts");
  const html = contract.cases[0].html;
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      now: () => Date.parse("2027-01-11T12:00:00Z"),
      timeZone: "America/Regina",
      sources: [
        {
          type: "web",
          parser: "stop-closure-table",
          url: "https://sample.test/closures",
          routeNames: { R7: ["7"] },
        },
      ],
      fetch: (async () => new Response(html)) as typeof fetch,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["R7"]),
          stopIds: new Set(["PLATFORM"]),
          stopsByCode: new Map([["42", ["PLATFORM"]]]),
        }),
      stationIndex: [
        {
          id: "hub",
          schematicId: "hub",
          name: "Hub",
          lat: 52,
          lon: -113,
          lines: ["R7"],
          platformIds: ["PLATFORM"],
        },
      ],
    }),
  );
  expect(snapshot.alerts).toEqual([
    expect.objectContaining({
      scope: "station",
      severity: "severe",
      affectedStations: [{ stationId: "hub", stationName: "Hub" }],
    }),
  ]);
});
