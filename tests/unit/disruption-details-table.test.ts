import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { decodeDisruptionDetailsTable } from "~/infrastructure/realtime/disruptionDetailsTableParser";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";

type Case = {
  name: string;
  html: string;
  routeNames?: Record<string, string[]>;
  error?: boolean;
  notices?: {
    title: string;
    startsAt: number;
    endsAt?: number;
    routeIds: string[];
    stationIds: string[];
  }[];
  /** The daemon's JSON output for the same page. */
  wire?: unknown[];
};
const contract: { cases: Case[] } = JSON.parse(
  readFileSync(
    new URL("../fixtures/disruption-details-table/contract.json", import.meta.url),
    "utf8",
  ),
);
const expectedAlerts = (notices: NonNullable<Case["notices"]>) =>
  notices.map(({ stationIds, ...notice }) => ({
    ...notice,
    // Explicit so that matching also rejects scope the page never published.
    description: undefined,
    stopScoped: undefined,
    effect: undefined,
    affectedStations: stationIds.length ? stationIds : undefined,
    targets: stationIds.length ? stationIds.map((stopId) => ({ stopId })) : undefined,
    id: `https://example.test/status#${notice.title}`,
    updatedAt: 1234,
  }));
describe("disruption details table", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decodeDisruptionDetailsTable(
      entry.html,
      "https://example.test/status",
      1234,
      "America/Edmonton",
      entry.routeNames,
    );
    expect(feed.alerts).toEqual(expectedAlerts(entry.notices!));
  });
  it.each(contract.cases.filter((entry) => !entry.error))(
    "keeps scope and periods through the daemon wire shape: $name",
    async (entry) => {
      const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(entry.wire, 1234));

      expect(
        feed.alerts.map(({ title, routeIds, startsAt, endsAt }) => ({
          title,
          routeIds,
          startsAt,
          endsAt,
        })),
      ).toEqual(
        entry.notices!.map(({ title, routeIds, startsAt, endsAt }) => ({
          title,
          routeIds,
          startsAt,
          endsAt,
        })),
      );
      expect(feed.alerts).toMatchObject(expectedAlerts(entry.notices!));
    },
  );
  it.each(contract.cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() =>
      decodeDisruptionDetailsTable(
        entry.html,
        "https://example.test/status",
        1234,
        "America/Edmonton",
        entry.routeNames,
      ),
    ).toThrow();
  });
});
