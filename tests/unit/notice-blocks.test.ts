import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  decodeNoticeBlocks,
  noticeDetailPages,
  noticeMonthPage,
  type NoticeBlocks,
} from "~/infrastructure/realtime/noticeBlocksParser";
import { createFakeConditionalCache } from "../helpers/fake-conditional-cache";
import contract from "../fixtures/notice-blocks/contract.json";

const { source, now, timeZone, routeNames, notice: shared } = contract;
type Case = {
  name: string;
  html: string;
  noticeBlocks: NoticeBlocks;
  notices?: readonly ({ id: string; category?: string } & Record<string, unknown>)[];
  now?: number;
  error?: boolean;
};
const cases = contract.cases as readonly Case[];
const decode = (entry: Case) =>
  decodeNoticeBlocks(
    entry.html,
    source,
    entry.now ?? now,
    timeZone,
    entry.noticeBlocks,
    routeNames,
  );

describe("notice blocks", () => {
  it.each(cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry);
    expect(feed.partial).toBe(true);
    expect(feed.alerts).toEqual(
      entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: notice.category ?? shared.category },
        updatedAt: notice.updatedAt ?? entry.now ?? now,
      })),
    );
  });

  it.each(cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });
});

type MonthCase = { name: string; html: string; now?: number; page?: string; error?: boolean };
describe("an index of monthly notice pages", () => {
  const months = contract.monthPages as readonly MonthCase[];
  const find = (entry: MonthCase) =>
    noticeMonthPage(entry.html, source, entry.now ?? now, timeZone, contract.monthLink);

  it.each(months.filter((entry) => !entry.error))("$name", (entry) => {
    expect(find(entry)).toBe(entry.page);
  });

  it.each(months.filter((entry) => entry.error))("$name", (entry) => {
    expect(() => find(entry)).toThrow();
  });
});

type ListingCase = { name: string; html: string; noticeBlocks: NoticeBlocks; pages?: string[] };
describe("a listing whose notices each have a page", () => {
  const listings = contract.detailPages as readonly ListingCase[];
  const find = (entry: ListingCase) => noticeDetailPages(entry.html, source, entry.noticeBlocks);

  it.each(listings.filter((entry) => entry.pages))("$name", (entry) => {
    expect(find(entry)).toEqual(entry.pages);
  });

  it.each(listings.filter((entry) => !entry.pages))("$name", (entry) => {
    expect(() => find(entry)).toThrow();
  });

  it("reads the notices from their pages, not from the listing", async () => {
    const block = (title: string, text: string) =>
      `<html><body><div class="alert"><h3><a href="/one">${title}</a></h3><p>${text}</p></div></body></html>`;
    const pages: Record<string, string> = {
      "/notices": block("One", "Cut short\u2026"),
      "/one": block("One", "The whole notice."),
    };
    const { alerts } = await read("", {
      noticeBlocks: { block: ".alert", detailPages: true },
      fetch: (async (url: string | URL) =>
        new Response(pages[new URL(url).pathname])) as typeof fetch,
    });
    expect(alerts.map(({ description }) => description)).toEqual([
      expect.stringContaining("The whole notice."),
    ]);
  });
});

const read = (
  html: string,
  {
    noticeBlocks = cases[0]!.noticeBlocks,
    fetch = (async () => new Response(html)) as typeof globalThis.fetch,
  }: { noticeBlocks?: NoticeBlocks; fetch?: typeof globalThis.fetch } = {},
) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "web",
          parser: "notice-blocks",
          url: source,
          coverage: "partial",
          noticeBlocks,
          routeNames,
        },
      ],
      fetch,
      now: () => now,
      timeZone,
    }),
  );

it("lists the declared source's notices in a snapshot that never reads as clear", async () => {
  expect(await read(cases[0]!.html)).toMatchObject({
    freshness: "stale",
    alerts: [{ affectedRouteIds: ["R4", "R7"] }, {}],
  });
});

it("fails the declared source when its blocks are gone", async () => {
  await expect(read("<html><body><main>No alerts</main></body></html>")).rejects.toThrow();
});

describe("a source whose URL is an index of months", () => {
  const link = (month: string, page: string) => `<a href="/${page}">${month} 2027 Rider Alert</a>`;
  const index = `<html><body>${link("March", "3")}${link("April", "4")}</body></html>`;
  const month = (text: string) =>
    `<html><body><div id="post"><p>Alerts</p><p>${text}</p></div></body></html>`;
  const at = (iso: string) => Date.parse(iso);

  function board(pages: Record<string, () => Response>) {
    const conditionalCache = createFakeConditionalCache().cache;
    return (clock: number) =>
      Effect.runPromise(
        fetchAgencyAlerts({
          agencyId: "sample",
          sources: [
            {
              type: "web",
              parser: "notice-blocks",
              url: source,
              coverage: "partial",
              noticeBlocks: {
                block: '[id^="post"]',
                datedLines: "Alerts",
                monthLink: "Rider Alert",
              },
            },
          ],
          fetch: (async (url: string | URL, init?: RequestInit) =>
            new Headers(init?.headers).has("If-None-Match")
              ? new Response(null, { status: 304 })
              : (pages[new URL(url).pathname]?.() ??
                new Response(null, { status: 404 }))) as typeof fetch,
          now: () => clock,
          timeZone,
          conditionalCache,
        }),
      );
  }
  const tagged = (html: string) => () => new Response(html, { headers: { ETag: '"1"' } });

  it("moves to the next month's page when the month turns, though the index is unchanged", async () => {
    const read = board({
      "/notices": tagged(index),
      "/3": tagged(month("March 31, 2027: No service")),
      "/4": tagged(month("April 1, 2027: No service")),
    });
    const titles = async (clock: number) => (await read(clock)).alerts.map(({ title }) => title);
    expect(await titles(at("2027-03-31T16:00:00Z"))).toEqual(["March 31, 2027: No service"]);
    expect(await titles(at("2027-04-01T16:00:00Z"))).toEqual(["April 1, 2027: No service"]);
  });
});
