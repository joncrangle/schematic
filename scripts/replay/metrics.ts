import {
  CAUSES,
  SideFacts,
  accepted,
  explain,
  isFalseAllClear,
  reaches,
  spellFor,
  targetFollowed,
  stretchEnd,
  spellsOf,
  type Spell,
} from "./analysis";
import { HOUR, MINUTE, type Send, type Sequence } from "./model";

export interface MetricContext {
  seq: Sequence;
  base: SideFacts;
  head: SideFacts;
  spells: Spell[];
}

/** A number per key; keys starting `max.` combine by maximum, the rest by sum. */
export type Measures = Record<string, number>;

export interface Metric {
  id: string;
  title: string;
  /** Keys the report shows, with their column headings. */
  columns: readonly (readonly [key: string, label: string])[];
  /** Keys whose non-zero value makes the sequence a counterexample worth tracing. */
  focus: readonly string[];
  measure(ctx: MetricContext): Measures;
  /** Adds ratios computed from the summed measures. */
  derive?(totals: Measures): Measures;
  /** How many differences head shows from main in these totals; zero when they agree. */
  delta(totals: Measures): number;
}

export const metrics: Metric[] = [];
export const defineMetric = (metric: Metric): void => {
  metrics.push(metric);
};

const bump = (into: Measures, key: string, by = 1) => {
  into[key] = (into[key] ?? 0) + by;
};
const LATE_MS = 5 * MINUTE;
const cadenceOf = (seq: Sequence, agencyId: string) =>
  seq.agencies.find((agency) => agency.id === agencyId)!.cadence;

/** Pushes grouped by a key, in time order. */
function group(sends: readonly Send[], key: (send: Send) => string): Map<string, number[]> {
  const grouped = new Map<string, number[]>();
  for (const send of [...sends].sort((a, b) => a.t - b.t))
    grouped.set(key(send), [...(grouped.get(key(send)) ?? []), send.t]);
  return grouped;
}

const clearKey = (s: Send) => `${s.rider}|${s.agencyId}|${s.notice}|${s.target}`;
const suspensionKey = (s: Send) => `${s.rider}|${s.agencyId}|${s.notice}|${s.rev}|${s.target}`;

defineMetric({
  id: "false-all-clears",
  title: "False all-clears",
  columns: [
    ["base", "main"],
    ["head", "head"],
    ["headOnly", "head only"],
    ["unfollowed", "head, to unfollowed (not judged)"],
  ],
  focus: ["headOnly"],
  delta: (t) => Math.abs((t.head ?? 0) - (t.base ?? 0)) + (t.headOnly ?? 0),
  measure({ seq, base, head }) {
    const out: Measures = {
      base: 0,
      head: 0,
      headOnly: 0,
      unfollowed: head.recovery.filter((send) => !targetFollowed(seq, send, send.t)).length,
    };
    const falseKeys = (facts: SideFacts) => {
      const keys = new Map<string, number>();
      for (const send of facts.recovery)
        if (isFalseAllClear(seq, facts, send))
          keys.set(clearKey(send), (keys.get(clearKey(send)) ?? 0) + 1);
      return keys;
    };
    const baseKeys = falseKeys(base);
    for (const [key, count] of falseKeys(head)) {
      out.head! += count;
      out.headOnly! += Math.max(0, count - (baseKeys.get(key) ?? 0));
    }
    for (const count of baseKeys.values()) out.base! += count;
    return out;
  },
});

/** Each severe stretch of a notice, with the pushes either side made for it to one rider. */
function suspensionPairs({ base, head, spells }: MetricContext) {
  const pairs = new Map<string, { send: Send; spell?: Spell; base: Send[]; head: Send[] }>();
  const add = (side: "base" | "head", send: Send) => {
    const spell = spellFor(spells, send.agencyId, send.notice, send.t);
    // Each wording of a notice is its own suspension: a newer push excuses an older one.
    const key = `${send.rider}|${send.agencyId}|${send.notice}|${spell?.from}|${send.rev}`;
    const pair = pairs.get(key) ?? { send, spell, base: [], head: [] };
    pair[side].push(send);
    pairs.set(key, pair);
  };
  for (const send of base.active) add("base", send);
  for (const send of head.active) add("head", send);
  return [...pairs.values()];
}

defineMetric({
  id: "lost-suspensions",
  title: "Suspensions lost on head",
  columns: [
    ["delivered", "main delivered"],
    ["lost", "lost on head"],
    ...CAUSES.filter((cause) => cause !== "hold").map((cause) => [`lost.${cause}`, cause] as const),
    ["headOnly", "head only"],
  ],
  focus: ["lost.unexplained"],
  delta: (t) => (t.lost ?? 0) + (t.headOnly ?? 0),
  measure(ctx) {
    const out: Measures = { delivered: 0, lost: 0, headOnly: 0 };
    for (const pair of suspensionPairs(ctx)) {
      if (pair.base.length > 0) out.delivered! += 1;
      if (pair.head.length > 0 && pair.base.length === 0) out.headOnly! += 1;
      if (pair.base.length === 0 || pair.head.length > 0) continue;
      const first = pair.base[0]!;
      // Only head's pushes inside this stretch can excuse its loss, never a recurrence's.
      const from = pair.spell?.from ?? first.t;
      const to = pair.spell ? stretchEnd(ctx.spells, pair.spell) : first.t;
      const within = ctx.head.active.filter(
        (s) => s.rider === first.rider && s.t >= from && s.t <= to,
      );
      const newer = within.some(
        (s) => s.agencyId === first.agencyId && s.notice === first.notice && s.rev > first.rev,
      );
      const cause = explain(
        ctx.head,
        {
          rider: first.rider,
          agencyId: first.agencyId,
          cadence: cadenceOf(ctx.seq, first.agencyId),
          notice: first.notice,
          from,
          to,
          due: first.t,
        },
        {
          newerWording: newer,
          // Another notice holding the key, not this notice's own older wording.
          sameKey: (end) =>
            within.some((s) => s.tag === first.tag && s.notice !== first.notice && s.t <= end),
        },
      );
      bump(out, "lost");
      bump(out, `lost.${cause === "hold" ? "unexplained" : cause}`);
    }
    return out;
  },
});

defineMetric({
  id: "all-clears",
  title: "All-clears lost or late",
  columns: [
    ["sent", "main sent"],
    ["lost", "lost"],
    ...CAUSES.filter((cause) => cause !== "wording").map(
      (cause) => [`lost.${cause}`, cause] as const,
    ),
    ["late", "late"],
    ...(
      [
        "backoff",
        "rateLimit",
        "budget",
        "skipped",
        "left",
        "sameKey",
        "hold",
        "unexplained",
      ] as const
    ).map((cause) => [`late.${cause}`, cause] as const),
  ],
  focus: ["lost.unexplained", "late.unexplained"],
  delta: (t) => (t.lost ?? 0) + (t.late ?? 0),
  measure({ seq, base, head, spells }) {
    const out: Measures = { sent: 0, lost: 0, late: 0 };
    const baseClears = group(base.recovery, clearKey);
    const headClears = group(head.recovery, clearKey);
    for (const [key, times] of baseClears) {
      const [rider, agencyId, notice, target] = key.split("|") as [string, string, string, string];
      const theirs = headClears.get(key) ?? [];
      const falseOnBase = new Set(
        base.recovery
          .filter((s) => clearKey(s) === key && isFalseAllClear(seq, base, s))
          .map((s) => s.t),
      );
      times.forEach((tb, i) => {
        if (falseOnBase.has(tb)) return;
        out.sent! += 1;
        const th = theirs[i];
        if (th !== undefined && th - tb <= LATE_MS) return;
        const end = th ?? spells.reduce((latest, s) => Math.max(latest, s.to), tb) + MINUTE;
        // Its own window: from just before main's all-clear until head's, or an hour on.
        const from = tb - 10 * MINUTE;
        const to = th ?? tb + HOUR;
        const held = seq.listings.some(
          (l) =>
            l.agencyId === agencyId &&
            l.severity === "severe" &&
            l.lifecycle === "active" &&
            l.to > tb &&
            l.from < end &&
            reaches(seq, l, target, rider, tb),
        );
        const otherTarget = head.recovery.some(
          (s) =>
            s.rider === rider &&
            s.notice === Number(notice) &&
            s.agencyId === agencyId &&
            s.t >= from &&
            s.t <= to,
        );
        const cause = explain(
          head,
          {
            rider,
            agencyId,
            cadence: cadenceOf(seq, agencyId),
            notice: Number(notice),
            from,
            to,
            due: tb,
            ...(th === undefined ? {} : { until: th }),
          },
          { sameKey: () => otherTarget, held },
        );
        const kind = th === undefined ? "lost" : "late";
        bump(out, kind);
        bump(out, `${kind}.${cause}`);
      });
    }
    return out;
  },
});

defineMetric({
  id: "extra-pushes",
  title: "Extra pushes on head",
  columns: [
    ["suspensions", "extra suspensions"],
    ["allClears", "extra all-clears"],
  ],
  focus: [],
  delta: (t) => (t.suspensions ?? 0) + (t.allClears ?? 0),
  measure({ base, head }) {
    const extra = (a: readonly Send[], b: readonly Send[], key: (s: Send) => string) => {
      const mine = group(a, key);
      const theirs = group(b, key);
      let total = 0;
      for (const [k, times] of mine)
        total += Math.max(0, times.length - (theirs.get(k)?.length ?? 0));
      return total;
    };
    return {
      suspensions: extra(head.active, base.active, suspensionKey),
      allClears: extra(head.recovery, base.recovery, clearKey),
    };
  },
});

defineMetric({
  id: "stranded-rows",
  title: "Stranded rows",
  columns: [
    ["base", "main"],
    ["head", "head"],
    ["headOnly", "head only"],
  ],
  focus: ["headOnly"],
  delta: (t) => Math.abs((t.head ?? 0) - (t.base ?? 0)) + (t.headOnly ?? 0),
  measure({ base, head }) {
    // The drain runs past eight days after the last notice left, so any open row is stranded.
    const keys = (facts: SideFacts) =>
      facts.outcome.openRows.map((r) => `${r.rider}|${r.agencyId}|${r.alertId}`);
    const baseKeys = new Set(keys(base));
    const headKeys = keys(head);
    return {
      base: baseKeys.size,
      head: headKeys.length,
      headOnly: headKeys.filter((key) => !baseKeys.has(key)).length,
    };
  },
});

defineMetric({
  id: "load",
  title: "Rows, queries and run time",
  columns: [
    ["base.rowsPerDay", "main rows/day"],
    ["head.rowsPerDay", "head rows/day"],
    ["base.queriesPerRun", "main queries/run"],
    ["head.queriesPerRun", "head queries/run"],
    ["base.max.runMs", "main max run ms"],
    ["head.max.runMs", "head max run ms"],
  ],
  focus: [],
  delta: (t) =>
    ["rows", "queries", "runs", "max.runMs", "max.queries"].reduce(
      (sum, key) => sum + Math.abs((t[`head.${key}`] ?? 0) - (t[`base.${key}`] ?? 0)),
      0,
    ),
  measure({ base, head }) {
    const side = (name: "base" | "head", facts: SideFacts): Measures => {
      const { outcome } = facts;
      const counted = outcome.invocationQueries.length > 0;
      return {
        [`${name}.rows`]: outcome.rowsWritten,
        [`${name}.days`]: outcome.days,
        [`${name}.queries`]: counted
          ? outcome.invocationQueries.reduce((a, b) => a + b, 0)
          : outcome.queries,
        [`${name}.runs`]: counted ? outcome.invocationQueries.length : outcome.runs.length,
        [`${name}.max.runMs`]: outcome.runs.reduce((m, r) => Math.max(m, r.durationMs), 0),
        [`${name}.max.queries`]: Math.max(0, ...outcome.invocationQueries),
      };
    };
    return { ...side("base", base), ...side("head", head) };
  },
  derive: (t) =>
    Object.fromEntries(
      (["base", "head"] as const).flatMap((name) => [
        [`${name}.rowsPerDay`, (t[`${name}.rows`] ?? 0) / Math.max(1e-9, t[`${name}.days`] ?? 0)],
        [
          `${name}.queriesPerRun`,
          (t[`${name}.queries`] ?? 0) / Math.max(1, t[`${name}.runs`] ?? 0),
        ],
      ]),
    ),
});

export function measureAll(seq: Sequence, baseFacts: SideFacts, headFacts: SideFacts) {
  const ctx: MetricContext = { seq, base: baseFacts, head: headFacts, spells: spellsOf(seq) };
  return Object.fromEntries(metrics.map((metric) => [metric.id, metric.measure(ctx)]));
}

export { accepted };
