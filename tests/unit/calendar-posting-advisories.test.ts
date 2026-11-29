import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { decodeCalendarPostingAdvisories } from "~/infrastructure/realtime/calendarPostingAdvisoriesParser";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";

interface Case {
  readonly name: string;
  readonly html: string;
  readonly routeNames?: Readonly<Record<string, readonly string[]>>;
  readonly partial?: boolean;
  readonly notices?: readonly {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly category: string;
    readonly routeIds: readonly string[];
    readonly startsAt: number;
    readonly endsAt?: number;
  }[];
  /** The daemon's JSON output for the same page. */
  readonly wire?: readonly unknown[];
  readonly error?: boolean;
}

const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/calendar-posting-advisories/contract.json", import.meta.url),
    "utf8",
  ),
) as { readonly timeZone: string; readonly cases: readonly Case[] };

const decode = (entry: Case) =>
  decodeCalendarPostingAdvisories(
    entry.html,
    "https://example.test/alerts",
    1_234,
    contract.timeZone,
    entry.routeNames,
  );

describe("calendar posting advisories", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry);

    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: entry.partial ?? false,
      alerts: entry.notices!.map((notice) => ({
        ...notice,
        sourceFields: { category: notice.category },
        updatedAt: 1_234,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => !entry.error))(
    "keeps scope and periods through the daemon wire shape: $name",
    async (entry) => {
      const feed = await Effect.runPromise(decodeGenericJsonAlertFeed(entry.wire, 1_234));

      expect(
        feed.alerts.map(({ id, routeIds, startsAt, endsAt }) => ({
          id,
          routeIds,
          startsAt,
          endsAt,
        })),
      ).toEqual(
        entry.notices!.map(({ id, routeIds, startsAt, endsAt }) => ({
          id,
          routeIds,
          startsAt,
          endsAt,
        })),
      );
    },
  );

  it.each(contract.cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });
});
