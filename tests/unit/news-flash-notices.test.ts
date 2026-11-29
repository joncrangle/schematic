import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeNewsFlashNotices } from "~/infrastructure/realtime/newsFlashNoticesParser";
import contract from "../fixtures/news-flash-notices/contract.json";

const now = Date.parse("2026-11-29T12:00:00Z");
const decode = (html: string) =>
  decodeNewsFlashNotices(html, contract.source, now, contract.timeZone);

describe("news flash notices", () => {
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

const listed = contract.cases.find((entry) => !("error" in entry))!.html;
const snapshot = (body: string, status = 200) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "web", parser: "news-flash-notices", url: contract.source }],
      fetch: (async () => new Response(body, { status })) as typeof fetch,
      now: () => now,
      timeZone: contract.timeZone,
    }),
  );

it("reads a complete list as live", async () => {
  await expect(snapshot(listed)).resolves.toMatchObject({ freshness: "live" });
});

it.each([
  { board: "an upstream error", status: 503, body: "" },
  { board: "an empty response", status: 200, body: "" },
  { board: "a cut-off page", status: 200, body: listed.slice(0, 200) },
])("yields no snapshot for $board", async ({ status, body }) => {
  await expect(snapshot(body, status)).rejects.toThrow();
});
