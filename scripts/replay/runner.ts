import {
  DAY,
  EPOCH,
  MINUTE,
  SECOND,
  emptyOutcome,
  noticeOfId,
  type Locale,
  type NetFault,
  type Outcome,
  type RiderSpec,
  type RunRecord,
  type Sequence,
  type TickCron,
} from "./model";
import { agencyManifest, agencySchematic, snapshotAt } from "./fixtures";
import type { VirtualRuntime } from "./runtime";
import type * as SideModule from "./sideEntry";

export type SideApi = typeof SideModule;

interface SqliteLike {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...values: unknown[]): unknown;
    get(...values: unknown[]): unknown;
    all(...values: unknown[]): unknown[];
  };
}

interface Meter {
  queries: number;
  written: number;
}

/** Counts statements and changed rows on the way to the database, for one binding. */
function metered(raw: SqliteLike, meter: Meter | undefined): SqliteLike {
  return {
    exec: (sql) => {
      if (meter && !/^\s*(BEGIN|COMMIT|ROLLBACK|PRAGMA)/i.test(sql))
        meter.queries += sql.split(";").filter((part) => part.trim()).length;
      return raw.exec(sql);
    },
    prepare: (sql) => {
      const statement = raw.prepare(sql);
      return {
        run: (...values) => {
          const result = statement.run(...values) as { changes?: number };
          if (meter) {
            meter.queries++;
            meter.written += result?.changes ?? 0;
          }
          return result;
        },
        get: (...values) => {
          if (meter) meter.queries++;
          return statement.get(...values);
        },
        all: (...values) => {
          if (meter) meter.queries++;
          return statement.all(...values);
        },
      };
    },
  };
}

interface BudgetLike {
  readonly remaining: number;
  assertAvailable(): void;
  consume(): void;
  reserve(): { consume(): void; release(): void };
}

export interface Harness {
  rt: VirtualRuntime;
  /** Loads module graph `n` (one per simulated isolate); sequences reuse them after a reset. */
  isolate: (n: number) => Promise<SideApi>;
  openDatabase: () => SqliteLike & { close(): void };
}

const LATE_GRACE = 5 * MINUTE;

/** Drives one sequence through one side's real scheduler and evaluator. */
export async function runSequence(seq: Sequence, harness: Harness): Promise<Outcome> {
  const { rt } = harness;
  const outcome = emptyOutcome();
  const primary = await harness.isolate(0);
  const isolates = seq.separateIsolates ? [primary, await harness.isolate(1)] : [primary];
  const slowIsolate = isolates[1] ?? primary;
  rt.reset(EPOCH);

  const runMeter: Meter = { queries: 0, written: 0 };
  const raw = harness.openDatabase();
  const setupBinding = () => primary.makeBinding(metered(raw, undefined));
  const runBinding = primary.makeBinding(metered(raw, runMeter));
  const skips: { t: number; cron: string }[] = [];
  const queryBudgets: { used: number }[] = [];

  const g = globalThis as Record<string, unknown>;
  g.env = { DB_NOTIFICATIONS: runBinding };
  g.__replay = {
    queryBudget: seq.queryBudget,
    log: (level: string, message: string, data: unknown[]) => {
      if (level === "warn" && message.includes("evaluation skipped")) {
        skips.push({ t: rt.now, cron: String((data[0] as { cron?: string } | undefined)?.cron) });
      }
    },
    watchBudget: (budget: BudgetLike, _limit: number, isQuery: boolean): BudgetLike => {
      if (!isQuery) return budget;
      const record = { used: 0 };
      queryBudgets.push(record);
      let cut = false;
      const guard = <T>(operation: () => T): T => {
        try {
          return operation();
        } catch (error) {
          if (!cut) {
            cut = true;
            outcome.budgetCuts.push(rt.now);
          }
          throw error;
        }
      };
      return {
        get remaining() {
          return budget.remaining;
        },
        assertAvailable: () => guard(() => budget.assertAvailable()),
        consume: () => {
          guard(() => budget.consume());
          record.used++;
        },
        reserve: () => {
          const permit = guard(() => budget.reserve());
          record.used++;
          return {
            consume: () => permit.consume(),
            release: () => {
              permit.release();
              record.used--;
            },
          };
        },
      };
    },
  };
  rt.setUserAgent(seq.hosting === "cloudflare" ? "Cloudflare-Workers" : "Bun");
  for (const isolate of isolates) await isolate.resetState();

  // The transport: every push lands here, and the rider's endpoint answers per the script.
  const riderIds = new Set(seq.riders.map((rider) => rider.id));
  const faultFor = (rider: string, t: number): NetFault | undefined =>
    seq.netFaults.find((fault) => fault.rider === rider && fault.from <= t && t < fault.to);
  rt.fetchHandler = async (url, init) => {
    const rider = new URL(url).pathname.split("/").pop() ?? "";
    if (!riderIds.has(rider)) throw new Error("replay: push to an unknown endpoint");
    // The stand-in encryption keeps the plaintext: an 86-byte header, the JSON, a delimiter
    // byte and 16 bytes of tag.
    const body = init?.body as Uint8Array;
    const payload = JSON.parse(new TextDecoder().decode(body.subarray(86, body.length - 17))) as {
      body?: string;
      tag?: string;
      data?: {
        agencyId?: string;
        alertId?: string;
        lineId?: string;
        routeId?: string;
        url?: string;
      };
    };
    const t = rt.now;
    const fault = faultFor(rider, t);
    const data = payload.data ?? {};
    const marker = /N(\d+) rev(\d+)/.exec(payload.body ?? "");
    const active = marker !== null || (data.url ?? "").startsWith("/?alert=");
    const send = {
      t,
      rider,
      agencyId: data.agencyId ?? "",
      phase: active ? ("active" as const) : ("recovery" as const),
      notice: marker ? Number(marker[1]) : noticeOfId(data.alertId ?? ""),
      rev: marker ? Number(marker[2]) : -1,
      alertId: data.alertId ?? "",
      target: data.lineId ? `line:${data.lineId}` : data.routeId ? `route:${data.routeId}` : "-",
      tag: payload.tag ?? "",
      status: 201,
    };
    if (fault?.kind === "hang") {
      await rt.sleep(10 * SECOND);
      send.status = 0;
      outcome.sends.push(send);
      throw new DOMException("The operation timed out.", "TimeoutError");
    }
    await rt.sleep(seq.sendMs);
    const headers = new Headers();
    if (fault?.kind === "503") send.status = 503;
    else if (fault?.kind === "410") send.status = 410;
    else if (fault?.kind === "429" || fault?.kind === "429-after") {
      send.status = 429;
      if (fault.kind === "429-after")
        headers.set("Retry-After", String(fault.retryAfterSec ?? 120));
    }
    outcome.sends.push(send);
    return new Response(null, { status: send.status, headers });
  };

  const feedDelay = (agencyId: string, t: number) =>
    seq.slowFeeds.find(
      (slow) =>
        (slow.agencyId === undefined || slow.agencyId === agencyId) &&
        slow.from <= t &&
        t < slow.to,
    )?.ms ?? seq.feedMs;

  const riderRecord = (rider: RiderSpec, revision: number) => ({
    id: rider.id,
    endpoint: `https://fcm.googleapis.com/fcm/send/${rider.id}`,
    p256dh: "replay-client-key",
    auth: "replay-client-auth",
    locale: rider.locale,
    timezone: "UTC",
    favouriteLines: rider.lines,
    favouriteStations: rider.stations,
    favouriteSurfaceRoutes: rider.routes,
    commuteSchedules: rider.schedules.map((schedule, index) => ({
      id: `w${index}`,
      label: `Window ${index}`,
      enabled: true,
      ...schedule,
    })),
    createdAt: EPOCH,
    updatedAt: EPOCH + revision,
    policyRevision: revision,
  });

  const ridersNow = new Map(seq.riders.map((rider) => [rider.id, rider]));
  const setup = setupBinding();
  for (const isolate of isolates) {
    for (const agency of seq.agencies) {
      isolate.registerAgency({
        manifest: agencyManifest(agency),
        schematic: agencySchematic(agency),
        snapshot: async (locale) => {
          await rt.sleep(feedDelay(agency.id, rt.now));
          const t = rt.now;
          const read = snapshotAt(seq, agency.id, locale as Locale, t);
          outcome.reads.push({ t, agencyId: agency.id, locale: locale as Locale, mode: read.mode });
          return read.snapshot as never;
        },
      });
    }
  }
  for (const rider of seq.riders) await primary.putRider(setup, riderRecord(rider, 1) as never);

  let inFlight = 0;
  const start = (api: SideApi, cron: "fast" | "slow", reported: TickCron) => {
    const startedAt = rt.now;
    const skipsBefore = skips.length;
    inFlight++;
    const finish = (failed: boolean) => {
      inFlight--;
      const record: RunRecord = {
        t: startedAt,
        cron: reported === "cycle" ? "cycle" : cron,
        durationMs: rt.now - startedAt,
        skipped:
          skips.length > skipsBefore && skips.slice(skipsBefore).some((s) => s.t >= startedAt),
        failed,
      };
      outcome.runs.push(record);
    };
    api.fire(seq.hosting, cron, startedAt).then(
      () => finish(false),
      () => finish(true),
    );
  };

  let revision = 1;
  let rowsAtLiveEnd: number | undefined;
  for (const event of seq.events) {
    if (rowsAtLiveEnd === undefined && event.t > seq.liveEnd + 10 * MINUTE)
      rowsAtLiveEnd = runMeter.written;
    await rt.advanceTo(event.t);
    if (event.kind === "tick") {
      if (event.cron === "cycle") start(primary, "fast", "cycle");
      else {
        if (event.cron === "fast" || event.cron === "both") start(primary, "fast", event.cron);
        if (event.cron === "slow" || event.cron === "both") start(slowIsolate, "slow", event.cron);
      }
    } else {
      const next = { ...ridersNow.get(event.rider)!, ...event.patch };
      ridersNow.set(event.rider, next);
      await primary.putRider(setup, riderRecord(next, ++revision) as never);
    }
  }
  rowsAtLiveEnd ??= runMeter.written;
  for (let guard = 0; inFlight > 0 && guard < 3_000; guard++)
    await rt.advanceTo(rt.now + SECOND * 10);
  await rt.advanceTo(rt.now + MINUTE);

  const rows = raw
    .prepare(
      "SELECT agency_id, alert_id, subscription_id, status, line_id, route_id FROM alert_deliveries WHERE status IN ('active_sent', 'push_owed')",
    )
    .all() as {
    agency_id: string;
    alert_id: string;
    subscription_id: string;
    status: string;
    line_id: string | null;
    route_id: string | null;
  }[];
  outcome.openRows = rows.map((row) => ({
    rider: row.subscription_id,
    agencyId: row.agency_id,
    alertId: row.alert_id,
    notice: noticeOfId(row.alert_id),
    status: row.status,
    target: row.line_id ? `line:${row.line_id}` : row.route_id ? `route:${row.route_id}` : "-",
  }));
  outcome.queries = runMeter.queries;
  outcome.rowsWritten = rowsAtLiveEnd;
  outcome.days = Math.max(1 / 24, (seq.liveEnd - EPOCH) / DAY);
  outcome.invocationQueries = queryBudgets.map((budget) => budget.used);
  outcome.runs.sort((a, b) => a.t - b.t);
  raw.close();
  g.env = undefined;
  g.__replay = undefined;
  for (const isolate of isolates) await isolate.resetState();
  return outcome;
}

export { LATE_GRACE };
