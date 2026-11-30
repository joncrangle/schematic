import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationRule } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeRouteAccordionAlerts } from "~/infrastructure/realtime/routeAccordionAlertsParser";
import contract from "../fixtures/route-accordion-alerts/contract.json";

const now = Date.parse("2026-03-04T23:00:00Z");
const decode = (html: string) =>
  decodeRouteAccordionAlerts(html, contract.source, now, contract.timeZone);

describe("route accordion alerts", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

const listed = contract.cases[0]!;
const [detour, shared] = listed.notices!;
const openEnd = Date.parse("3000-01-01T06:00:00Z");
const feedCopy = (id: string, notice: typeof detour, routeIds = notice!.routeIds) => ({
  id,
  alert: {
    header_text: { translation: [{ text: `Feed ${id}` }] },
    description_text: { translation: [{ text: notice!.description }] },
    informed_entity: routeIds.map((route_id): { route_id: string; trip?: { trip_id: string } } => ({
      route_id,
    })),
    active_period: [{ start: notice!.startsAt / 1000, end: openEnd / 1000 }],
  },
});

interface Setup {
  page?: string;
  pageStatus?: number;
  coverage?: "partial";
  feedCoverage?: "partial";
  rules?: AlertInterpretationRule[];
}
const snapshot = (
  entities: unknown[],
  { page = listed.html, pageStatus = 200, coverage, feedCoverage, rules }: Setup = {},
) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "gtfs-rt",
          format: "json",
          url: "https://transit.example.test/alerts.json",
          coverage: feedCoverage,
        },
        {
          type: "web",
          parser: "route-accordion-alerts",
          url: contract.source,
          omitRepublishedNotices: true,
          coverage,
        },
      ],
      manifest: { alertInterpretation: { openEndedEndTimestamp: openEnd, rules } },
      fetch: (async (url: string | URL) =>
        String(url).endsWith(".json")
          ? Response.json({
              header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
              entity: entities,
            })
          : new Response(page, { status: pageStatus })) as typeof fetch,
      now: () => now,
      timeZone: contract.timeZone,
    }),
  );
const titles = async (entities: unknown[]) =>
  (await snapshot(entities)).alerts.map((alert) => alert.title).sort();

describe("republished page notices", () => {
  it("shows only the feed copy of a notice both sources publish", async () => {
    await expect(titles([feedCopy("a", detour), feedCopy("b", shared)])).resolves.toEqual(
      ["Feed a", "Feed b", listed.notices![2]!.title].sort(),
    );
  });

  it("records the page notice a feed copy replaces", async () => {
    const { alerts } = await snapshot([feedCopy("a", detour), feedCopy("b", shared)]);
    expect(Object.fromEntries(alerts.map((alert) => [alert.id, alert.mergedAlertIds]))).toEqual({
      a: [detour!.id],
      b: [shared!.id],
      [listed.notices![2]!.id]: undefined,
    });
  });

  it("lets a complete feed copy replace a partial page notice as pushable", async () => {
    const { alerts } = await snapshot([feedCopy("a", detour)], { coverage: "partial" });
    expect(
      Object.fromEntries(alerts.map((alert) => [alert.title, alert.partialSourceOnly ?? false])),
    ).toEqual({
      "Feed a": false,
      [shared!.title]: true,
      [listed.notices![2]!.title]: true,
    });
  });

  it("keeps a page notice whose feed copy misses a listed route", async () => {
    await expect(titles([feedCopy("b", shared, ["7"])])).resolves.toContain(shared!.title);
  });

  it("shows page notices the feed lacks", async () => {
    await expect(snapshot([])).resolves.toMatchObject({
      freshness: "live",
      alerts: expect.arrayContaining([expect.objectContaining({ title: detour!.title })]),
    });
  });

  it("stays stale when the page cannot be read", async () => {
    await expect(snapshot([], { page: "", pageStatus: 503 })).resolves.toMatchObject({
      freshness: "stale",
    });
  });

  it("never reads an empty partial source as live", async () => {
    const empty = listed.html.replace(/<li class="alert-item">.*?(?=<li|<\/ul>)/gs, "");
    await expect(snapshot([], { page: empty, coverage: "partial" })).resolves.toMatchObject({
      freshness: "stale",
      alerts: [],
    });
  });

  it("keeps a complete page notice that only a partial feed copy repeats", async () => {
    const result = await snapshot([feedCopy("a", detour)], { feedCoverage: "partial" });
    expect(result.alerts.map((alert) => alert.title)).toEqual(
      expect.arrayContaining(["Feed a", detour!.title]),
    );
  });

  it("keeps both copies when the feed copy names only trips", async () => {
    const copy = feedCopy("a", detour);
    copy.alert.informed_entity = [{ route_id: "7", trip: { trip_id: "sample-trip" } }];
    await expect(titles([copy])).resolves.toEqual(
      expect.arrayContaining(["Feed a", detour!.title]),
    );
  });

  it("keeps a severe route notice beside a stop-scoped feed copy", async () => {
    const copy = feedCopy("a", detour);
    copy.alert.informed_entity = [{ route_id: "7", stop_id: "sample-stop" } as never];
    const rules: AlertInterpretationRule[] = [
      {
        match: { titleIncludes: [detour!.title, "Feed a"] },
        result: { kind: "suspension", severity: "severe" },
      },
    ];
    const { alerts } = await snapshot([copy], { rules });
    expect(alerts.map((alert) => alert.title)).toEqual(
      expect.arrayContaining(["Feed a", detour!.title]),
    );
  });

  it.each([
    { name: "keeps both copies when the feed copy is less severe", titled: detour!.title, kept: 2 },
    { name: "folds into a feed copy that is more severe", titled: "Feed a", kept: 1 },
  ])("$name", async ({ titled, kept }) => {
    const rules: AlertInterpretationRule[] = [
      { match: { titleIncludes: [titled] }, result: { kind: "suspension", severity: "severe" } },
    ];
    const { alerts } = await snapshot([feedCopy("a", detour)], { rules });
    expect(alerts.filter((alert) => alert.description === detour!.description)).toHaveLength(kept);
  });

  it("keeps an unparsed bold lead severe", async () => {
    const lead = contract.cases.find((entry) => entry.name.includes("unparsed bold lead"))!;
    const rules: AlertInterpretationRule[] = [
      {
        match: { textIncludes: ["no service"] },
        result: { kind: "suspension", severity: "severe" },
      },
    ];
    await expect(snapshot([], { page: lead.html, rules })).resolves.toMatchObject({
      alerts: [{ severity: "severe", affectedRouteIds: ["7"] }],
    });
  });
});
