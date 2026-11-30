import { Effect } from "effect";
import { describe, expect, it } from "vitest";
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
    informed_entity: routeIds.map((route_id) => ({ route_id })),
    active_period: [{ start: notice!.startsAt / 1000, end: openEnd / 1000 }],
  },
});

const snapshot = (entities: unknown[], page = listed.html, pageStatus = 200) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        { type: "gtfs-rt", format: "json", url: "https://transit.example.test/alerts.json" },
        {
          type: "web",
          parser: "route-accordion-alerts",
          url: contract.source,
          omitRepublishedNotices: true,
        },
      ],
      manifest: { alertInterpretation: { openEndedEndTimestamp: openEnd } },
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
    await expect(snapshot([], "", 503)).resolves.toMatchObject({ freshness: "stale" });
  });
});
