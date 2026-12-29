import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, type Layer } from "effect";
import type {
  AlertDeliveryRecord,
  AlertDeliveryStatus,
  PushSubscriptionRecord,
} from "~/domain/notifications/types";
import {
  createD1SubscriptionRepository,
  createMemorySubscriptionRepository,
  SubscriptionRepository,
  type AlertDeliveryClaim,
  type EvaluationLease,
  type SubscriptionRepositoryService,
} from "~/infrastructure/storage/SubscriptionRepository";
import { createMemoryD1 } from "../helpers/memoryD1";

/**
 * Replays and tests read the in-memory ledger and production reads the SQL one, so the two
 * must decide alike. Each seed drives both through the same long run of claims, outcomes,
 * holds, batched writes and policy changes, comparing every answer and the whole ledger.
 */

const START = Date.parse("2026-10-14T12:00:00Z");
const MINUTE = 60_000;
const AGENCIES = ["north", "south"];
const RIDERS = ["ana", "ben", "cy"];
const LOCALES = ["en-CA", "fr-CA"] as const;
/** One key of each kind the ledger treats differently, and a debt whose key ends like a trip's. */
const INCIDENTS = [
  { key: "v2-aa", alertId: "closure" },
  { key: "v2-bb", alertId: "closure" },
  { key: "v2-cc-t", alertId: "closure" },
  { key: "v2-dd-w", alertId: "raised" },
  { key: "v2-ee-title", alertId: "title:stop" },
  { key: "\u001fdebt:v2-cc-t", alertId: "\u001fdebt:closure" },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

/** A small repeatable generator, so a failing seed fails again. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return (state >>> 8) / 0x80_0000;
  };
  return {
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

const open = async (layer: Layer.Layer<SubscriptionRepository>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* SubscriptionRepository;
    }).pipe(Effect.provide(layer)),
  );

const sorted = <T>(rows: readonly T[]) => rows.map((row) => JSON.stringify(row)).sort();

/**
 * A rewritten row keeps its first ID only in SQL, and nothing reads it. Only an outstanding
 * row's absence and hold mean anything.
 */
const readable = ({ id: _, absentSince, lapsedSince, revision, ...row }: AlertDeliveryRecord) => ({
  ...Object.fromEntries(Object.entries(row).sort()),
  revision: revision ?? 0,
  ...(row.status === "active_sent" ? { absentSince, lapsedSince } : {}),
});

describe("the in-memory and SQL ledgers", () => {
  it.each([1, 2, 3])("decide alike through long run %i", async (seed) => {
    const { chance, pick } = dice(seed);
    const stores = [
      await open(createMemorySubscriptionRepository({ now: () => Date.now() })),
      await open(
        createD1SubscriptionRepository(await createMemoryD1(), { fallbackTimezone: "UTC" }),
      ),
    ];
    const both = async <T>(
      run: (store: SubscriptionRepositoryService) => Effect.Effect<T, unknown>,
    ) => {
      const [memory, sql] = [
        await Effect.runPromise(run(stores[0]!)),
        await Effect.runPromise(run(stores[1]!)),
      ];
      return [memory, sql] as const;
    };
    const agree = async <T>(
      label: string,
      run: (store: SubscriptionRepositoryService) => Effect.Effect<T, unknown>,
    ): Promise<T> => {
      const [memory, sql] = await both(run);
      expect({ label, answer: sql ?? null }).toEqual({ label, answer: memory ?? null });
      return memory;
    };

    const subscription = (id: string, policyRevision: number): PushSubscriptionRecord => ({
      id,
      endpoint: `https://push.example.test/${id}`,
      p256dh: "fictional-key",
      auth: "fictional-auth",
      timezone: "UTC",
      favouriteLines: [],
      favouriteStations: chance(0.7) ? [{ agencyId: pick(AGENCIES), stationName: "Stop" }] : [],
      favouriteSurfaceRoutes: [],
      commuteSchedules: chance(0.8)
        ? [
            {
              id: "commute",
              label: "Commute",
              enabled: chance(0.7),
              days: chance(0.8) ? [1] : [],
              start: "08:00",
              end: "09:00",
            },
          ]
        : [],
      locale: pick(LOCALES),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      policyRevision,
    });
    for (const id of RIDERS) {
      const rider = subscription(id, 1);
      await both((store) => store.upsertSubscription(rider));
    }

    const claims: AlertDeliveryClaim[] = [];
    let written = 0;
    /** How many rows each shared all-clear claimed. */
    const together: number[] = [];
    const leases: (readonly [EvaluationLease, EvaluationLease])[] = [];
    /** Rows as some earlier read saw them, so writes can be based on a stale one. */
    let reads: AlertDeliveryRecord[] = [];
    // The in-memory store forgets an expired claim at once and SQL within a day, so none is used.
    const recent = () => {
      const held = claims.slice(-4).filter((claim) => claim.expiresAt > Date.now());
      return held.length > 0 ? pick(held) : undefined;
    };
    const maybe = <T>(share: number, value: T) => (chance(share) ? value : undefined);
    const mergedIds = () => maybe(0.4, [pick(["m1", "m2"]), pick(["m3", "m4"])]);

    const steps: Record<string, () => Promise<unknown>> = {
      claim: async () => {
        const incident = pick(INCIDENTS);
        const phase = chance(0.6) ? "active" : "recovery";
        const read = pick(reads.length > 0 ? reads : [undefined]);
        const row = phase === "recovery" && chance(0.9) ? read : undefined;
        const claim: AlertDeliveryClaim = {
          agencyId: row?.agencyId ?? pick(AGENCIES),
          alertId: row?.alertId ?? incident.alertId,
          incidentKey: row?.incidentKey ?? incident.key,
          subscriptionId: row?.subscriptionId ?? pick(RIDERS),
          localeScope: chance(0.5) ? "*" : (row?.locale ?? "en-CA"),
          locale: row?.locale ?? pick(LOCALES),
          phase,
          ownerToken: `owner-${claims.length}`,
          claimedAt: Date.now(),
          expiresAt: Date.now() + 2 * MINUTE,
          deliveredSince: maybe(0.4, Date.now() - pick([0, 1, 5]) * MINUTE),
          expectedRevision: maybe(0.5, row?.revision ?? 0),
        };
        if (await agree("claim", (store) => store.claimDelivery(claim))) claims.push(claim);
        else if (chance(0.2)) claims.push(claim);
      },
      complete: async () => {
        const claim = recent();
        if (!claim) return Promise.resolve();
        const delivery = {
          id: `row-${claim.ownerToken}`,
          agencyId: claim.agencyId,
          alertId: claim.alertId,
          incidentKey: claim.incidentKey,
          subscriptionId: claim.subscriptionId,
          lineId: maybe(0.5, "1"),
          routeId: maybe(0.5, "9"),
          status: claim.phase === "active" ? ("active_sent" as const) : ("cleared_sent" as const),
          deliveredAt: Date.now() - pick([0, 0, 2]) * MINUTE,
          locale: claim.locale as (typeof LOCALES)[number],
          lapsedSince: maybe(0.2, Date.now()),
          mergedAlertIds: mergedIds(),
        };
        await agree("complete", (store) => store.completeDeliveryClaim(claim, delivery));
      },
      release: () => {
        const claim = recent();
        if (!claim) return Promise.resolve();
        return agree("release", (store) => store.releaseDeliveryClaim(claim));
      },
      clearTogether: async () => {
        const agencyId = pick(AGENCIES);
        const subscriptionId = pick(RIDERS);
        // Two incidents one all-clear can name: rule-raised ones, or ordinary ones.
        const keys = chance(0.5) ? ["v2-dd-w", "v2-de-w"] : ["v2-aa", "v2-ab"];
        const pushed = keys.map((incidentKey): AlertDeliveryRecord => ({
          id: `pair-${together.length}-${incidentKey}`,
          agencyId,
          alertId: `pair-${incidentKey}`,
          incidentKey,
          subscriptionId,
          status: "active_sent",
          deliveredAt: Date.now(),
          locale: "en-CA",
        }));
        await agree("push a pair", (store) => store.recordDeliveries(pushed, Date.now()));
        const rows = await agree("read the pair", (store) =>
          store.getDeliveriesForSubscription(agencyId, subscriptionId).pipe(
            Effect.map((all) =>
              all
                .filter((row) => row.alertId.startsWith("pair-") && keys.includes(row.incidentKey))
                .map(readable)
                .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)),
            ),
          ),
        );
        const group = (rows as unknown as AlertDeliveryRecord[]).map((row): AlertDeliveryClaim => ({
          agencyId,
          alertId: row.alertId,
          incidentKey: row.incidentKey,
          subscriptionId,
          localeScope: "*",
          locale: row.locale ?? "en-CA",
          phase: "recovery",
          ownerToken: `together-${together.length}`,
          claimedAt: Date.now(),
          expiresAt: Date.now() + 2 * MINUTE,
          expectedRevision: (row.revision ?? 0) + (chance(0.2) ? 1 : 0),
        }));
        if (group.length === 0) return;
        const claimed = await agree("claim together", (store) =>
          store.claimAllClears(group).pipe(Effect.map((keys) => [...keys].sort())),
        );
        together.push(claimed.length);
        const now = Date.now();
        await (chance(0.6)
          ? agree("complete together", (store) => store.completeAllClears(group[0]!, now))
          : agree("release together", (store) => store.releaseAllClears(group[0]!)));
      },
      fail: () => {
        const claim = recent();
        if (!claim) return Promise.resolve();
        const failure = {
          attemptedAt: Date.now(),
          hardFailure: chance(0.5),
          retryAfterAt: maybe(0.3, Date.now() + pick([1, 90]) * MINUTE),
          firstRetryAtOnce: chance(0.5),
        };
        return agree("fail", (store) => store.recordPushFailure(claim, failure));
      },
      hold: () => {
        const claim = recent();
        if (!claim) return Promise.resolve();
        const until = Date.now() + pick([1, 3]) * MINUTE;
        const hold = pick([
          "holdPushes",
          "holdStationSends",
          "holdTripSends",
          "holdRaisedSends",
        ] as const);
        return agree(hold, (store) => store[hold](claim, until));
      },
      write: async () => {
        const rows = new Map<string, AlertDeliveryRecord>();
        for (let count = pick([1, 2, 3]); count > 0; count -= 1) {
          const incident = pick(INCIDENTS);
          const base: AlertDeliveryRecord = chance(0.8)
            ? pick(reads.length > 0 ? reads : [undefined])!
            : {
                id: `write-${(written += 1)}`,
                agencyId: pick(AGENCIES),
                alertId: incident.alertId,
                incidentKey: incident.key,
                subscriptionId: pick([...RIDERS, "gone"]),
                status: "active_sent",
                deliveredAt: Date.now(),
                locale: "en-CA",
              };
          if (!base) continue;
          const status = pick<AlertDeliveryStatus>([
            "active_sent",
            "active_sent",
            "cleared_silent",
            "cleared_sent",
            "push_owed",
          ]);
          const isOutstanding = status === "active_sent";
          // Only a new push makes a closed or owed row outstanding.
          const isPushed = isOutstanding && base.status !== "active_sent";
          rows.set(`${base.agencyId}:${base.alertId}:${base.subscriptionId}`, {
            ...base,
            status,
            deliveredAt: isPushed ? Date.now() : base.deliveredAt + pick([0, 0, 0, 1, -1]) * MINUTE,
            absentSince: maybe(isOutstanding ? 0.3 : 0, Date.now()),
            lapsedSince: maybe(isOutstanding ? 0.3 : 0, Date.now()),
            mergedAlertIds: mergedIds(),
            mergedAbsentSince: maybe(0.3, { m1: Date.now() }),
          });
        }
        await agree("write", (store) => store.recordDeliveries([...rows.values()], Date.now()));
      },
      absence: () => {
        const updates = reads
          .filter(() => chance(0.4))
          .map((delivery) => ({
            delivery,
            change: pick(["missing", "missing", "present", "retire"] as const),
          }));
        return agree("absence", (store) => store.updateDeliveryAbsence(updates, Date.now()));
      },
      strand: () => {
        const now = Date.now() + pick([0, 8]) * 24 * 60 * MINUTE;
        return agree("strand", (store) => store.retireStrandedStationDeliveries(now));
      },
      policy: () => {
        const next = subscription(pick(RIDERS), pick([1, 2, 3]));
        return agree("policy", (store) => store.upsertSubscription(next));
      },
      lease: async () => {
        const waitingUntil = maybe(0.4, Date.now() + 3 * MINUTE);
        const [memory, sql] = await both((store) =>
          store.acquireEvaluationLease("evaluate-alerts", Date.now(), 2 * MINUTE, waitingUntil),
        );
        expect({ taken: sql !== null, cursor: sql?.recipientCursor }).toEqual({
          taken: memory !== null,
          cursor: memory?.recipientCursor,
        });
        if (memory && sql) leases.push([memory, sql]);
      },
      unlease: async () => {
        const pair = pick(leases.slice(-2));
        const processed = maybe(0.7, pick([0, 1, 4]));
        for (const lease of pair ?? []) await Effect.runPromise(lease.release(processed));
      },
    };
    const order = [
      ...Array<string>(6).fill("claim"),
      ...Array<string>(5).fill("complete"),
      ...Array<string>(4).fill("write"),
      ...Array<string>(3).fill("clearTogether"),
      ...Object.keys(steps),
    ];

    for (let step = 0; step < 400; step += 1) {
      const name = pick(claims.length > 0 ? order : ["claim"]);
      await steps[name]!();

      const label = `${step} ${name}`;
      const ledger = await agree(label, (store) =>
        Effect.all({
          rows: Effect.forEach(AGENCIES, (agency) =>
            Effect.forEach(RIDERS, (rider) => store.getDeliveriesForSubscription(agency, rider)),
          ).pipe(
            Effect.map((rows) =>
              rows
                .flat(2)
                .map(readable)
                .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
            ),
          ),
          titles: store
            .getStationDeliveries("north")
            .pipe(Effect.map((rows) => sorted(rows.map((row) => row.subscriptionId)))),
          outstanding: store
            .getOutstandingDeliveryTargets()
            .pipe(
              Effect.map((rows) =>
                rows
                  .map((row) =>
                    JSON.stringify(row, [
                      "agencyId",
                      "subscriptionId",
                      "isDebtOnly",
                      "tripOnlySince",
                      "raisedOnly",
                    ]),
                  )
                  .sort(),
              ),
            ),
          riders: store.getActiveSubscriptions(),
          cursor: store.getRecipientRotationCursor("evaluate-alerts"),
        }),
      );
      if (chance(0.5)) reads = ledger.rows as unknown as AlertDeliveryRecord[];
      if (chance(0.5)) vi.setSystemTime(Date.now() + pick([0.5, 1, 2]) * MINUTE);
    }
    // The run claimed every row of a group, some of one, and none.
    expect(new Set(together)).toEqual(new Set([0, 1, 2]));
  });
});
