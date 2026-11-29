import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeConnexionzServiceCalendar } from "~/infrastructure/realtime/connexionzServiceCalendarParser";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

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
  readonly routeNames: Readonly<Record<string, readonly string[]>>;
  readonly cases: readonly Case[];
};
const decode = (html: string) =>
  decodeConnexionzServiceCalendar(
    html,
    contract.source,
    contract.now,
    contract.timeZone,
    contract.routeNames,
  );

describe("Connexionz service calendar", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry.html);

    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: entry.partial,
      alerts: entry.notices!.map((notice) => ({
        ...notice,
        ...(notice.category ? { sourceFields: { category: notice.category } } : {}),
        updatedAt: contract.now,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => entry.error))("rejects: $name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});
