import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgencyAlert, AlertSource } from "~/agencies/types";
import type { PushPayload, PushSubscriptionRecord } from "~/domain/notifications/types";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import {
  endedClosureIdentities,
  recordedClosureSnapshot,
} from "~/services/notifications/recordedClosures";
import { makeTestManifest } from "../helpers/agency-fixtures";

const at = (iso: string) => Date.parse(iso);
const url = "https://example.com/news";
const closure = (date: string) => ({ date, text: "No buses run on this day.", url });
const manifest = {
  ...makeTestManifest(),
  id: "fictional",
  name: "Fictional County Transit",
  timezone: "America/New_York",
  alertInterpretation: {
    datedSentencesTimezone: "America/New_York",
    statedClosures: [closure("2026-12-24"), closure("2026-12-25"), closure("2027-01-01")],
  },
};
const page: AlertSource = {
  type: "web",
  url,
  parser: "notice-blocks",
  noticeBlocks: { block: ".notice" },
  coverage: "partial",
  partialOnFailure: true,
  retireWhileFailed: true,
};
const rider: PushSubscriptionRecord = {
  id: "rider",
  endpoint: "https://push.example/rider",
  p256dh: "key",
  auth: "auth",
  locale: "en-CA",
  timezone: "UTC",
  favouriteLines: [{ agencyId: "fictional", lineId: "1" }],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [
    {
      id: "window",
      label: "Window",
      enabled: true,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "23:59",
    },
  ],
  createdAt: at("2026-12-20T05:00:00Z"),
  updatedAt: at("2026-12-20T05:00:00Z"),
};
const NOTICE =
  '<div class="notice"><h2>Holiday closures</h2><p>There will be no services on December 24th, 25th and January 1st.</p></div>';

// A send is claimed at the wall clock, which must match the read's for a backoff to pass.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const OTHER_NEWS =
  '<div class="notice"><h2>New fares</h2><p>New fares are posted on our website.</p></div>';

interface Read {
  readonly now: string;
  /** The page's HTML, which otherwise refuses the server. */
  readonly html?: string;
  readonly isRejected?: boolean;
  readonly extra?: AgencyAlert;
}

/** The [push, all-clear] counts of each read, and every payload sent. */
async function replay(
  reads: readonly Read[],
  { start = "00:00", source = page }: { start?: string; source?: AlertSource } = {},
) {
  let clock = 0;
  let isRejected = false;
  const payloads: PushPayload[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => clock }),
    createMockVapidClient(async (_sub, payload) => {
      if (isRejected) return { success: false, statusCode: 503, expired: false };
      payloads.push(payload);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const sent: [number, number][] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* SubscriptionRepository).upsertSubscription({
        ...rider,
        commuteSchedules: rider.commuteSchedules.map((window) => ({ ...window, start })),
      });
      const evaluator = yield* AlertEvaluatorService;
      for (const read of reads) {
        clock = at(read.now);
        vi.setSystemTime(clock);
        isRejected = read.isRejected === true;
        const fetched = yield* fetchAgencyAlerts({
          agencyId: "fictional",
          sources: [source],
          fetch: (async () =>
            read.html
              ? new Response(`<html><body>${read.html}</body></html>`, {
                  headers: { "Content-Type": "text/html" },
                })
              : new Response("denied", { status: 403 })) as unknown as typeof fetch,
          now: () => clock,
          timeZone: manifest.timezone,
          manifest,
          hostingTarget: "cloudflare",
        }).pipe(Effect.catch(() => Effect.succeed(undefined)));
        const snapshot = recordedClosureSnapshot(manifest, fetched, clock)!;
        const summary = yield* evaluator.evaluateAndDispatch(
          read.extra ? { ...snapshot, alerts: [...snapshot.alerts, read.extra] } : snapshot,
          clock,
          { endedClosures: endedClosureIdentities(manifest, clock) },
        );
        sent.push([summary.activePushesSent, summary.clearedPushesSent]);
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          dependencies,
          createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
        ),
      ),
    ),
  );
  return { sent, payloads };
}

it.each([
  ["a page that only leaves a gap", page],
  ["a source whose failure fails the read", { ...page, partialOnFailure: undefined }],
] as const)(
  "ends consecutive closed days with one guarded all-clear beside %s",
  async (_, source) => {
    const { sent, payloads } = await replay(
      [
        { now: "2026-12-23T17:00:00Z" },
        { now: "2026-12-24T06:00:00Z" },
        { now: "2026-12-24T17:00:00Z" },
        { now: "2026-12-25T06:00:00Z" },
        { now: "2026-12-26T06:00:00Z" },
        { now: "2026-12-26T17:00:00Z" },
      ],
      { source: source as AlertSource },
    );
    expect(sent).toEqual([
      [0, 0],
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 1],
      [0, 0],
    ]);
    expect(payloads.at(-1)!.body).toContain("has ended; delays may remain");
  },
);

it("clears the last recorded date once while every source still fails", async () => {
  const { sent } = await replay([
    { now: "2027-01-01T06:00:00Z" },
    { now: "2027-01-02T06:00:00Z" },
    { now: "2027-01-05T06:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 1],
    [0, 0],
  ]);
});

it.each([
  ["only supplements", page],
  ["fully covers", { ...page, coverage: undefined, partialOnFailure: undefined }],
] as const)("pushes and clears once when a page that %s loads on and off", async (_, source) => {
  const reads = [
    { now: "2027-01-01T06:00:00Z" },
    { now: "2027-01-01T07:00:00Z", html: NOTICE },
    { now: "2027-01-01T08:00:00Z" },
    { now: "2027-01-02T06:00:00Z", html: NOTICE },
    { now: "2027-01-02T07:00:00Z" },
    { now: "2027-01-02T08:00:00Z", html: NOTICE },
  ];
  const { sent } = await replay(reads, { source: source as AlertSource });
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
    [0, 0],
    [0, 0],
  ]);
});

it("keeps the all-clear of a closed day whose next day's push fails, and retries a failed one", async () => {
  const { sent } = await replay([
    { now: "2026-12-24T06:00:00Z" },
    { now: "2026-12-25T06:00:00Z", isRejected: true },
    { now: "2026-12-26T06:00:00Z", isRejected: true },
    { now: "2026-12-26T08:00:00Z" },
    { now: "2026-12-26T09:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
    [0, 0],
  ]);
});

it("holds the all-clear for a later commute window, even when its page no longer lists it", async () => {
  const { sent } = await replay(
    [
      { now: "2027-01-01T17:00:00Z" },
      { now: "2027-01-02T06:00:00Z", html: OTHER_NEWS },
      { now: "2027-01-02T15:00:00Z", html: OTHER_NEWS },
      { now: "2027-01-02T17:00:00Z" },
    ],
    { start: "16:00" },
  );
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 1],
  ]);
});

it("waits while any other severe alert reaches the rider, even one that can't push", async () => {
  const extra: AgencyAlert = {
    id: "storm",
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    scope: "network",
    title: "All service suspended",
    startsAt: at("2027-01-01T20:00:00Z"),
    updatedAt: at("2027-01-01T20:00:00Z"),
    partialSourceOnly: true,
  };
  const { sent } = await replay([
    { now: "2027-01-01T17:00:00Z" },
    { now: "2027-01-02T06:00:00Z", extra },
    { now: "2027-01-02T09:00:00Z" },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 0],
    [0, 1],
  ]);
});

it("clears a closed day beside a delay across the whole network", async () => {
  const extra: AgencyAlert = {
    id: "ice",
    kind: "delay",
    severity: "degraded",
    lifecycle: "active",
    scope: "network",
    title: "Expect delays",
    startsAt: at("2027-01-01T20:00:00Z"),
    updatedAt: at("2027-01-01T20:00:00Z"),
  };
  const { sent, payloads } = await replay([
    { now: "2027-01-01T17:00:00Z" },
    { now: "2027-01-02T06:00:00Z", extra },
  ]);
  expect(sent).toEqual([
    [1, 0],
    [0, 1],
  ]);
  expect(payloads.at(-1)!.body).toContain("has ended; delays may remain");
});

it("closes only the named routes, and ends them apart from a whole closure that day", () => {
  const partial = {
    ...manifest,
    alertInterpretation: {
      statedClosures: [
        closure("2026-12-24"),
        { ...closure("2026-12-24"), text: "No Route 9 buses.", routeIds: ["9"] },
      ],
    },
  };
  const open = recordedClosureSnapshot(partial, undefined, at("2026-12-24T17:00:00Z"));
  expect(open?.alerts.map(({ scope, affectedRouteIds }) => [scope, affectedRouteIds])).toEqual([
    ["network", undefined],
    ["route", ["9"]],
  ]);
  expect(
    endedClosureIdentities(partial, at("2026-12-26T17:00:00Z")).map(({ value }) => value),
  ).toEqual(["2026-12-24", "2026-12-24 9"]);
});
