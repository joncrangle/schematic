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
  { runtimeUserAgent: true, name: null },
  { runtimeUserAgent: "named", name: "Schematic/1.0" },
] as const)("claims no browser identity: $runtimeUserAgent", async ({ runtimeUserAgent, name }) => {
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
  expect([sent.get("User-Agent"), sent.has("Sec-Fetch-Mode")]).toEqual([name, false]);
});
