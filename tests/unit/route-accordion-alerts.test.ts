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

  it("keeps both copies when the feed copy names only trips", async () => {
    const copy = feedCopy("a", detour);
    copy.alert.informed_entity = [{ route_id: "7", trip: { trip_id: "sample-trip" } }];
    await expect(titles([copy])).resolves.toEqual(
      expect.arrayContaining(["Feed a", detour!.title]),
    );
  });

  it("keeps both copies when the feed copy is less severe", async () => {
    const titled = detour!.title;

    const rules: AlertInterpretationRule[] = [
      { match: { titleIncludes: [titled] }, result: { kind: "suspension", severity: "severe" } },
    ];
    const { alerts } = await snapshot([feedCopy("a", detour)], { rules });
    expect(alerts.filter((alert) => alert.description === detour!.description)).toHaveLength(2);
  });

  it.each<[string, string, { ends?: number; routes?: string[] }, number]>([
    ["shows one copy of an untimed notice", "Expect delays downtown.", {}, 1],
    ["keeps an untimed notice whose copy has ended", "Expect delays downtown.", { ends: -60 }, 2],
    ["keeps one whose copy reaches fewer routes", "Expect delays downtown.", { routes: ["7"] }, 2],
    ["keeps a severe one", "All service is suspended.", {}, 2],
  ])("%s", async (_, text, { ends, routes = [] }, shown) => {
    const { alerts } = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          { type: "gtfs-rt", url: "https://sample.test/alerts.json", format: "json" },
          {
            type: "web",
            parser: "notice-blocks",
            url: "https://sample.test/alerts",
            noticeBlocks: { block: ".notice", title: ".title", body: ".body" },
            omitRepublishedNotices: true,
            coverage: "partial",
          },
        ],
        manifest: {
          alertInterpretation: {
            rules: [
              {
                match: { textIncludes: ["expect delays"] },
                result: { kind: "delay", severity: "degraded" },
              },
              {
                match: { textIncludes: ["suspended"] },
                result: { kind: "suspension", severity: "severe" },
              },
            ],
          },
        },
        fetch: (async (url: string | URL) =>
          String(url).endsWith(".json")
            ? Response.json({
                header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
                entity: [
                  {
                    id: "a",
                    alert: {
                      active_period: [
                        {
                          start: now / 1000 - 3_600,
                          ...(ends === undefined ? {} : { end: now / 1000 + ends }),
                        },
                      ],
                      informed_entity: routes.map((route_id) => ({ route_id })),
                      header_text: { translation: [{ text: "Notice" }] },
                      description_text: { translation: [{ text }] },
                    },
                  },
                ],
              })
            : new Response(
                `<html><body><div class="notice"><h2 class="title">Notice</h2><div class="body">Updated: Dec 23 2026 @ 1:06 PM ${text}</div></div></body></html>`,
              )) as typeof fetch,
        now: () => now,
        timeZone: contract.timeZone,
      }),
    );
    expect(alerts).toHaveLength(shown);
  });
});
