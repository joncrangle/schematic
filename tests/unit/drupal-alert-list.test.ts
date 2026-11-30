import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { decodeDrupalAlertList } from "~/infrastructure/realtime/drupalAlertListParser";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import contract from "../fixtures/drupal-alert-list/contract.json";

const now = Date.parse("2026-03-03T12:00:00Z");
const decode = (html: string) => decodeDrupalAlertList(html, contract.source, now);

describe("Drupal alert list", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    // Unread content is reported as dropped, which Core reads as a partial read.
    expect({ partial: (feed.droppedEntities ?? 0) > 0, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});

const alertFeed = (...entities: unknown[]) =>
  JSON.stringify({
    Header: { GtfsRealtimeVersion: "1.0", Timestamp: now / 1000 },
    Entities: entities,
  });
const read = (page: string, feed = alertFeed()) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [
        {
          type: "gtfs-rt",
          url: "https://transit.example.test/alerts.json",
          format: "json",
          jsonKeys: "pascal-case",
        },
        { type: "web", parser: "drupal-alert-list", url: contract.source },
      ],
      fetch: (async (url: unknown) =>
        new Response(String(url).endsWith(".json") ? feed : page)) as typeof fetch,
      now: () => now,
      timeZone: "America/Los_Angeles",
    }),
  );

it.each([
  { board: contract.cases[0]!.html, freshness: "live", alerts: 0 },
  { board: contract.cases[1]!.html, freshness: "live", alerts: 2 },
  { board: "<html><body></body></html>", freshness: "stale", alerts: 0 },
])(
  "reads an empty alert feed beside the page as $freshness with $alerts notices",
  async ({ board, freshness, alerts }) => {
    const snapshot = await read(board);

    expect([snapshot.freshness, snapshot.alerts.length]).toEqual([freshness, alerts]);
    expect(snapshot.partialRead).toBeUndefined();
  },
);

const stoppedRoute = {
  Id: "stopped",
  Alert: {
    Effect: 1,
    InformedEntities: [{ RouteID: "A" }],
    HeaderText: { Translations: [{ Text: "No service on route A", Language: "en" }] },
  },
};

it.each([
  "marks a paginated list partial",
  "marks an image notice partial",
  "marks a route alert count partial",
])("pushes a severe feed alert when the page read $0", async (name) => {
  const page = contract.cases.find((entry) => entry.name === name)!.html!;
  const snapshot = await read(page, alertFeed(stoppedRoute));
  expect(snapshot).toMatchObject({ freshness: "stale", partialRead: true });

  const sent: (string | undefined)[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => now }),
    createMockVapidClient(async (_subscription, payload) => {
      sent.push(payload.data?.alertId);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  await Effect.runPromise(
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
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "A" }],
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
        timezone: "America/Los_Angeles",
        createdAt: now,
        updatedAt: now,
      });
      yield* evaluator.evaluateAndDispatch(snapshot, now);
    }).pipe(
      Effect.provide(
        Layer.merge(
          dependencies,
          createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
        ),
      ),
    ),
  );

  expect(sent).toContain("stopped");
});
