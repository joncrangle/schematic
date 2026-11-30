import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationRule } from "~/agencies/types";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { decodeConnexionzServiceCalendar } from "~/infrastructure/realtime/connexionzServiceCalendarParser";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";

interface Case {
  readonly name: string;
  readonly html: string;
  readonly partial?: boolean;
  readonly notices?: readonly Partial<GenericAlert>[];
  readonly severities?: readonly string[];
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
  readonly stopNames: Readonly<Record<string, readonly string[]>>;
  readonly rules: readonly AlertInterpretationRule[];
  readonly cases: readonly Case[];
};
const decode = (html: string) =>
  decodeConnexionzServiceCalendar(
    html,
    contract.source,
    contract.now,
    contract.timeZone,
    contract.routeNames,
    contract.stopNames,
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

  it.each(contract.cases.filter((entry) => entry.severities))("rates: $name", (entry) => {
    const feed = decode(entry.html);
    // One notice at a time, so snapshot deduplication cannot hide a rating.
    const rated = feed.alerts.map(
      (alert) =>
        interpretSnapshot(
          { ...feed, alerts: [alert] },
          { agencyId: "fictional", now: alert.startsAt, rules: contract.rules },
        ).alerts[0]?.severity,
    );

    expect(rated).toEqual(entry.severities);
  });

  it.each(contract.cases.filter((entry) => entry.error))("rejects: $name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});
