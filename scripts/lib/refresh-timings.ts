import { AsyncLocalStorage } from "node:async_hooks";

const STAGES = ["download", "projection", "D1 reads", "publishing"] as const;
export type RefreshStage = (typeof STAGES)[number];
type StageTimes = Record<RefreshStage, number>;

const SLOWEST = 10;

interface AgencyClock {
  readonly now: () => number;
  readonly times: StageTimes;
  /** Stages in progress; time goes to the innermost, so none is counted twice. */
  readonly active: RefreshStage[];
  since: number;
}

const current = new AsyncLocalStorage<AgencyClock>();

const charge = (clock: AgencyClock) => {
  const now = clock.now();
  const stage = clock.active.at(-1);
  if (stage) clock.times[stage] += now - clock.since;
  clock.since = now;
};

/** Charges the work to a stage of the agency being refreshed; outside one it only runs it. */
export async function measureStage<T>(stage: RefreshStage, work: () => Promise<T>): Promise<T> {
  const clock = current.getStore();
  if (!clock) return work();
  charge(clock);
  clock.active.push(stage);
  try {
    return await work();
  } finally {
    charge(clock);
    clock.active.pop();
  }
}

export interface RefreshTimings {
  /** Runs one agency's refresh, whose stages are measured; waiting between them is not. */
  readonly agency: <T>(agencyId: string, work: () => Promise<T>) => Promise<T>;
  readonly summary: () => string[];
}

const duration = (ms: number) => {
  const seconds = Math.round(ms / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};
const total = (times: StageTimes) => STAGES.reduce((sum, stage) => sum + times[stage], 0);
const describe = (times: StageTimes) =>
  STAGES.map((stage) => `${stage} ${duration(times[stage])}`).join(", ");
const noTime = (): StageTimes => ({ download: 0, projection: 0, "D1 reads": 0, publishing: 0 });

export function createRefreshTimings(now: () => number = () => performance.now()): RefreshTimings {
  const started = now();
  const agencies = new Map<string, StageTimes>();
  return {
    agency: (agencyId, work) => {
      const times = noTime();
      agencies.set(agencyId, times);
      return current.run({ now, times, active: [], since: now() }, work);
    },
    summary: () => {
      const all = noTime();
      for (const times of agencies.values()) for (const stage of STAGES) all[stage] += times[stage];
      const slowest = [...agencies]
        .filter(([, times]) => total(times) > 0)
        .sort(([, a], [, b]) => total(b) - total(a))
        .slice(0, SLOWEST);
      return [
        `Refresh time: ${duration(now() - started)} for ${agencies.size} agencies; ${describe(all)} (downloads overlap)`,
        ...(slowest.length ? [`Slowest agencies (${slowest.length}):`] : []),
        ...slowest.map(([id, times]) => `  ${id}: ${duration(total(times))}; ${describe(times)}`),
      ];
    },
  };
}
