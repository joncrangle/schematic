import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  decodeNoticeList,
  type NoticeList,
  noticeListRequest,
} from "~/infrastructure/realtime/noticeListParser";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import contract from "../fixtures/notice-list/contract.json";

const { source, now, timeZone, routeNames, notice: shared, request } = contract;
type Case = {
  name: string;
  body: unknown;
  noticeList: NoticeList;
  notices?: readonly ({ id: string; category?: string } & Record<string, unknown>)[];
  error?: boolean;
};
const cases = contract.cases as readonly Case[];
const decode = ({ body, noticeList }: Case) =>
  decodeNoticeList(
    typeof body === "string" ? body : JSON.stringify(body),
    source,
    now,
    timeZone,
    noticeList,
    routeNames,
  );

describe("notice list", () => {
  it.each(cases.filter((entry) => !entry.error))("$name", (entry) => {
    const feed = decode(entry);
    expect(feed.partial).toBe(true);
    expect(feed.alerts).toEqual(
      entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: notice.category ?? shared.category },
        updatedAt: now,
      })),
    );
  });

  it.each(cases.filter((entry) => entry.error))("$name", (entry) => {
    expect(() => decode(entry)).toThrow();
  });

  it("requests the list with the page's own token", () => {
    const [{ html, url, body }] = contract.requests;
    expect(noticeListRequest(html, source, request)).toEqual({ url, body });
  });

  it.each(contract.requests.slice(1))("requests no list from $html", ({ html }) => {
    expect(() => noticeListRequest(html, source, request)).toThrow();
  });
});

it("asks a JSON list for JSON, because some APIs answer a browser's request with XML", async () => {
  const accepts: string[] = [];
  await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fixture-json-list",
      sources: [
        {
          type: "web",
          parser: "notice-list",
          url: "https://example.test/alerts",
          coverage: "partial",
          noticeList: { id: "id", title: "title" },
        },
      ],
      now: () => now,
      timeZone,
      fetch: async (_input, init) => {
        accepts.push(new Headers(init?.headers).get("Accept") ?? "");
        return new Response(JSON.stringify([{ id: 1, title: "Notice" }]));
      },
    }),
  );
  expect(accepts[0]).toMatch(/^application\/json/);
});
