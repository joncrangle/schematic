import { SideFacts } from "./analysis";
import { measureAll, metrics, type Measures } from "./metrics";
import type { Outcome, Sequence } from "./model";
import { VirtualRuntime } from "./runtime";
import { runSequence, type Harness, type SideApi } from "./runner";

/** Both sides loaded in this thread, each with its own module graphs. */
export class Session {
  private readonly rt = new VirtualRuntime();
  private readonly sides = new Map<string, Harness>();

  private constructor(private readonly open: Harness["openDatabase"]) {}

  /** `bundles` maps a side name to its bundled file; `warm` sides load their first isolate now. */
  static async create(
    bundles: Record<string, string>,
    warm: readonly string[] = [],
  ): Promise<Session> {
    process.env.NODE_ENV = "production";
    // Placeholders only: sends are never signed or encrypted here.
    process.env.VAPID_PUBLIC_KEY = "replay-placeholder-public";
    process.env.VAPID_PRIVATE_KEY = "replay-placeholder-private";
    const sqlite = "bun:" + "sqlite";
    const { Database } = (await import(sqlite)) as { Database: new (path: string) => never };
    const session = new Session(() => new Database(":memory:"));
    session.rt.install();
    let n = 0;
    for (const [name, bundle] of Object.entries(bundles)) {
      const loaded = new Map<number, Promise<SideApi>>();
      const base = n;
      n += 2;
      // Each import with a distinct query string is a separate module graph: an isolate.
      const isolate = (i: number) => {
        if (!loaded.has(i))
          loaded.set(i, import(`${bundle}?instance=${base + i}`) as Promise<SideApi>);
        return loaded.get(i)!;
      };
      session.sides.set(name, { rt: session.rt, isolate, openDatabase: session.open });
      if (warm.includes(name)) await isolate(0);
    }
    return session;
  }

  async run(side: string, seq: Sequence): Promise<Outcome> {
    try {
      return await runSequence(seq, this.sides.get(side)!);
    } catch (error) {
      return {
        sends: [],
        reads: [],
        runs: [],
        invocationQueries: [],
        budgetCuts: [],
        openRows: [],
        queries: 0,
        rowsWritten: 0,
        days: 0,
        error: String(error instanceof Error ? (error.stack ?? error.message) : error).slice(
          0,
          600,
        ),
      };
    }
  }

  /** Runs both sides (or reuses a cached main) and scores head against main. */
  async compare(seq: Sequence, cachedBase?: Outcome) {
    const base = cachedBase ?? (await this.run("base", seq));
    const head = await this.run("head", seq);
    if (base.error || head.error) return { base, head, error: base.error ?? head.error };
    const measures = measureAll(seq, new SideFacts(seq, base), new SideFacts(seq, head));
    return { base, head, measures };
  }

  /** The metric keys that make this sequence worth a counterexample trace. */
  static flags(measures: Record<string, Measures>): string[] {
    return metrics.flatMap((metric) =>
      metric.focus
        .filter((key) => (measures[metric.id]?.[key] ?? 0) > 0)
        .map((key) => `${metric.id}:${key}`),
    );
  }
}
