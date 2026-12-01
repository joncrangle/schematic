import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyAlert, AgencyProvider, SchematicStationIndexEntry } from "~/agencies/types";
import { allProviders } from "~/agencies/registry";
import { canonicalAlertRouteId } from "~/domain/riderNames";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import { AgencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

/** Each drawn line a listed station reaches only through the route one of its boarding IDs names. */
const indirectBoardings = allProviders().flatMap((provider) => {
  const drawn = new Set(provider.schematic?.lines.map((line) => line.id));
  return (provider.schematic?.stationIndex ?? []).flatMap((station) =>
    [
      ...new Set(
        station.departureRouteIds?.map((id) => canonicalAlertRouteId(id, provider.manifest)),
      ),
    ]
      .filter((lineId) => drawn.has(lineId) && !station.lines.includes(lineId))
      .map((lineId) => ({ provider, station, lineId })),
  );
});

/** Pushes to a line rider as the line's suspension gives way to a closure at the station. */
async function pushesAfterLineReopens(
  provider: AgencyProvider,
  station: SchematicStationIndexEntry,
  lineId: string,
) {
  const agencyId = provider.manifest.id;
  const now = Date.now();
  let pushes = 0;
  const repository = createMemorySubscriptionRepository();
  const dependencies = Layer.merge(
    repository,
    createMockVapidClient(async () => {
      pushes += 1;
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const evaluator = await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* SubscriptionRepository).upsertSubscription({
        id: "rider",
        endpoint: "https://push.example.test/rider",
        p256dh: "fictional-key",
        auth: "fictional-auth",
        timezone: "UTC",
        favouriteLines: [{ agencyId, lineId }],
        favouriteStations: [],
        favouriteSurfaceRoutes: [],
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
        createdAt: now,
        updatedAt: now,
      });
      return yield* AlertEvaluatorService;
    }).pipe(
      Effect.provide(createLiveAlertEvaluatorService().pipe(Layer.provideMerge(dependencies))),
    ),
  );
  const runner = new AgencyTaskRunner({
    buildStack: async () => ({ evaluator }),
    vapidConfig: () => ({ publicKey: "public", privateKey: "private", subject: "mailto:test" }),
  });
  const severe = {
    kind: "suspension",
    severity: "severe",
    lifecycle: "active",
    startsAt: now - 1_000,
    updatedAt: now,
  } as const;
  const lineNotice: AgencyAlert = {
    ...severe,
    id: "line",
    title: "Line suspended",
    scope: "line",
    affectedLineIds: [lineId],
  };
  const closure: AgencyAlert = {
    ...severe,
    id: "closure",
    title: "Stop closed",
    scope: "station",
    affectedStations: [{ stationId: station.schematicId, stationName: station.name }],
  };
  for (const alert of [lineNotice, closure]) {
    await runner.evaluateSnapshot(provider, {
      agencyId,
      generatedAt: now,
      freshness: "live",
      alerts: [alert],
    });
  }
  return pushes;
}

describe("registered stations boarding a line through another route ID", () => {
  it("hold that line's all-clear while closed", async () => {
    const wrong: string[] = [];
    for (const { provider, station, lineId } of indirectBoardings) {
      // One push is the suspension; a second would announce the line resumed.
      if ((await pushesAfterLineReopens(provider, station, lineId)) !== 1)
        wrong.push(`${provider.manifest.id}: ${station.name} on ${lineId}`);
    }

    expect(wrong).toEqual([]);
  });
});
