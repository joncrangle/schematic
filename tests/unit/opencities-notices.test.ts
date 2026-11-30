import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeOpenCitiesNotices } from "~/infrastructure/realtime/openCitiesNoticesParser";
import contract from "../fixtures/opencities-notices/contract.json";

const now = Date.parse("2026-03-03T12:00:00Z");
const decode = (html: string) =>
  decodeOpenCitiesNotices(html, contract.source, now, contract.timeZone);

describe("OpenCities notices", () => {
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

it.each([
  { runtimeUserAgent: undefined, browser: true },
  { runtimeUserAgent: true, browser: false },
])("claims a browser identity: $browser", async ({ runtimeUserAgent, browser }) => {
  let sent = new Headers();
  const listed = contract.cases[0]!.html;
  await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        { type: "web", parser: "opencities-notices", url: contract.source, runtimeUserAgent },
      ],
      fetch: (async (_url: unknown, init?: RequestInit) => {
        sent = new Headers(init?.headers);
        return new Response(listed);
      }) as typeof fetch,
      now: () => now,
      timeZone: contract.timeZone,
    }),
  );
  expect([sent.has("User-Agent"), sent.has("Sec-Fetch-Mode")]).toEqual([browser, browser]);
});

const later = Date.parse("2026-12-10T12:00:00Z");
const read = (...pages: string[]) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: pages.map((_, index) => ({
        type: "web",
        parser: "opencities-notices",
        url: `${contract.source}?page=${index}`,
      })),
      fetch: (async (url: unknown) =>
        new Response(pages[Number(new URL(String(url)).searchParams.get("page"))])) as typeof fetch,
      now: () => later,
      timeZone: contract.timeZone,
      manifest: {
        alertInterpretation: {
          rules: [
            {
              match: { sourceField: "category", sourceValue: "opencities-notices" },
              result: { kind: "suspension", severity: "severe" },
            },
          ],
        },
      },
      schematic: {
        stations: [
          { id: "oak", name: "Oak Road", x: 0, y: 0, lines: [] },
          { id: "elm", name: "Elm Street", x: 1, y: 0, lines: [] },
        ],
      },
    }),
  );

it("rates every listed notice severe and network-wide after its stated dates pass", async () => {
  const listed = contract.cases[0]!;
  const snapshot = await read(listed.html);

  expect(
    snapshot.alerts.map(({ title, lifecycle, scope, severity, endsAt }) => ({
      title,
      lifecycle,
      scope,
      severity,
      endsAt,
    })),
  ).toEqual(
    listed.notices!.map(({ title }) => ({
      title,
      lifecycle: "active",
      scope: "network",
      severity: "severe",
      endsAt: undefined,
    })),
  );
});

it("stays stale rather than clear when one page cannot be read", async () => {
  const snapshot = await read(contract.cases[0]!.html, "<html><body></body></html>");

  expect(snapshot.freshness).toBe("stale");
});
