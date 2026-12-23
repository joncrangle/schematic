import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { AlertSource, AnyRideProfile } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { parseTmixStopResponse } from "~/infrastructure/realtime/tmix/tmixCallsDecoder";
import { buildTmixMessageFeed } from "~/infrastructure/realtime/tmix/tmixMessageAlerts";
import type { RequestScopedEffectCache } from "~/domain/requestScopedEffectCache";
import { TMIX_MAX_SUBREQUESTS } from "~/infrastructure/realtime/tmix/tmixRealtimeSource";
import contract from "../fixtures/realtime/tmix/messages.contract.json";

/**
 * Fictional tenant: the adapter is generic, so nothing here names an operator.
 * The wire shapes come from the AnyRide `GetCalls` capture contract.
 */
const BASE_URL = "https://anyride.example.test/api";
const NOW = Date.parse("2026-10-14T20:00:00Z");
const PROFILE: AnyRideProfile = { data: "tenant_data", display: "tenant" };

const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

describe("AnyRide message alert contract (shared with the alert-feed daemon)", () => {
  it.each(contract.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    const outcomes = entry.polls.map((poll) =>
      "failed" in poll && poll.failed
        ? undefined
        : parseTmixStopResponse(encode(poll.body), { strictAlertEnvelope: true }),
    );
    const feed = buildTmixMessageFeed(entry.stops, outcomes, {
      operatorPrefix: entry.operatorPrefix,
      now: entry.now,
    });
    expect(feed ?? null).toEqual(entry.expected);
  });
});

const stopSource = (overrides: Partial<Extract<AlertSource, { type: "anyride-messages" }>> = {}) =>
  ({
    type: "anyride-messages",
    url: BASE_URL,
    operatorPrefix: "70",
    profile: PROFILE,
    stops: [
      { stopId: "S1", routeIds: ["A"] },
      { stopId: "S2", routeIds: ["A", "B"] },
    ],
    ...overrides,
  }) satisfies AlertSource;

const wireBody = (messages: unknown[], calls: unknown[] = []) =>
  JSON.stringify({ isStopCancelled: false, calls, messages });

/** Answers each GetCalls POST from the stop named in its body. */
function anyRideFetch(
  bodyFor: (stopId: string) => Response,
): ReturnType<typeof vi.fn<typeof globalThis.fetch>> {
  return vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const query = JSON.parse(String(init?.body)) as { query: { fromStopAreaQuery: string } };
    return bodyFor(query.query.fromStopAreaQuery);
  });
}

const rules = [
  {
    priority: 200,
    match: { sourceField: "isDisturbance", sourceValue: true },
    result: { kind: "delay" as const, severity: "degraded" as const },
  },
  {
    priority: 100,
    match: { textIncludes: ["detour"] },
    result: {
      kind: "delay" as const,
      severity: "degraded" as const,
      serviceChange: "detour" as const,
    },
  },
];

function readAlerts(
  fetch: typeof globalThis.fetch,
  source: AlertSource,
  interpretation?: { rules?: typeof rules },
  options?: {
    readonly requestCache?: RequestScopedEffectCache;
    readonly getSecret?: (name: string) => string | undefined;
  },
) {
  return Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional-transit",
      sources: [source],
      fetch,
      now: () => NOW,
      timeZone: "America/Toronto",
      hostingTarget: "self-hosted",
      requestCache: options?.requestCache,
      getSecret: options?.getSecret,
      manifest: { alertInterpretation: { lineIds: ["A", "B"], ...interpretation } },
    }),
  );
}

describe("AnyRide message alert source", () => {
  it.each([{ calls: [], messages: [{}] }])(
    "treats an unreadable 200 alert envelope as a partial read: %j",
    async (body) => {
      const fetch = anyRideFetch((stopId) =>
        stopId === "S2" ? new Response(JSON.stringify(body)) : new Response(wireBody([])),
      );
      const snapshot = await readAlerts(fetch, stopSource());

      expect(snapshot.alerts).toEqual([]);
      expect(snapshot.freshness).toBe("stale");
    },
  );

  it("reports a stale source, never an all-clear, when one stop fails", async () => {
    const fetch = anyRideFetch((stopId) =>
      stopId === "S2" ? new Response("upstream down", { status: 503 }) : new Response(wireBody([])),
    );
    const snapshot = await readAlerts(fetch, stopSource());

    expect(snapshot.alerts).toEqual([]);
    expect(snapshot.freshness).toBe("stale");
  });

  it("fails the source when no stop can be read", async () => {
    const fetch = anyRideFetch(() => new Response("down", { status: 500 }));

    await expect(readAlerts(fetch, stopSource())).rejects.toMatchObject({
      _tag: "AlertFetchError",
    });
  });

  it("stays inside the shared subrequest budget and reports the unpolled stops as incomplete", async () => {
    const stops = Array.from({ length: TMIX_MAX_SUBREQUESTS + 5 }, (_value, index) => ({
      stopId: `S${index}`,
      routeIds: ["A"],
    }));
    const fetch = anyRideFetch(() => new Response(wireBody([])));
    const snapshot = await readAlerts(fetch, stopSource({ stops }));

    expect(fetch).toHaveBeenCalledTimes(TMIX_MAX_SUBREQUESTS);
    expect(snapshot.freshness).toBe("stale");
  });

  it("treats a zero-byte unknown-stop answer as incomplete, not as an empty stop", async () => {
    const fetch = anyRideFetch((stopId) =>
      stopId === "S2" ? new Response(null, { status: 204 }) : new Response(wireBody([])),
    );
    expect((await readAlerts(fetch, stopSource())).freshness).toBe("stale");
  });
});
