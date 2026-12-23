import { readFileSync } from "node:fs";
import { decodeLinkedServiceNotices } from "~/infrastructure/realtime/linkedServiceNotices";
import { it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
const now = Date.parse("2026-11-10T12:00:00Z");
const index =
  '<a data-alerts-type="notice" data-alerts-line="/7/" href="/one"><h3>First notice</h3></a><a data-alerts-type="notice" data-alerts-line="/8/" href="/two"><h3>Second notice</h3></a>';
const detail = (route: string) =>
  `<main><h1>Route ${route} detour</h1><div class="body-blocks"><p>Construction affects service.</p></div><div class="affected-lines"><span class="chip-large">${route}</span></div><div class="date-published">Publié le 10 novembre 2026</div></main>`;
it("reads every linked advisory and marks a failed detail stale on cloudflare", async () => {
  const options = {
    agencyId: "sample",
    sources: [
      {
        type: "web" as const,
        parser: "heading-service-notices" as const,
        url: "https://sample.test/board",
        cloudflareMaxCrawlPages: 10,
      },
    ],
    now: () => now,
    timeZone: "America/Toronto",
    hostingTarget: "cloudflare" as const,
  };
  const read = async (fail: boolean) =>
    Effect.runPromise(
      fetchAgencyAlerts({
        ...options,
        fetch: (async (input) => {
          const url = String(input);
          if (url.endsWith("/two") && fail) return new Response("offline", { status: 503 });
          return new Response(
            url.endsWith("/board") ? index : detail(url.endsWith("/one") ? "7" : "8"),
          );
        }) as typeof fetch,
      }),
    );
  const complete = await read(false);
  expect(complete.freshness).toBe("live");
  expect(complete.alerts.map((a) => a.title)).toEqual(["Route 7 detour", "Route 8 detour"]);
  const partial = await read(true);
  expect(partial.freshness).toBe("stale");
  expect(partial.alerts.map((a) => a.title)).toEqual(["Route 7 detour"]);
});

const contract: { cases: { name: string; html: string; urls?: string[]; error?: boolean }[] } =
  JSON.parse(
    readFileSync(
      new URL("../fixtures/linked-service-notices/contract.json", import.meta.url),
      "utf8",
    ),
  );
it.each(contract.cases.filter((c) => !c.error))("$name", (entry) => {
  expect(
    decodeLinkedServiceNotices(entry.html, "https://example.test/board", now, "UTC")?.pageUrls,
  ).toEqual(entry.urls);
});
it.each(contract.cases.filter((c) => c.error))("$name", (entry) => {
  expect(() =>
    decodeLinkedServiceNotices(entry.html, "https://example.test/board", now, "UTC"),
  ).toThrow();
});
