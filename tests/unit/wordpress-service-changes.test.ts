import { Effect, Layer, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AlertSourceSchema, type AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { normalizeWordpressServiceChanges } from "~/infrastructure/realtime/wordpressServiceChanges";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import contract from "../fixtures/wordpress-service-changes/contract.json";

const NOW = Date.parse("2030-03-05T18:00:00Z");

const source: AlertSource = Schema.decodeUnknownSync(AlertSourceSchema)({
  type: "json",
  parser: "wordpress-service-changes",
  url: "https://sample.test/wp-json/wp/v2/service-change?per_page=100",
});

function read(body: unknown) {
  return Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [source],
      fetch: vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body))),
      now: () => NOW,
      timeZone: "America/Chicago",
      hostingTarget: "self-hosted",
      manifest: {
        alertInterpretation: {
          lineIds: ["7"],
          rules: [
            {
              priority: 10,
              match: { sourceField: "category", sourceValue: "wordpress-service-changes" },
              result: { kind: "information", severity: "normal" },
            },
          ],
        },
      },
    }),
  );
}

describe("WordPress service changes", () => {
  it.each(contract.valid)("normalizes $name", ({ payload, timeZone, url, expected }) => {
    expect(normalizeWordpressServiceChanges(payload, { timeZone, url })).toEqual(expected);
  });

  it.each(contract.invalid)("rejects $name", ({ payload, timeZone, url }) => {
    expect(() => normalizeWordpressServiceChanges(payload, { timeZone, url })).toThrow();
  });

  it("shows a route's change as information on its line", async () => {
    const snapshot = await read(contract.valid[0].payload);

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts).toMatchObject([
      {
        id: "service-change-1",
        kind: "information",
        severity: "normal",
        affectedLineIds: ["7"],
      },
    ]);
  });

  it("fails the source when the document is not a post list", async () => {
    await expect(read({ code: "rest_no_route" })).rejects.toThrow();
  });

  it("reads a relayed full page as incomplete, with its notices free to push", async () => {
    const relay: AlertSource = Schema.decodeUnknownSync(AlertSourceSchema)({
      type: "json",
      parser: "generic-alert-feed",
      url: "https://relay.test/changes.json",
    });
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [relay],
        fetch: async () => new Response(JSON.stringify(contract.fullPageRelay.document)),
        now: () => NOW,
        timeZone: "America/Chicago",
      }),
    );

    expect(snapshot).toMatchObject({ freshness: "stale", partialRead: true });
    expect(snapshot.alerts.map(({ id }) => id)).toEqual(["service-change-1"]);
  });
});

/** What one rider on route 7 receives as each successive pair of lists is evaluated. */
function deliver(...reads: readonly { messages: readonly unknown[]; posts: readonly unknown[] }[]) {
  let pushes = 0;
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => NOW }),
    createMockVapidClient(async () => {
      pushes++;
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
        favouriteSurfaceRoutes: [{ agencyId: "sample", routeId: "7" }],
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
        createdAt: NOW,
        updatedAt: NOW,
      });
      const ticks: { pushed: number; cleared: number; freshness: string; listed: string[] }[] = [];
      for (const { messages, posts } of reads) {
        const snapshot = yield* fetched(messages, posts);
        const summary = yield* evaluator.evaluateAndDispatch(snapshot, NOW);
        ticks.push({
          pushed: pushes - summary.clearedPushesSent,
          cleared: summary.clearedPushesSent,
          freshness: snapshot.freshness,
          listed: snapshot.alerts.map(({ id }) => id),
        });
        pushes = 0;
      }
      return ticks;
    }).pipe(Effect.provide(layer)),
  );
}

const messageList: AlertSource = Schema.decodeUnknownSync(AlertSourceSchema)({
  type: "json",
  parser: "infopoint-public-messages",
  url: "https://sample.test/InfoPoint/rest/PublicMessages/GetAllMessages",
});

function fetched(messages: readonly unknown[], posts: readonly unknown[]) {
  return fetchAgencyAlerts({
    agencyId: "sample",
    sources: [messageList, { ...source, url: `${source.url.split("?")[0]}?per_page=2` }],
    fetch: async (input) =>
      new Response(JSON.stringify(String(input).includes("InfoPoint") ? messages : posts)),
    now: () => NOW,
    timeZone: "America/Chicago",
    hostingTarget: "self-hosted",
    getSourceAgencyScope: () =>
      Effect.succeed({
        agencyIds: new Set<string>(),
        routeIds: new Set(["7", "9"]),
        stopIds: new Set<string>(),
        routesByShortName: new Map<string, readonly string[]>(),
        stopsByCode: new Map<string, readonly string[]>(),
      }),
    manifest: {
      alertInterpretation: {
        lineIds: ["7", "9"],
        rules: [
          {
            priority: 20,
            match: { textIncludes: ["suspended"] },
            result: { kind: "suspension", severity: "severe" },
          },
          {
            priority: 10,
            match: { sourceField: "category", sourceValue: "wordpress-service-changes" },
            result: { kind: "information", severity: "normal" },
          },
        ],
      },
    },
  });
}

const message = (id: number, route: number) => ({
  MessageId: id,
  Header: `Route ${route} service suspended`,
  Routes: [route],
});
const post = (id: number, detail: string, start = "20300304", end = "") => ({
  id,
  title: { rendered: "Route 7" },
  acf: { effective_date: start, description: detail, service_change_expiration_date: end },
});

describe("push delivery beside a service-change list", () => {
  const severe = message(1, 7);
  const elsewhere = message(2, 9);

  it.each([
    ["an unreadable start", "soon", ""],
    ["an unreadable end", "20300304", "20300230"],
    ["a reversed period", "20310101", "20300101"],
  ])("shows a post with %s open-ended and holds nothing back", async (_case, start, end) => {
    const bad = post(5, "Trips suspended", start, end);

    const { alerts } = await Effect.runPromise(fetched([severe], [bad]));
    expect(alerts.find(({ id }) => id === "service-change-5")).toMatchObject({
      lifecycle: "active",
    });
    expect(alerts.find(({ id }) => id === "service-change-5")?.endsAt).toBeUndefined();

    expect(await deliver({ messages: [severe], posts: [bad] })).toMatchObject([
      { pushed: 2, cleared: 0, freshness: "live" },
    ]);
  });

  it("pushes from both lists on a full page, but sends no all-clear", async () => {
    const full = [post(5, "Trips suspended"), post(6, "Trip times adjusted")];

    expect(
      await deliver({ messages: [severe], posts: full }, { messages: [elsewhere], posts: full }),
    ).toEqual([
      {
        pushed: 2,
        cleared: 0,
        freshness: "stale",
        listed: ["1", "service-change-5", "service-change-6"],
      },
      {
        pushed: 0,
        cleared: 0,
        freshness: "stale",
        listed: ["2", "service-change-5", "service-change-6"],
      },
    ]);
  });

  it("recovers as usual while the page has room", async () => {
    const posts = [post(6, "Trip times adjusted")];

    expect(
      await deliver({ messages: [severe], posts }, { messages: [elsewhere], posts }),
    ).toMatchObject([
      { pushed: 1, cleared: 0, freshness: "live" },
      { pushed: 0, cleared: 1, freshness: "live" },
    ]);
  });
});
