import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { decodeHeadingServiceNotices } from "../../src/infrastructure/realtime/headingServiceNoticesParser";
import { reconcilePublishedRestorations } from "../../src/domain/alerts/publishedRestorations";
import type { AgencyAlert } from "../../src/agencies/types";

type Case = {
  now?: number;
  timeZone?: string;
  publicationReference?: { publicationYear: number; validFrom: string; validThrough: string };
  clearStatementNames?: string[];
  noticeSections?: string[];
  noticeSectionWrappers?: boolean;
  name: string;
  html: string;
  notices?: {
    title: string;
    description: string;
    startsAt?: number;
    periodStartsAt?: number;
    id?: string;
    effect?: string;
    tripScoped?: boolean;
    stopScoped?: boolean;
    updatedAt?: number;
    endsAt?: number;
    activePeriods?: { startsAt?: number; endsAt?: number }[];
    routeIds?: string[];
    affectedStations?: string[];
    targets?: { stopId?: string; routeId?: string; directionText?: string }[];
  }[];
  stopNames?: Record<string, string[]>;
  routeNames?: Record<string, string[]>;
  error?: boolean;
};
const contract: { cases: Case[] } = JSON.parse(
  readFileSync(
    new URL("../fixtures/heading-service-notices/contract.json", import.meta.url),
    "utf8",
  ),
);

describe("heading service notices", () => {
  it.each(contract.cases.filter((entry) => !entry.error))("$name", (entry) => {
    expect(
      decodeHeadingServiceNotices(
        entry.html,
        "https://example.test/board",
        entry.now ?? 1234,
        entry.routeNames,
        entry.stopNames,
        entry.timeZone,
        entry.publicationReference,
        entry.clearStatementNames,
        entry.noticeSections,
        entry.noticeSectionWrappers,
      ).alerts,
    ).toEqual(
      entry.notices!.map(({ periodStartsAt, ...notice }) => ({
        ...notice,
        id:
          notice.id ??
          `https://example.test/board#${notice.updatedAt ?? notice.startsAt ?? ""}${notice.updatedAt === undefined && notice.startsAt === undefined ? "" : "-"}${notice.title}`,
        startsAt: periodStartsAt ?? notice.startsAt ?? 0,
        updatedAt: notice.updatedAt ?? entry.now ?? 1234,
        routeIds: notice.routeIds ?? [],
      })),
    );
  });
  it.each(contract.cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() =>
      decodeHeadingServiceNotices(
        entry.html,
        "https://example.test/board",
        entry.now ?? 1234,
        entry.routeNames,
        entry.stopNames,
        entry.timeZone,
        entry.publicationReference,
        entry.clearStatementNames,
        entry.noticeSections,
        entry.noticeSectionWrappers,
      ),
    ).toThrow();
  });
});

it("keeps an undated archive closure stop-scoped and marks the source stale on later reads", () => {
  const html =
    '<main><div class="service-update"><h4>October 19 3:51pm</h4><p>Route 1: East Stop is closed today until further notice.</p></div><div class="service-update"><h4>October 17 10:00am</h4><p>Route 1: no closures.</p></div></main>';
  const read = (now: number) =>
    decodeHeadingServiceNotices(
      html,
      "https://example.test/board",
      now,
      { "1": ["Route 1"] },
      { east: ["East Stop"] },
    );
  expect(() => read(Date.parse("2027-10-20T12:00:00Z"))).toThrow();
});

it("retires only the older matching route hub relocation when a later restoration appears", () => {
  const day = (value: string) => Date.parse(`${value}T12:00:00Z`);
  const alert = (
    value: Partial<AgencyAlert> & Pick<AgencyAlert, "id" | "title" | "description" | "updatedAt">,
  ): AgencyAlert => ({
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "route",
    startsAt: value.updatedAt,
    ...value,
  });
  const relocation = alert({
    id: "old-hub",
    title: "Route 8X temporary stop",
    description:
      "Route 8X will move to a temporary stop near North Highschool Transit Hub while construction is underway.",
    updatedAt: day("2026-10-15"),
    affectedRouteIds: ["8X"],
    kind: "information",
    severity: "normal",
  });
  const restoration = alert({
    id: "hub-restored",
    title: "Routes 1, 2 and 8X moved back to the North High School Transit Hub",
    description: "Regular service returned to North High School Transit Hub.",
    updatedAt: day("2026-10-16"),
    affectedRouteIds: ["1", "2", "8X"],
    kind: "information",
    severity: "normal",
  });
  const boundedRelocation = alert({
    id: "bounded-hub",
    title: "Routes 1 and 2 temporarily stopping at the North High School Field",
    description:
      "Routes 1 and 2 are stopping at the field instead of the North High School Transit Hub until October 16.",
    updatedAt: day("2026-10-13"),
    endsAt: day("2026-10-17"),
    affectedRouteIds: ["1", "2"],
    kind: "information",
    severity: "normal",
  });
  const newerDelay = alert({
    id: "new-delay",
    title: "Route 8X delay",
    description: "Route 8X is experiencing traffic delays.",
    updatedAt: day("2026-10-20"),
    affectedRouteIds: ["8X"],
    kind: "delay",
    severity: "degraded",
  });
  const newerClosure = alert({
    id: "new-closure",
    title: "Route 1 closure",
    description: "Route 1 is closed at Downtown due to a road incident.",
    updatedAt: day("2026-10-18"),
    affectedRouteIds: ["1"],
  });
  const stopClosure = alert({
    id: "hot-springs",
    title: "East Stop closure",
    description: "East Stop is closed until further notice.",
    updatedAt: day("2026-10-19"),
    scope: "station",
    affectedStations: [{ stationName: "East Stop" }],
  });
  const result = reconcilePublishedRestorations(
    [relocation, restoration, boundedRelocation, newerDelay, newerClosure, stopClosure],
    day("2026-10-27"),
  );
  expect(result[0]).toMatchObject({ endsAt: restoration.updatedAt, lifecycle: "expired" });
  expect(result[2].endsAt).toBe(boundedRelocation.endsAt);
  expect(result[3].endsAt).toBeUndefined();
  expect(result[4].endsAt).toBeUndefined();
  expect(result[5].endsAt).toBeUndefined();
});

it.each([
  ["2026-12-24T15:00:00Z", "upcoming", "normal"],
  ["2026-12-25T15:00:00Z", "active", "severe"],
  ["2026-12-28T15:00:00Z", "upcoming", "normal"],
  ["2027-01-01T15:00:00Z", "active", "severe"],
])("a holiday post read at %s is %s and %s", (at, lifecycle, severity) => {
  const post = contract.cases.find((entry) => entry.notices?.[0]?.activePeriods)!;
  const now = Date.parse(at);
  const feed = decodeHeadingServiceNotices(
    post.html,
    "https://example.test/board",
    now,
    {},
    {},
    post.timeZone,
  );
  const snapshot = interpretSnapshot(feed, { agencyId: "sample", now });
  expect(snapshot.alerts).toMatchObject([{ scope: "network", lifecycle, severity }]);
});

it("retires component outages from their published date range", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const feed = decodeHeadingServiceNotices(
    '<div class="maincontentparct"><div class="alert-body"><h2><span class="title-text">October 19 - November 6, 2026: East Station elevator temporarily closed</span></h2><p>Use the replacement shuttle.</p></div></div>',
    "https://example.test/board",
    now,
  );
  const snapshot = interpretSnapshot(feed, {
    agencyId: "sample",
    now,
    interpretation: { titleDateTimezone: "America/Edmonton" },
  });
  expect(snapshot.alerts[0].lifecycle).toBe("expired");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Edmonton",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(snapshot.alerts[0].endsAt);
  expect(parts.filter((part) => part.type !== "literal").map((part) => part.value)).toEqual([
    "2026",
    "11",
    "07",
    "00",
  ]);
});
