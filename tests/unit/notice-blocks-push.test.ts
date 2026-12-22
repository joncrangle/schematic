import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import type { AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { makeTestProvider } from "../helpers/agency-fixtures";

/** A publisher three hours behind its agency. */
const publisher: AlertSource = {
  type: "web",
  parser: "notice-blocks",
  url: "https://coast.example.test/alerts",
  timeZone: "America/Los_Angeles",
  coverage: "partial",
  partialOnFailure: true,
  retireWhileFailed: true,
  publisherRouteIds: ["41"],
  noticeBlocks: { block: ".card" },
};
const dated = "No service on the coast line December 23-25, 2026";

/** What one rider on route 41 receives as each successive page is read and evaluated. */
function replay(reads: readonly (readonly [at: string, body: string])[]) {
  let now = Date.parse(reads[0]![0]);
  let pushes = 0;
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => now }),
    createMockVapidClient(async () => {
      pushes += 1;
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    dependencies,
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      const evaluator = yield* AlertEvaluatorService;
      yield* repository.upsertSubscription({
        id: "rider",
        endpoint: "https://push.example.test/rider",
        p256dh: "key",
        auth: "auth",
        favouriteLines: [],
        favouriteStations: [],
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "41" }],
        commuteSchedules: [
          {
            id: "all-day",
            label: "All day",
            enabled: true,
            days: [0, 1, 2, 3, 4, 5, 6],
            start: "00:00",
            end: "23:59",
          },
        ],
        timezone: "UTC",
        createdAt: now,
        updatedAt: now,
      });
      const seen: (readonly [
        lifecycle: string | undefined,
        severity: string | undefined,
        pushes: number,
      ])[] = [];
      for (const [at, title] of reads) {
        now = Date.parse(at);
        pushes = 0;
        const snapshot = yield* fetchAgencyAlerts({
          agencyId: "sample",
          sources: [publisher],
          manifest: makeTestProvider({
            alertInterpretation: {
              rules: [
                {
                  match: { textPatterns: ["\\bno service\\b"] },
                  result: { kind: "suspension", severity: "severe" },
                },
              ],
            },
          }).manifest,
          fetch: async () =>
            new Response(`<html><body><div class="card"><h2>${title}</h2></div></body></html>`),
          now: () => now,
          timeZone: "America/New_York",
        });
        yield* evaluator.evaluateAndDispatch(snapshot, now);
        const [alert] = snapshot.alerts;
        seen.push([alert?.lifecycle, alert?.severity, pushes]);
      }
      return seen;
    }).pipe(Effect.provide(layer)),
  );
}

it("pushes a severe notice once when its period starts in the publisher's zone, through its last day", async () => {
  expect(
    await replay([
      ["2026-12-22T17:00:00Z", dated],
      ["2026-12-23T07:59:00Z", dated],
      ["2026-12-23T08:01:00Z", dated],
      ["2026-12-23T17:00:00Z", dated],
      ["2026-12-26T07:59:00Z", dated],
      ["2026-12-26T08:01:00Z", dated],
    ]),
  ).toEqual([
    ["upcoming", "normal", 0],
    ["upcoming", "normal", 0],
    ["active", "severe", 1],
    ["active", "severe", 0],
    ["active", "severe", 0],
    [expect.not.stringMatching("active"), expect.any(String), 0],
  ]);
});

it("pushes at the start although the notice already pushed before its days were read", async () => {
  // The same title keeps the same ID, so only the period changes between reads.
  const vague = `${dated}</h2><p>Elm station is closed.</p><h2>`;
  expect(
    await replay([
      ["2026-12-22T15:00:00Z", vague],
      ["2026-12-22T15:10:00Z", dated],
      ["2026-12-22T16:20:00Z", dated],
      ["2026-12-23T08:01:00Z", dated],
    ]),
  ).toEqual([
    ["active", "severe", 1],
    ["upcoming", "normal", 0],
    ["upcoming", "normal", 0],
    ["active", "severe", 1],
  ]);
});
