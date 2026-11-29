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
describe("disruption details table", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decodeDisruptionDetailsTable(
      entry.html,
      "https://example.test/status",
      1234,
      "America/Edmonton",
      entry.routeNames,
    );
    expect(feed.alerts).toEqual(
      entry.notices!.map((notice) => ({
        title: notice.title,
        startsAt: notice.startsAt,
        ...(notice.endsAt === undefined ? {} : { endsAt: notice.endsAt }),
        routeIds: notice.routeIds,
        ...(notice.stationIds.length
          ? {
              affectedStations: notice.stationIds,
              targets: notice.stationIds.map((stopId) => ({ stopId })),
            }
          : {}),
        id: `https://example.test/status#${notice.title}`,
        updatedAt: 1234,
      })),
    );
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
