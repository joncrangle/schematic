import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { namedRoutes } from "~/infrastructure/realtime/namedRoutes";
import {
  decodeNoticeList,
  type NoticeList,
  noticeListRequest,
} from "~/infrastructure/realtime/noticeListParser";
import contract from "../fixtures/notice-list/contract.json";
import named from "../fixtures/named-routes/contract.json";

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

it.each(named.cases)("names the routes of $title / $body", ({ title, body, routes }) => {
  expect(namedRoutes(title, body, named.routeNames)).toEqual(routes);
});

it("asks for the list with each page's new token, and never stores the token", async () => {
  const stored: string[] = [];
  const kept = new Map<string, Response>();
  const cache = {
    match: async (key: RequestInfo | URL) =>
      kept.get(key instanceof Request ? key.url : String(key))?.clone(),
    put: async (key: RequestInfo | URL, response: Response) => {
      const url = key instanceof Request ? key.url : String(key);
      stored.push(url, JSON.stringify([...response.headers]), await response.clone().text());
      kept.set(url, response);
    },
    delete: async () => false,
  } as unknown as Cache;
  const sent: { method: string; body: unknown; conditional: boolean }[] = [];
  let visit = 0;
  const poll = () =>
    Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [
          {
            type: "web",
            parser: "notice-list",
            url: source,
            coverage: "partial",
            noticeList: { ...cases[1]!.noticeList, request },
            routeNames,
          },
        ],
        fetch: (async (_url: string, init?: RequestInit) => {
          sent.push({
            method: init?.method ?? "GET",
            body: init?.body,
            conditional: new Headers(init?.headers).has("if-none-match"),
          });
          if (init?.method === "POST") return Response.json(cases[1]!.body);
          visit += 1;
          const settings = { ajaxUrl: "https://example.test/ajax.php", nonce: `token${visit}` };
          return new Response(`<script>var Alerts = ${JSON.stringify(settings)};</script>`, {
            headers: { etag: '"same"' },
          });
        }) as typeof fetch,
        now: () => now,
        timeZone,
        conditionalCache: cache,
      }),
    );
  await poll();
  const snapshot = await poll();
  expect(snapshot.freshness).toBe("stale");
  expect(snapshot.alerts).toHaveLength(4);
  expect(sent).toEqual([
    { method: "GET", body: undefined, conditional: false },
    { method: "POST", body: "action=get_alerts&nonce=token1", conditional: false },
    { method: "GET", body: undefined, conditional: false },
    { method: "POST", body: "action=get_alerts&nonce=token2", conditional: false },
  ]);
  expect(stored.join()).not.toContain("token");
});

it("rates only a notice whose routes are known as a suspension", async () => {
  const list = { items: "data", id: "id", title: "title", routes: { items: "routes" } };
  const data = [
    { id: "known", title: "Service suspended", routes: ["4"] },
    { id: "unknown", title: "Service suspended", routes: ["99"] },
  ];
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "web",
          parser: "notice-list",
          url: source,
          coverage: "partial",
          noticeList: list,
          routeNames,
        },
      ],
      fetch: (async () => Response.json({ data })) as unknown as typeof fetch,
      now: () => now,
      timeZone,
      manifest: {
        alertInterpretation: {
          rules: [
            {
              priority: 250,
              match: { sourceField: "category", sourceValue: "notice-list-unrouted" },
              result: { kind: "information", severity: "degraded" },
            },
            {
              priority: 200,
              raisesOnly: true,
              match: { textPatterns: ["\\bsuspended\\b"] },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
    }),
  );
  expect(snapshot.alerts.map(({ kind, severity }) => [kind, severity])).toEqual([
    ["suspension", "severe"],
    ["information", "degraded"],
  ]);
});
