import { afterEach, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { AgencyAlert, AgencyManifestConfig, AgencySnapshot } from "~/agencies/types";
import { dangerouslyRegisterProvider, dangerouslyResetProviders } from "~/agencies/registry";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import type { InvocationBudget } from "~/infrastructure/http/InvocationIo";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import type { D1DatabaseBinding } from "~/infrastructure/storage/RuntimeBindings";
import {
  makeD1SubscriptionRepositoryService,
  SubscriptionRepository,
  type SubscriptionRepositoryService,
} from "~/infrastructure/storage/SubscriptionRepository";
import { agencyTaskRunner } from "~/services/AgencyTaskRunner";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";
import { resetSchedulerForTests } from "~/services/notifications/ProductionScheduler";
import { makeTestProvider } from "./agency-fixtures";
import {
  captureServerEnvChannels,
  clearServerEnvChannels,
  setGlobalEnvChannel,
} from "./env-channels";
import { createMemoryD1 } from "./memoryD1";

/**
 * Runs the real scheduler and evaluator over a ledger, a feed and a push service that a test
 * controls. Import it before anything else in the suite, so its mocks are in place first.
 */

const hoisted = vi.hoisted(() => ({
  ledger: {
    /** The store each scheduled run opens, given the queries it may spend. */
    open: undefined as
      | ((budget: InvocationBudget | undefined) => SubscriptionRepositoryService)
      | undefined,
  },
  warnings: [] as string[],
}));
export const ledger = hoisted.ledger;
/** What the scheduler logged as a warning. */
export const warnings = hoisted.warnings;

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("./agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
vi.mock("~/infrastructure/storage/SubscriptionRepository", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/infrastructure/storage/SubscriptionRepository")>();
  return {
    ...actual,
    createLiveNotificationsRepositoryLayer: (
      options: Parameters<typeof actual.createLiveNotificationsRepositoryLayer>[0],
    ) =>
      Layer.sync(actual.SubscriptionRepository, () => hoisted.ledger.open!(options?.queryBudget)),
  };
});
vi.mock("~/infrastructure/logging/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (message: string) => hoisted.warnings.push(message),
    error: vi.fn(),
    getLevel: () => "none",
  },
}));

const vapidVarNames = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const restoreEnvChannels = captureServerEnvChannels(vapidVarNames);

/** Forgets the last run's agencies, clock and stubs. */
async function reset() {
  await resetSchedulerForTests();
  dangerouslyResetProviders();
  ledger.open = undefined;
  warnings.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}
afterEach(async () => {
  vi.useRealTimers();
  restoreEnvChannels();
  await reset();
});

export const ALL_DAY = {
  id: "all-day",
  label: "All day",
  enabled: true,
  days: [0, 1, 2, 3, 4, 5, 6],
  start: "00:00",
  end: "23:59",
};

/** A rider whose window is always open, following what the test says. */
export const makeRider = (
  id: string,
  { window, ...overrides }: Partial<PushSubscriptionRecord> & { window?: object } = {},
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://example.test/${id}`,
  auth: "fictional-auth",
  p256dh: "fictional-key",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [{ ...ALL_DAY, ...window }],
  timezone: "UTC",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...overrides,
});

export const makeSuspension = (id: string, overrides: Partial<AgencyAlert> = {}): AgencyAlert => ({
  id,
  title: `Service suspended ${id}`,
  kind: "suspension",
  severity: "severe",
  lifecycle: "active",
  scope: "line",
  affectedLineIds: ["1"],
  startsAt: 0,
  updatedAt: 0,
  ...overrides,
});

/** Answers a push. Accepts it when this returns nothing. */
export type Send = (
  ...push: Parameters<Answer>
) => Awaited<ReturnType<Answer>> | void | Promise<Awaited<ReturnType<Answer>> | void>;
type Answer = Parameters<typeof createMockVapidClient>[0] & {};
export const ACCEPTED = { success: true, statusCode: 201, expired: false } as const;

interface SchedulerOptions {
  readonly agencies: readonly string[];
  /** What an agency's manifest says beyond its ID and feed. */
  readonly manifests?: Readonly<Record<string, Partial<AgencyManifestConfig>>>;
  readonly network?: Parameters<typeof makeTestProvider>[1];
  readonly hosting?: "Workers" | "self-hosted";
  /** Reads one agency's feed. A live, complete read unless it says otherwise. */
  readonly read: (
    agencyId: string,
    locale: string | undefined,
  ) => Partial<AgencySnapshot> | Promise<Partial<AgencySnapshot>>;
  readonly send: Send;
  readonly riders?: readonly PushSubscriptionRecord[];
  /** Where the evaluator saves. An empty SQL ledger unless given. */
  readonly repository?: SubscriptionRepositoryService;
  readonly evaluator?: Parameters<typeof createLiveAlertEvaluatorService>[0];
}

/** Sets up one scheduler. Its scheduled runs open the same ledger, within their query budget. */
export async function openScheduler({
  agencies,
  manifests = {},
  network,
  hosting = "Workers",
  read,
  send,
  riders = [],
  repository: given,
  evaluator: options,
}: SchedulerOptions) {
  await reset();
  clearServerEnvChannels(vapidVarNames);
  setGlobalEnvChannel({
    VAPID_PUBLIC_KEY: "fictional-public",
    VAPID_PRIVATE_KEY: "fictional-private",
  });
  if (hosting === "Workers") vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  for (const id of agencies)
    dangerouslyRegisterProvider(
      makeTestProvider(
        {
          id,
          alerts: [
            { type: "json", parser: "generic-alert-feed", url: `https://example.test/${id}` },
          ],
          ...manifests[id],
        },
        network,
      ),
    );
  const runtimeModule = await import("~/services/AgencyRuntime");
  const createRuntime = runtimeModule.createAgencyRuntime;
  vi.spyOn(runtimeModule, "createAgencyRuntime").mockImplementation((provider, runtime) => ({
    ...createRuntime(provider, runtime),
    hasSnapshot: true,
    getSnapshot: async (locale) => ({
      agencyId: provider.manifest.id,
      generatedAt: Date.now(),
      freshness: "live",
      alerts: [],
      ...(await read(provider.manifest.id, locale)),
    }),
  }));
  const db: D1DatabaseBinding = await createMemoryD1();
  const over = (queryBudget?: InvocationBudget) =>
    makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "UTC", queryBudget });
  const repository = given ?? over();
  ledger.open = given ? () => given : over;
  for (const rider of riders) await Effect.runPromise(repository.upsertSubscription(rider));
  const evaluator = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* AlertEvaluatorService;
    }).pipe(
      Effect.provide(
        createLiveAlertEvaluatorService(options).pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(SubscriptionRepository, repository),
              createMockVapidClient(async (...push) => (await send(...push)) ?? ACCEPTED),
            ),
          ),
        ),
      ),
    ),
  );
  vi.spyOn(agencyTaskRunner, "getEvaluationStackEffect").mockReturnValue(
    Effect.succeed({ evaluator }),
  );
  return { db, over, repository, evaluator };
}
