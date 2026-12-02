import { describe, expect, it, vi } from "vitest";
import { logger } from "~/infrastructure/logging/logger";
import { Effect } from "effect";
import { TARGET_DEBT_PREFIX } from "~/domain/notifications/targetDebt";
import {
  SubscriptionRepository,
  createD1SubscriptionRepository,
  makeD1SubscriptionRepositoryService,
  type SubscriptionRepositoryService,
  type SubscriptionStorageError,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  ENSURE_SUBSCRIPTION_SCHEMA_SQL,
  SUBSCRIPTION_SCHEMA_VERSION,
} from "~/infrastructure/storage/subscriptionSchema";
import type {
  D1DatabaseBinding,
  D1PreparedStatement,
} from "~/infrastructure/storage/RuntimeBindings";
import {
  MERGED_ALERT_ID_LIMIT,
  type AlertDeliveryRecord,
  type PushSubscriptionRecord,
} from "~/domain/notifications/types";

/**
 * Phase 1 folded the eager schema-bootstrap resolver step into
 * the SQL adapter itself. These cases pin the resulting contract: the CREATE
 * TABLE bootstrap fires lazily on the FIRST operation, BEFORE that operation's
 * user SQL reaches the binding, and exactly once per binding identity.
 */

/** Hand-rolled binding that records how statements reach the database. */
function recordingMockDb(meta: { schema_version: number; pruned_at: number } | null = null): {
  db: D1DatabaseBinding;
  events: string[];
} {
  const events: string[] = [];
  // The repository's SQL is template literals with leading newlines and
  // indentation — flatten it so recorded events are readable assertions.
  const flatten = (sql: string) => sql.replace(/\s+/g, " ").trim();
  const db: D1DatabaseBinding = {
    prepare: (query: string) => {
      let boundValues: unknown[] = [];
      const stmt = {
        bind: (...values: unknown[]) => {
          boundValues = values;
          return stmt;
        },
        first: async <T>() => {
          events.push(`first:${flatten(query)} ${JSON.stringify(boundValues)}`);
          return (query.startsWith("SELECT schema_version") ? meta : null) as T;
        },
        all: async <T>() => {
          events.push(`all:${flatten(query)}`);
          return {
            results: (query.includes("pragma_table_info")
              ? [{ table_name: "push_subscriptions", name: "policy_revision" }]
              : []) as T[],
            success: true,
          };
        },
        run: async () => {
          events.push(`run:${flatten(query)}`);
          return { success: true };
        },
      };
      return Object.assign(stmt, { query: flatten(query) });
    },
    exec: async (sql: string) => {
      events.push(sql === ENSURE_SUBSCRIPTION_SCHEMA_SQL ? "exec:SCHEMA" : `exec:${sql}`);
    },
    batch: async (statements) => {
      events.push(
        `batch:${statements.map((s) => (s as unknown as { query: string }).query).join(" | ")}`,
      );
      return {};
    },
  };
  return { db, events };
}

function makeRecord(): PushSubscriptionRecord {
  return {
    id: "sub-lazy-schema",
    endpoint: "https://push.example.com/sub/1",
    p256dh: "p256dh-key",
    auth: "auth-key",
    favouriteLines: [{ agencyId: "ttc", lineId: "1" }],
    favouriteStations: [],
    favouriteSurfaceRoutes: [],
    commuteSchedules: [],
    timezone: "America/Toronto",
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  };
}

describe("createD1SubscriptionRepository lazy schema bootstrap", () => {
  it("reads outstanding deliveries for a recipient batch in one agency-scoped query", async () => {
    const { db, events } = recordingMockDb();
    const repository = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "America/Toronto",
    });

    const deliveries = await Effect.runPromise(
      repository.getDeliveriesForSubscriptions("fictional-agency", ["sub-one", "sub-two"]),
    );

    expect(deliveries).toEqual([]);
    const historyReads = events.filter(
      (event) => event.startsWith("all:") && event.includes("json_each"),
    );
    expect(historyReads).toHaveLength(1);
    expect(historyReads[0]).toContain("json_each");
    expect(historyReads[0]).toContain("status IN ('active_sent', 'push_owed')");
  });

  it("executes the schema bootstrap before the first operation's user SQL", async () => {
    const { db, events } = recordingMockDb();

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        return yield* repo.upsertSubscription(makeRecord());
      }).pipe(
        Effect.provide(createD1SubscriptionRepository(db, { fallbackTimezone: "America/Toronto" })),
      ),
    );

    expect(events[0]).toContain("first:SELECT schema_version, pruned_at FROM subscription_meta");
    expect(events[1]).toBe("exec:SCHEMA");
    expect(events.at(-1)).toContain("run:INSERT INTO push_subscriptions");
    expect(events).toContain(
      "exec:ALTER TABLE push_subscriptions ADD COLUMN locale TEXT NOT NULL DEFAULT 'en-CA'",
    );
    expect(events).toContain(
      "exec:ALTER TABLE alert_deliveries ADD COLUMN locale TEXT NOT NULL DEFAULT 'en-CA'",
    );
    expect(events).toContain(
      "exec:ALTER TABLE alert_deliveries ADD COLUMN terminal_at INTEGER NOT NULL DEFAULT 0",
    );
    expect(events).toContain(
      "exec:ALTER TABLE alert_deliveries ADD COLUMN absent_since INTEGER NOT NULL DEFAULT 0",
    );
    expect(events).toContain(
      "exec:ALTER TABLE alert_deliveries ADD COLUMN lapsed_since INTEGER NOT NULL DEFAULT 0",
    );
    expect(events).toContain(
      "exec:CREATE INDEX IF NOT EXISTS idx_alert_deliveries_terminal ON alert_deliveries(terminal_at, delivered_at) WHERE status IN ('cleared_sent', 'cleared_silent')",
    );
  });

  it("skips the bootstrap with a single read when the database is at the current schema version", async () => {
    const { db, events } = recordingMockDb({
      schema_version: SUBSCRIPTION_SCHEMA_VERSION,
      pruned_at: Date.now(),
    });
    const repository = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "America/Toronto",
    });

    await Effect.runPromise(repository.getActiveSubscriptions());
    await Effect.runPromise(repository.getActiveSubscriptions());

    expect(events).toHaveLength(3);
    expect(events[0]).toContain("first:SELECT schema_version, pruned_at FROM subscription_meta");
    expect(events.slice(1).every((event) => event.startsWith("all:SELECT subscription.id"))).toBe(
      true,
    );
  });

  it("re-runs the bootstrap and records the version when the database is behind", async () => {
    const { db, events } = recordingMockDb({
      schema_version: SUBSCRIPTION_SCHEMA_VERSION - 1,
      pruned_at: Date.now(),
    });

    await Effect.runPromise(
      makeD1SubscriptionRepositoryService(db, {
        fallbackTimezone: "America/Toronto",
      }).getActiveSubscriptions(),
    );

    expect(events).toContain("exec:SCHEMA");
    const marker = events.findIndex((event) => event.includes("SET schema_version"));
    expect(marker).toBeGreaterThan(events.indexOf("exec:SCHEMA"));
    expect(events[marker]).toContain(`[${SUBSCRIPTION_SCHEMA_VERSION}]`);
  });

  it("does not mistake a database failure for a missing schema", async () => {
    const { db, events } = recordingMockDb();
    const prepare = db.prepare;
    db.prepare = (query) => {
      const stmt = prepare(query);
      if (query.startsWith("SELECT schema_version")) {
        stmt.first = async () => {
          throw new Error("D1 overloaded");
        };
      }
      return stmt;
    };

    const exit = await Effect.runPromiseExit(
      makeD1SubscriptionRepositoryService(db, {
        fallbackTimezone: "America/Toronto",
      }).getActiveSubscriptions(),
    );

    expect(exit._tag).toBe("Failure");
    expect(events).not.toContain("exec:SCHEMA");
  });

  it("prunes at most once a day across isolates by persisting the prune time", async () => {
    const day = 24 * 60 * 60 * 1000;
    const stale = recordingMockDb({
      schema_version: SUBSCRIPTION_SCHEMA_VERSION,
      pruned_at: Date.now() - day - 1000,
    });
    const staleRepository = makeD1SubscriptionRepositoryService(stale.db, {
      fallbackTimezone: "America/Toronto",
    });
    await Effect.runPromise(staleRepository.getActiveSubscriptions());
    await Effect.runPromise(staleRepository.getActiveSubscriptions());

    const batches = stale.events.filter((event) => event.startsWith("batch:"));
    expect(batches).toHaveLength(1);
    expect(batches[0]!.match(/DELETE FROM/g)).toHaveLength(7);
    expect(batches[0]).toContain("UPDATE subscription_meta SET pruned_at = ? WHERE id = 1");

    const recent = recordingMockDb({
      schema_version: SUBSCRIPTION_SCHEMA_VERSION,
      pruned_at: Date.now() - 60_000,
    });
    await Effect.runPromise(
      makeD1SubscriptionRepositoryService(recent.db, {
        fallbackTimezone: "America/Toronto",
      }).getActiveSubscriptions(),
    );
    expect(recent.events.filter((event) => event.startsWith("batch:"))).toEqual([]);
  });

  it("bootstraps exactly once across subsequent operations", async () => {
    const { db, events } = recordingMockDb();
    const layer = createD1SubscriptionRepository(db, { fallbackTimezone: "America/Toronto" });

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        yield* repo.upsertSubscription(makeRecord());
        yield* repo.getActiveSubscriptions();
        yield* repo.getActiveSubscriptions();
      }).pipe(Effect.provide(layer)),
    );

    expect(events.filter((event) => event === "exec:SCHEMA")).toHaveLength(1);
    expect(events.at(-1)).toContain("all:SELECT subscription.id, subscription.endpoint");
  });

  it("shares concurrent and successful bootstrap across adapters of the same binding", async () => {
    const { db, events } = recordingMockDb();
    const first = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "America/Toronto" });
    const second = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "Europe/Stockholm",
    });
    await Promise.all([
      Effect.runPromise(first.getActiveSubscriptions()),
      Effect.runPromise(second.getActiveSubscriptions()),
    ]);
    await Effect.runPromise(
      makeD1SubscriptionRepositoryService(db, {
        fallbackTimezone: "America/Toronto",
      }).getActiveSubscriptions(),
    );
    expect(events.filter((event) => event === "exec:SCHEMA")).toHaveLength(1);
    expect(events.filter((event) => event.includes("pragma_table_info"))).toHaveLength(1);
  });

  it("retries failed bootstrap on the same binding", async () => {
    const { db, events } = recordingMockDb();
    const exec = db.exec;
    let fail = true;
    db.exec = async (sql) => {
      if (fail) throw new Error("temporary database failure");
      return exec(sql);
    };
    const first = makeD1SubscriptionRepositoryService(db, { fallbackTimezone: "America/Toronto" });
    expect((await Effect.runPromiseExit(first.getActiveSubscriptions()))._tag).toBe("Failure");
    fail = false;
    await Effect.runPromise(
      makeD1SubscriptionRepositoryService(db, {
        fallbackTimezone: "America/Toronto",
      }).getActiveSubscriptions(),
    );
    expect(events.filter((event) => event === "exec:SCHEMA")).toHaveLength(1);
  });

  it("maps an empty stored timezone onto the resolved agency's manifest default", async () => {
    const row = {
      id: "sub-blank-tz",
      endpoint: "https://push.example.com/sub/2",
      auth: "auth-key",
      favourite_lines_json: null,
      favourite_stations_json: null,
      favourite_routes_json: null,
      commute_schedules_json: "[]",
      timezone: "",
      created_at: 1,
      updated_at: 1,
    };
    const rowDb: D1DatabaseBinding = {
      prepare: (_query: string) => {
        const stmt: D1PreparedStatement = {
          bind: () => stmt,
          first: async () => null,
          all: async <T>() => ({ results: [row] as T[], success: true }),
          run: async () => ({ success: true }),
        };
        return stmt;
      },
      exec: async () => {},
      batch: async () => ({}),
    };
    const subscriptions = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        return yield* repo.getActiveSubscriptions();
      }).pipe(
        Effect.provide(
          createD1SubscriptionRepository(rowDb, { fallbackTimezone: "Europe/Stockholm" }),
        ),
      ),
    );

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].timezone).toBe("Europe/Stockholm");
    const second = makeD1SubscriptionRepositoryService(rowDb, {
      fallbackTimezone: "America/Vancouver",
    });
    expect((await Effect.runPromise(second.getActiveSubscriptions()))[0]?.timezone).toBe(
      "America/Vancouver",
    );
    expect(subscriptions[0].locale).toBe("en-CA");
  });

  it.each([
    { favourite_lines_json: "not-json" },
    { favourite_routes_json: '["unqualified-route"]' },
    { commute_schedules_json: '[{"enabled":true,"start":"25:00"}]' },
  ])(
    "isolates a malformed stored policy while returning valid subscribers: %j",
    async (invalid) => {
      const row = {
        id: "sub-invalid-json",
        endpoint: "https://push.example.com/sub/invalid",
        p256dh: "p256dh-key",
        auth: "auth-key",
        favourite_lines_json: "[]",
        favourite_stations_json: "[]",
        favourite_routes_json: "[]",
        commute_schedules_json: "[]",
        timezone: "Europe/Stockholm",
        created_at: 1,
        updated_at: 1,
      };
      const validRow = { ...row, id: "valid-device", endpoint: "https://push.example/valid" };
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const rowDb: D1DatabaseBinding = {
        prepare: (_query: string) => {
          const stmt: D1PreparedStatement = {
            bind: () => stmt,
            first: async () => null,
            all: async <T>() => ({
              results: [{ ...row, ...invalid }, validRow] as T[],
              success: true,
            }),
            run: async () => ({ success: true }),
          };
          return stmt;
        },
        exec: async () => {},
        batch: async () => ({}),
      };

      try {
        const subscriptions = await Effect.runPromise(
          Effect.gen(function* () {
            const repo = yield* SubscriptionRepository;
            return yield* repo.getActiveSubscriptions();
          }).pipe(
            Effect.provide(
              createD1SubscriptionRepository(rowDb, { fallbackTimezone: "Europe/Stockholm" }),
            ),
          ),
        );
        expect(subscriptions.map((sub) => sub.id)).toEqual(["valid-device"]);
        expect(warn).toHaveBeenCalledWith(
          "SubscriptionRepository: invalid subscription policies skipped",
          { count: 1 },
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(row.endpoint);
      } finally {
        warn.mockRestore();
      }
    },
  );
});

/**
 * Wire-format regression guard: local miniflare D1's exec() splits
 * input on newlines, so every statement in the schema bootstrap must live on
 * ONE physical line. node/bun sqlite tolerate multi-line SQL, so only this
 * string-shape assertion can catch a regression to pretty-printed DDL.
 */
describe("ENSURE_SUBSCRIPTION_SCHEMA_SQL wire format", () => {
  it("keeps every statement on a single physical line joined by ';\\n'", () => {
    expect(ENSURE_SUBSCRIPTION_SCHEMA_SQL.trim().length).toBeGreaterThan(0);
    for (const fragment of ENSURE_SUBSCRIPTION_SCHEMA_SQL.split(";\n")) {
      expect(fragment.replace(/\s+$/, "")).not.toContain("\n");
    }
  });
});

describe("batched delivery writes", () => {
  it.each(["memory", "sqlite"] as const)(
    "leaves a row that was written later alone (%s)",
    async (adapter) => {
      const { createMemorySubscriptionRepository } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { createMemoryD1 } = await import("../helpers/memoryD1");
      const layer =
        adapter === "memory"
          ? createMemorySubscriptionRepository()
          : createD1SubscriptionRepository(await createMemoryD1(), {
              fallbackTimezone: "America/Toronto",
            });
      const row = {
        id: "newer",
        agencyId: "fictional",
        alertId: "notice",
        incidentKey: "incident",
        subscriptionId: makeRecord().id,
        status: "cleared_sent" as const,
        deliveredAt: 2_000,
      };

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          yield* repo.upsertSubscription(makeRecord());
          yield* repo.recordDelivery(row);
          yield* repo.recordDeliveries(
            [
              { ...row, id: "stale", status: "active_sent", deliveredAt: 1_000 },
              { ...row, id: "other", alertId: "other", status: "push_owed", deliveredAt: 1_000 },
              // A subscription pruned during the same run.
              { ...row, id: "gone", subscriptionId: "gone", status: "push_owed" },
            ],
            3_000,
          );

          const stored = yield* repo.getDeliveriesForSubscriptions("fictional", [
            makeRecord().id,
            "gone",
          ]);
          expect(stored.map(({ alertId, status }) => [alertId, status])).toEqual([
            ["other", "push_owed"],
          ]);
        }).pipe(Effect.provide(layer)),
      );
    },
  );
});

describe.each(["memory", "sqlite"] as const)(
  "a batched write from an older read (%s)",
  (adapter) => {
    const row = {
      id: "row",
      agencyId: "fictional",
      alertId: "notice",
      incidentKey: "incident",
      subscriptionId: makeRecord().id,
      status: "active_sent" as const,
      deliveredAt: 1_000,
      locale: "en-CA" as const,
    };

    async function run(
      steps: (
        repo: SubscriptionRepositoryService,
        read: Effect.Effect<AlertDeliveryRecord | null, SubscriptionStorageError>,
      ) => Effect.Effect<void, SubscriptionStorageError>,
    ) {
      const { createMemorySubscriptionRepository } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { createMemoryD1 } = await import("../helpers/memoryD1");
      const layer =
        adapter === "memory"
          ? createMemorySubscriptionRepository()
          : createD1SubscriptionRepository(await createMemoryD1(), {
              fallbackTimezone: "America/Toronto",
            });
      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          yield* repo.upsertSubscription(makeRecord());
          yield* repo.recordDelivery(row);
          yield* steps(repo, repo.getDelivery("fictional", "notice", makeRecord().id));
        }).pipe(Effect.provide(layer)),
      );
    }

    it("keeps the held state and the merged IDs of both, and does not close the row", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          const old = (yield* read)!;
          yield* repo.recordDeliveries(
            [{ ...old, lapsedSince: 2_000, mergedAlertIds: ["newer"] }],
            2_000,
          );
          yield* repo.recordDeliveries([{ ...old, mergedAlertIds: ["older"] }], 3_000);
          yield* repo.recordDeliveries([{ ...old, status: "cleared_silent" }], 3_000);

          expect(yield* read).toMatchObject({
            status: "active_sent",
            lapsedSince: 2_000,
            mergedAlertIds: ["newer", "older"],
          });
        }),
      );
    });

    it("holds a row it may no longer close, so the incident can return", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          const old = (yield* read)!;
          yield* repo.recordDeliveries([{ ...old, mergedAlertIds: ["newer"] }], 2_000);
          yield* repo.recordDeliveries([{ ...old, status: "cleared_silent" }], 3_000);

          expect(yield* read).toMatchObject({
            status: "active_sent",
            lapsedSince: 3_000,
            mergedAlertIds: ["newer"],
          });
        }),
      );
    });

    it("does not reopen a row closed since it was read", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          const old = (yield* read)!;
          // Absence retirement closes a row without counting as a rewrite.
          yield* repo.updateDeliveryAbsence([{ delivery: old, change: "retire" }], 2_000);
          yield* repo.recordDeliveries([{ ...old, lapsedSince: 3_000 }], 3_000);

          expect((yield* read)?.status).toBe("cleared_silent");
        }),
      );
    });

    it("replaces a row unchanged since it was read", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          yield* repo.recordDeliveries(
            [{ ...(yield* read)!, mergedAlertIds: ["a", "b"], mergedAbsentSince: { b: 1_500 } }],
            2_000,
          );
          const current = (yield* read)!;
          expect(current.mergedAbsentSince).toEqual({ b: 1_500 });

          yield* repo.recordDeliveries(
            [{ ...current, mergedAlertIds: ["a"], mergedAbsentSince: undefined }],
            3_000,
          );

          expect((yield* read)?.mergedAlertIds).toEqual(["a"]);
          expect((yield* read)?.mergedAbsentSince).toBeUndefined();
        }),
      );
    });

    it("caps the union of both lists", async () => {
      const ids = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix}-${i}`);
      await run((repo, read) =>
        Effect.gen(function* () {
          const old = (yield* read)!;
          yield* repo.recordDeliveries([{ ...old, mergedAlertIds: ids("first") }], 2_000);
          yield* repo.recordDeliveries([{ ...old, mergedAlertIds: ids("second") }], 3_000);

          expect((yield* read)?.mergedAlertIds).toEqual([
            ...ids("first"),
            ...ids("second").slice(0, MERGED_ALERT_ID_LIMIT - 20),
          ]);
        }),
      );
    });

    it("keeps a hold recorded while a push was in flight", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          const claim = {
            agencyId: "fictional",
            alertId: "notice",
            incidentKey: "next",
            subscriptionId: makeRecord().id,
            localeScope: "en-CA",
            locale: "en-CA",
            phase: "active" as const,
            ownerToken: "owner",
            claimedAt: 5_000,
            expiresAt: Date.now() + 60_000,
          };
          expect(yield* repo.claimDelivery(claim)).toBe(true);
          yield* repo.recordDeliveries(
            [{ ...(yield* read)!, lapsedSince: 6_000, mergedAlertIds: ["held"] }],
            6_000,
          );

          yield* repo.completeDeliveryClaim(claim, {
            ...row,
            incidentKey: "next",
            deliveredAt: 5_000,
            mergedAlertIds: ["sent"],
          });

          expect(yield* read).toMatchObject({
            deliveredAt: 5_000,
            lapsedSince: 6_000,
            mergedAlertIds: ["sent", "held"],
          });
        }),
      );
    });

    it("refuses an all-clear for a row written since it was read", async () => {
      await run((repo, read) =>
        Effect.gen(function* () {
          const old = (yield* read)!;
          yield* repo.recordDeliveries([{ ...old, mergedAlertIds: ["newer"] }], 2_000);
          const claim = (expectedRevision: number) => ({
            agencyId: "fictional",
            alertId: "notice",
            incidentKey: "incident",
            subscriptionId: makeRecord().id,
            localeScope: "en-CA",
            locale: "en-CA",
            phase: "recovery" as const,
            ownerToken: "owner",
            claimedAt: 5_000,
            expiresAt: 65_000,
            expectedRevision,
          });

          expect(yield* repo.claimDelivery(claim(old.revision ?? 0))).toBe(false);
          expect(yield* repo.claimDelivery(claim((yield* read)!.revision ?? 0))).toBe(true);
        }),
      );
    });
  },
);

describe("large batched writes", () => {
  it("splits them into statements far below the D1 string limit", async () => {
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const db = await createMemoryD1();
    const bound: number[] = [];
    const prepare = db.prepare;
    db.prepare = (query) => {
      const statement = prepare(query);
      const bind = statement.bind;
      statement.bind = (...values) => {
        for (const value of values)
          if (typeof value === "string") bound.push(new TextEncoder().encode(value).length);
        return bind(...values);
      };
      return statement;
    };
    const ids = Array.from({ length: MERGED_ALERT_ID_LIMIT }, (_, i) => `${i}-${"é".repeat(100)}`);
    const rows = Array.from({ length: 400 }, (_, index) => ({
      id: `row-${index}`,
      agencyId: "fictional",
      alertId: `notice-${index}`,
      incidentKey: "incident",
      subscriptionId: makeRecord().id,
      status: "active_sent" as const,
      deliveredAt: 1_000,
      mergedAlertIds: ids,
    }));

    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        yield* repo.upsertSubscription(makeRecord());
        bound.length = 0;
        yield* repo.recordDeliveries(rows, 2_000);

        expect(
          yield* repo.getDeliveriesForSubscriptions("fictional", [makeRecord().id]),
        ).toHaveLength(rows.length);
        expect(bound.filter((bytes) => bytes > 100_000).length).toBeGreaterThan(1);
        expect(Math.max(...bound)).toBeLessThan(600_000);
      }).pipe(
        Effect.provide(createD1SubscriptionRepository(db, { fallbackTimezone: "America/Toronto" })),
      ),
    );
  });
});

describe("owed push retention", () => {
  it.each(["memory", "sqlite"] as const)(
    "closes an owed push nobody could receive, but keeps a recent one (%s)",
    async (adapter) => {
      const { createMemorySubscriptionRepository } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { createMemoryD1 } = await import("../helpers/memoryD1");
      const layer =
        adapter === "memory"
          ? createMemorySubscriptionRepository()
          : createD1SubscriptionRepository(await createMemoryD1(), {
              fallbackTimezone: "America/Toronto",
            });
      const day = 24 * 60 * 60 * 1000;
      const owed = (alertId: string, age: number) => ({
        id: alertId,
        agencyId: "fictional",
        alertId,
        incidentKey: "incident",
        subscriptionId: makeRecord().id,
        status: "push_owed" as const,
        deliveredAt: Date.now() - age,
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          yield* repo.upsertSubscription({
            ...makeRecord(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          yield* repo.recordDeliveries([owed("old", 9 * day), owed("recent", 7 * day)], 0);
          yield* repo.getActiveSubscriptions();

          const kept = yield* repo.getDeliveriesForSubscriptions("fictional", [makeRecord().id]);
          expect(kept.map((row) => row.alertId)).toEqual(["recent"]);
        }).pipe(Effect.provide(layer)),
      );
    },
  );
});

describe("outstanding notification agency selection", () => {
  it("reads outstanding targets through a partial index instead of cleared history", async () => {
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const db = await createMemoryD1();
    const prepare = db.prepare;
    let outstandingQuery = "";
    db.prepare = (query) => {
      if (query.includes("AS leftover_only")) outstandingQuery = query;
      return prepare(query);
    };
    const repository = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "America/Toronto",
    });
    await Effect.runPromise(repository.getOutstandingDeliveryTargets());
    expect(outstandingQuery).not.toBe("");
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN ${outstandingQuery}`)
      .all<{ detail: string }>();
    expect(plan.results?.map((row) => row.detail).join("\n")).toContain(
      "USING INDEX idx_alert_deliveries_outstanding",
    );
    expect(plan.results?.map((row) => row.detail).join("\n")).not.toContain("USE TEMP B-TREE");
  });

  it("finds station rows through the alert-ID index instead of every outstanding row", async () => {
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const db = await createMemoryD1();
    const prepare = db.prepare;
    const stationQueries: string[] = [];
    db.prepare = (query) => {
      if (query.includes("-title")) stationQueries.push(query);
      return prepare(query);
    };
    const repository = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "America/Toronto",
    });
    await Effect.runPromise(repository.getStationDeliveries("fictional"));
    await Effect.runPromise(repository.retireStrandedStationDeliveries(0));

    expect(stationQueries).toHaveLength(2);
    for (const query of stationQueries) {
      const marks = (query.match(/\?/g) ?? []).length;
      const plan = await prepare(`EXPLAIN QUERY PLAN ${query}`)
        .bind(...Array.from({ length: marks }, () => "title:"))
        .all<{ detail: string }>();
      const details = plan.results!.map((row) => row.detail).join("\n");
      expect(details).toMatch(/SEARCH alert_deliveries USING INDEX .*alert_id>\? AND alert_id<\?/);
      expect(details).not.toMatch(/SCAN alert_deliveries/);
    }
  });

  it("reads a recipient batch's history through a partial index", async () => {
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const db = await createMemoryD1();
    const prepare = db.prepare;
    let historyQuery = "";
    db.prepare = (query) => {
      if (query.includes("status IN ('active_sent', 'push_owed') AND subscription_id"))
        historyQuery = query;
      return prepare(query);
    };
    const repository = makeD1SubscriptionRepositoryService(db, {
      fallbackTimezone: "America/Toronto",
    });
    await Effect.runPromise(repository.getDeliveriesForSubscriptions("fictional", ["rider"]));
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN ${historyQuery}`)
      .bind("fictional", '["rider"]')
      .all<{ detail: string }>();

    expect(plan.results?.map((row) => row.detail).join("\n")).toContain(
      "idx_alert_deliveries_pending",
    );
  });

  it.each(["memory", "sqlite"] as const)(
    "finds active agencies for existing subscribers after favourites change (%s)",
    async (adapter) => {
      const { createMemorySubscriptionRepository } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { createMemoryD1 } = await import("../helpers/memoryD1");
      const layer =
        adapter === "memory"
          ? createMemorySubscriptionRepository()
          : createD1SubscriptionRepository(await createMemoryD1(), {
              fallbackTimezone: "America/Toronto",
            });
      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const sub = { ...makeRecord(), favouriteLines: [] };
          const deleted = { ...sub, id: "deleted", endpoint: "https://example.test/deleted" };
          yield* repo.upsertSubscription(sub);
          yield* repo.upsertSubscription(deleted);
          for (const [index, agencyId, status, subscriptionId] of [
            [0, "old-favourite", "active_sent", sub.id],
            [1, "old-favourite", "active_sent", sub.id],
            [2, "already-cleared", "cleared_sent", sub.id],
            [3, "silently-cleared", "cleared_silent", sub.id],
            [4, "deleted-subscriber", "active_sent", deleted.id],
          ] as const) {
            yield* repo.recordDelivery({
              id: `delivery-${index}`,
              alertId: `alert-${index}`,
              incidentKey: `incident-${index}`,
              agencyId,
              status,
              subscriptionId,
              deliveredAt: 0,
            });
          }
          yield* repo.deleteSubscriptionById(deleted.id);
          const targets = yield* repo.getOutstandingDeliveryTargets();
          expect(targets).toEqual([{ agencyId: "old-favourite", subscriptionId: sub.id }]);
        }).pipe(Effect.provide(layer)),
      );
    },
  );
});

describe.each(["memory", "sqlite"] as const)("push backoff (%s)", (adapter) => {
  it.each([
    { send: "an extra station", incidentKey: "v1-lift-title", remaining: 1 },
    { send: "another", incidentKey: "v1-route", remaining: 0 },
  ])(
    "keeps $remaining failures after $send send is accepted",
    async ({ incidentKey, remaining }) => {
      const { createMemorySubscriptionRepository } =
        await import("~/infrastructure/storage/SubscriptionRepository");
      const { createMemoryD1 } = await import("../helpers/memoryD1");
      const layer =
        adapter === "memory"
          ? createMemorySubscriptionRepository()
          : createD1SubscriptionRepository(await createMemoryD1(), {
              fallbackTimezone: "America/Toronto",
            });
      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* SubscriptionRepository;
          const now = Date.now();
          const sub = { ...makeRecord(), createdAt: now, updatedAt: now };
          yield* repo.upsertSubscription(sub);
          const claim = (key: string, claimedAt: number) => ({
            agencyId: "fictional",
            alertId: key,
            incidentKey: key,
            subscriptionId: sub.id,
            locale: "en-CA" as const,
            localeScope: "en-CA",
            ownerToken: key,
            claimedAt,
            expiresAt: claimedAt + 30_000,
            phase: "active" as const,
          });
          const rejected = claim("v1-rejected", now);
          expect(yield* repo.claimDelivery(rejected)).toBe(true);
          yield* repo.recordPushFailure(rejected, { attemptedAt: now, hardFailure: false });
          yield* repo.releaseDeliveryClaim(rejected);

          // Claimed after the backoff has passed.
          const later = claim(incidentKey, now + 24 * 60 * 60 * 1000);
          expect(yield* repo.claimDelivery(later)).toBe(true);
          yield* repo.completeDeliveryClaim(later, {
            id: incidentKey,
            agencyId: "fictional",
            alertId: incidentKey,
            incidentKey,
            subscriptionId: sub.id,
            locale: "en-CA",
            status: "active_sent",
            deliveredAt: now,
          });

          const [saved] = yield* repo.getActiveSubscriptions();
          expect(saved?.pushRetryCount ?? 0).toBe(remaining);
        }).pipe(Effect.provide(layer)),
      );
    },
  );
});

describe.each(["memory", "sqlite"] as const)("a hold on station sends (%s)", (adapter) => {
  it("refuses only that recipient's station claims, and leaves their retry state", async () => {
    const { createMemorySubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const layer =
      adapter === "memory"
        ? createMemorySubscriptionRepository()
        : createD1SubscriptionRepository(await createMemoryD1(), {
            fallbackTimezone: "America/Toronto",
          });
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const now = Date.now();
        const sub = { ...makeRecord(), createdAt: now, updatedAt: now };
        const other = { ...sub, id: "other", endpoint: "https://push.example.com/sub/2" };
        yield* repo.upsertSubscription(sub);
        yield* repo.upsertSubscription(other);
        const claim = (subscriptionId: string, key: string, claimedAt: number) => ({
          agencyId: "fictional",
          alertId: key,
          incidentKey: key,
          subscriptionId,
          locale: "en-CA" as const,
          localeScope: "en-CA",
          ownerToken: `${subscriptionId}${key}${claimedAt}`,
          claimedAt,
          expiresAt: claimedAt + 30_000,
          phase: "active" as const,
        });
        const station = (subscriptionId: string, at: number) =>
          claim(subscriptionId, "v1-lift-title", at);

        const rejected = station(sub.id, now);
        expect(yield* repo.claimDelivery(rejected)).toBe(true);
        yield* repo.holdStationSends(rejected, now + 120_000);
        yield* repo.releaseDeliveryClaim(rejected);

        expect(yield* repo.claimDelivery(station(sub.id, now + 60_000))).toBe(false);
        expect(yield* repo.claimDelivery(claim(sub.id, "v1-route", now + 60_000))).toBe(true);
        expect(yield* repo.claimDelivery(station(other.id, now + 60_000))).toBe(true);
        expect(yield* repo.claimDelivery(station(sub.id, now + 121_000))).toBe(true);

        const saved = (yield* repo.getActiveSubscriptions()).find(({ id }) => id === sub.id);
        expect(saved?.pushRetryCount ?? 0).toBe(0);
        expect(saved?.pushHardFailureCount ?? 0).toBe(0);
        expect(saved?.pushRetryAt ?? 0).toBe(0);
      }).pipe(Effect.provide(layer)),
    );
  });
});

describe.each(["memory", "sqlite"] as const)("outstanding debt-only pairs (%s)", (adapter) => {
  it("flags a recipient whose only rows in an agency are earlier-target debts", async () => {
    const { createMemorySubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const layer =
      adapter === "memory"
        ? createMemorySubscriptionRepository()
        : createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" });
    const debtKey = `${TARGET_DEBT_PREFIX}route:15\u001fnotice\u001f`;
    const now = Date.now();
    const targets = await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        yield* repo.upsertSubscription({
          id: "rider",
          endpoint: "https://push.example.test/rider",
          p256dh: "key",
          auth: "auth",
          timezone: "UTC",
          favouriteLines: [],
          favouriteStations: [],
          favouriteSurfaceRoutes: [],
          commuteSchedules: [],
          createdAt: now,
          updatedAt: now,
        });
        for (const [agencyId, alertId, incidentKey] of [
          ["owing", debtKey, debtKey],
          ["mixed", debtKey, debtKey],
          ["mixed", "notice", "v1-notice"],
          ["plain", "notice", "v1-notice"],
        ] as const)
          yield* repo.recordDelivery({
            id: `${agencyId}-${incidentKey}`,
            agencyId,
            alertId,
            incidentKey,
            subscriptionId: "rider",
            status: "active_sent",
            deliveredAt: now,
          });
        return yield* repo.getOutstandingDeliveryTargets();
      }).pipe(Effect.provide(layer)),
    );

    expect(targets.filter((target) => target.isDebtOnly).map((target) => target.agencyId)).toEqual([
      "owing",
    ]);
    expect(targets).toHaveLength(3);
  });
});

describe.each(["memory", "sqlite"] as const)("a trips-only delivery (%s)", (adapter) => {
  it("never takes over the notice's row of another kind", async () => {
    const { createMemorySubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const layer =
      adapter === "memory"
        ? createMemorySubscriptionRepository()
        : createD1SubscriptionRepository(await createMemoryD1(), {
            fallbackTimezone: "America/Toronto",
          });
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const sub = makeRecord();
        yield* repo.upsertSubscription(sub);
        const deliver = (incidentKey: string, routeId: string, at: number) =>
          Effect.gen(function* () {
            const claim = {
              agencyId: "fictional",
              alertId: "notice",
              incidentKey,
              subscriptionId: sub.id,
              locale: "en-CA" as const,
              localeScope: "en-CA",
              ownerToken: incidentKey,
              claimedAt: at,
              expiresAt: at + 30_000,
              phase: "active" as const,
            };
            expect(yield* repo.claimDelivery(claim)).toBe(true);
            return yield* repo.completeDeliveryClaim(claim, {
              id: incidentKey,
              agencyId: "fictional",
              alertId: "notice",
              incidentKey,
              subscriptionId: sub.id,
              locale: "en-CA",
              routeId,
              status: "active_sent",
              deliveredAt: at,
            });
          });
        const now = Date.now();

        expect(yield* deliver("v1-route", "A", now)).toBe(true);
        expect(yield* deliver("v1-trips-t", "B", now + 1)).toBe(false);

        expect(yield* repo.getDeliveriesForSubscriptions("fictional", [sub.id])).toMatchObject([
          { incidentKey: "v1-route", routeId: "A" },
        ]);
      }).pipe(Effect.provide(layer)),
    );
  });
});

describe.each(["memory", "sqlite"] as const)("a push service's stated wait (%s)", (adapter) => {
  it("is not shortened by a failure recorded for a send already in flight", async () => {
    const { createMemorySubscriptionRepository } =
      await import("~/infrastructure/storage/SubscriptionRepository");
    const { createMemoryD1 } = await import("../helpers/memoryD1");
    const layer =
      adapter === "memory"
        ? createMemorySubscriptionRepository()
        : createD1SubscriptionRepository(await createMemoryD1(), {
            fallbackTimezone: "America/Toronto",
          });
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* SubscriptionRepository;
        const sub = makeRecord();
        yield* repo.upsertSubscription(sub);
        const now = Date.now();
        const claim = (incidentKey: string) => ({
          agencyId: "fictional",
          alertId: incidentKey,
          incidentKey,
          subscriptionId: sub.id,
          locale: "en-CA" as const,
          localeScope: "en-CA",
          ownerToken: incidentKey,
          claimedAt: now,
          expiresAt: now + 30_000,
          phase: "active" as const,
        });
        const inFlight = claim("v1-aa");
        const limited = claim("v1-bb-w");
        expect(yield* repo.claimDelivery(inFlight)).toBe(true);
        expect(yield* repo.claimDelivery(limited)).toBe(true);
        yield* repo.holdPushes(limited, now + 60 * 60_000);

        for (const attemptedAt of [now, now + 1]) {
          const failure = yield* repo.recordPushFailure(inFlight, {
            attemptedAt,
            hardFailure: false,
            retryAfterAt: undefined,
            firstRetryAtOnce: true,
          });
          expect(failure?.retryAt).toBe(now + 60 * 60_000);
        }
      }).pipe(Effect.provide(layer)),
    );
  });
});
