import type { Session } from "./session";
import type { Sequence } from "./model";

const MAX_RUNS = 160;

export interface Trace {
  metric: string;
  key: string;
  profile: string;
  seed: number;
  index: number;
  /** Replay with `--trace <file>`; paste the sequence into a test as data. */
  sequence: Sequence;
  /** What the shrunk sequence still shows. */
  value: number;
  runs: number;
  sizes: { before: number; after: number };
}

const size = (seq: Sequence) =>
  seq.riders.length +
  seq.listings.length +
  seq.netFaults.length +
  seq.readFaults.length +
  seq.events.length;

/** Greedy delta debugging: drop whatever the failure survives without. */
export async function shrink(
  session: Session,
  original: Sequence,
  metric: string,
  key: string,
): Promise<Trace> {
  let best = structuredClone(original);
  let runs = 0;
  let value = 0;
  const holds = async (candidate: Sequence): Promise<boolean> => {
    if (runs >= MAX_RUNS) return false;
    runs++;
    const compared = await session.compare(candidate);
    const found = compared.measures?.[metric]?.[key] ?? 0;
    if (found > 0) value = found;
    return found > 0;
  };
  if (!(await holds(best))) return trace(original, best, metric, key, value, runs);

  // Each list is shrunk by trying to remove halves, then quarters, down to single items.
  const lists: {
    name: string;
    items: (s: Sequence) => unknown[];
    without: (s: Sequence, drop: Set<number>) => Sequence;
  }[] = [
    {
      name: "riders",
      items: (s) => s.riders,
      without: (s, drop) => {
        const gone = new Set(s.riders.filter((_, i) => drop.has(i)).map((r) => r.id));
        return {
          ...s,
          riders: s.riders.filter((_, i) => !drop.has(i)),
          netFaults: s.netFaults.filter((f) => !gone.has(f.rider)),
          events: s.events.filter((e) => e.kind !== "rider" || !gone.has(e.rider)),
        };
      },
    },
    {
      name: "notices",
      items: (s) => [...new Set(s.listings.map((l) => `${l.agencyId}|${l.notice}`))],
      without: (s, drop) => {
        const names = [...new Set(s.listings.map((l) => `${l.agencyId}|${l.notice}`))];
        const gone = new Set(names.filter((_, i) => drop.has(i)));
        return { ...s, listings: s.listings.filter((l) => !gone.has(`${l.agencyId}|${l.notice}`)) };
      },
    },
    {
      name: "netFaults",
      items: (s) => s.netFaults,
      without: (s, d) => ({ ...s, netFaults: s.netFaults.filter((_, i) => !d.has(i)) }),
    },
    {
      name: "readFaults",
      items: (s) => s.readFaults,
      without: (s, d) => ({ ...s, readFaults: s.readFaults.filter((_, i) => !d.has(i)) }),
    },
    {
      name: "slowFeeds",
      items: (s) => s.slowFeeds,
      without: (s, d) => ({ ...s, slowFeeds: s.slowFeeds.filter((_, i) => !d.has(i)) }),
    },
    {
      name: "changes",
      items: (s) => s.events.filter((e) => e.kind === "rider"),
      without: (s, d) => {
        let seen = -1;
        return { ...s, events: s.events.filter((e) => e.kind !== "rider" || !d.has(++seen)) };
      },
    },
    {
      name: "ticks",
      items: (s) => s.events.filter((e) => e.kind === "tick" && e.t <= s.liveEnd),
      without: (s, d) => {
        let seen = -1;
        return {
          ...s,
          events: s.events.filter((e) => e.kind !== "tick" || e.t > s.liveEnd || !d.has(++seen)),
        };
      },
    },
  ];

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const list of lists) {
      for (
        let chunk = Math.max(1, Math.ceil(list.items(best).length / 2));
        chunk >= 1;
        chunk = chunk === 1 ? 0 : Math.ceil(chunk / 2)
      ) {
        for (let start = 0; start < list.items(best).length;) {
          const drop = new Set(Array.from({ length: chunk }, (_, i) => start + i));
          const candidate = list.without(best, drop);
          if (size(candidate) < size(best) && (await holds(candidate))) {
            best = candidate;
            changed = true;
          } else start += chunk;
        }
      }
    }
    if (!changed) break;
  }
  return trace(original, best, metric, key, value, runs);
}

function trace(
  original: Sequence,
  best: Sequence,
  metric: string,
  key: string,
  value: number,
  runs: number,
): Trace {
  return {
    metric,
    key,
    profile: original.profile,
    seed: original.seed,
    index: original.index,
    sequence: best,
    value,
    runs,
    sizes: { before: size(original), after: size(best) },
  };
}
