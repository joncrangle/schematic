import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeDatedAlertParagraphs } from "~/infrastructure/realtime/datedAlertParagraphsParser";
import contract from "../fixtures/dated-alert-paragraphs/contract.json";

const now = Date.parse("2027-06-02T12:00:00Z");
const decode = (html: string) =>
  decodeDatedAlertParagraphs(html, contract.source, now, contract.routeNames);

describe("dated alert paragraphs", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial ?? false, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({
        ...notice,
        sourceFields: { category: "dated-alert-paragraphs" },
        updatedAt: now,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

const listed = contract.cases[0]!.html;
const snapshot = (body: string, status = 200) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "web",
          parser: "dated-alert-paragraphs",
          url: contract.source,
          routeNames: contract.routeNames,
        },
      ],
      fetch: (async () => new Response(body, { status })) as typeof fetch,
      now: () => now,
      timeZone: "America/New_York",
    }),
  );

it("reads a complete board as live", async () => {
  await expect(snapshot(listed)).resolves.toMatchObject({ freshness: "live" });
});

it.each([
  { board: "an upstream error", status: 503, body: "" },
  { board: "an empty response", status: 200, body: "" },
  { board: "a cut-off page", status: 200, body: listed.slice(0, 200) },
])("yields no snapshot for $board", async ({ status, body }) => {
  await expect(snapshot(body, status)).rejects.toThrow();
});
