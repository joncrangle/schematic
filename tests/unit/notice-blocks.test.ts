import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  decodeNoticeBlocks,
  type NoticeBlocks,
} from "~/infrastructure/realtime/noticeBlocksParser";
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
        updatedAt: entry.now ?? now,
      })),
    );
  });

  it.each(cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });
});

const read = (html: string) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "web",
          parser: "notice-blocks",
          url: source,
          coverage: "partial",
          noticeBlocks: cases[0]!.noticeBlocks,
          routeNames,
        },
      ],
      fetch: (async () => new Response(html)) as typeof fetch,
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
