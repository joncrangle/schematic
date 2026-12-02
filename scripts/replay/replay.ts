import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { readBase, writeBase } from "./cache";
import type { Outcome } from "./model";
import { STANDARD_PROFILES } from "./profiles";
import { combine, differences, finish, renderTables, type ProfileTotals } from "./report";
import { loadScenarioFiles } from "./scenarios";
import { Session } from "./session";
import type { Trace } from "./shrink";
import {
  REPLAY_TMP,
  WORKTREE,
  buildSide,
  cleanRun,
  harnessDigest,
  pruneStale,
  trimStore,
  uncommittedChanges,
} from "./trees";
import type { WorkerReply, WorkerRequest } from "./worker";

const USAGE = `Usage: bun run replay -- --base <ref> --head <ref> [options]

Replays the same random notification sequences through two commits' real scheduler and
evaluator over in-memory SQLite, and compares what riders would have been pushed.

  --base <ref>            Commit treated as the reference (default: main)
  --head <ref>            Commit under test (default: HEAD); WORKTREE replays this checkout's
                          uncommitted files too
  --profile <names>       Comma-separated profile names, or "all" (default: all)
  --sequences <N>         Sequences per profile (default: 100)
  --seed <S>              Seed; the same seed gives the same sequences (default: 1)
  --workers <N>           Worker threads (default: CPU count - 2, at least 1)
  --json <file>           Also write the results as JSON
  --counterexamples <dir> Write up to --max-traces minimal traces per metric
  --max-traces <N>        Traces per metric, at most 20 (default: 20)
  --scenarios <file>      Load hand-written scenarios (repeatable); see README.md
  --trace <file>          Replay one saved trace and print its pushes
  --no-cache              Ignore and do not write cached main results
  --list                  List profiles and exit

Profiles: ${STANDARD_PROFILES.join(", ")}, all.
Scratch files live under the system temp directory and are removed on exit.`;

interface Options {
  base: string;
  head: string;
  profiles: string;
  sequences: number;
  seed: number;
  workers: number;
  json?: string;
  counterexamples?: string;
  maxTraces: number;
  scenarios: string[];
  trace?: string;
  cache: boolean;
  list: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    base: "main",
    head: "HEAD",
    profiles: "all",
    sequences: 100,
    seed: 1,
    workers: Math.max(1, availableParallelism() - 2),
    maxTraces: 20,
    scenarios: [],
    cache: true,
    list: false,
  };
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const value = () => {
      const next = args[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
      return next;
    };
    const count = () => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} needs a whole number`);
      return n;
    };
    if (flag === "--help" || flag === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (flag === "--base") options.base = value();
    else if (flag === "--head") options.head = value();
    else if (flag === "--profile") options.profiles = value();
    else if (flag === "--sequences") options.sequences = count();
    else if (flag === "--seed") options.seed = count();
    else if (flag === "--workers") options.workers = Math.max(1, count());
    else if (flag === "--json") options.json = value();
    else if (flag === "--counterexamples") options.counterexamples = value();
    else if (flag === "--max-traces") options.maxTraces = Math.min(20, count());
    else if (flag === "--scenarios") options.scenarios.push(value());
    else if (flag === "--trace") options.trace = value();
    else if (flag === "--no-cache") options.cache = false;
    else if (flag === "--list") options.list = true;
    else throw new Error(`Unknown flag ${flag}. Try --help.`);
  }
  return options;
}

const log = (message: string) => process.stderr.write(`[replay] ${message}\n`);

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await loadScenarioFiles(options.scenarios);
  const { profiles } = await import("./generate");
  await import("./profiles");
  if (options.list) {
    for (const [name, definition] of profiles)
      console.log(`${name.padEnd(14)} ${definition.description}`);
    return;
  }
  const names =
    options.profiles === "all"
      ? [...STANDARD_PROFILES]
      : options.profiles.split(",").map((name) => name.trim());
  for (const name of names)
    if (!profiles.has(name))
      throw new Error(`Unknown profile "${name}". Known: ${[...profiles.keys()].join(", ")}`);

  mkdirSync(REPLAY_TMP, { recursive: true });
  pruneStale();
  trimStore();
  const runDir = mkdtempSync(join(REPLAY_TMP, "run-"));
  const cleanup = () => cleanRun(runDir);
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      cleanup();
      process.exit(130);
    });

  const warnings = [options.base, options.head]
    .filter((ref, i, refs) => refs.indexOf(ref) === i)
    .flatMap((ref) =>
      uncommittedChanges(ref).length > 0
        ? [
            `${ref} has uncommitted changes that are NOT replayed; pass --head ${WORKTREE} to replay them`,
          ]
        : [],
    );
  for (const warning of warnings) log(`WARNING: ${warning}`);

  const started = Date.now();
  try {
    const [base, head] = await Promise.all([
      buildSide(options.base, log),
      buildSide(options.head, log),
    ]);
    log(
      `base ${options.base} ${base.sha.slice(0, 9)}, head ${options.head} ${head.sha.slice(0, 9)}`,
    );
    const bundles = { base: base.bundle, head: head.bundle };

    if (options.trace) {
      await replayTrace(options.trace, bundles);
      return;
    }
    await run(options, names, { base, head }, bundles, started, warnings);
  } finally {
    cleanup();
  }
}

async function replayTrace(file: string, bundles: Record<string, string>): Promise<void> {
  const trace = JSON.parse(await Bun.file(file).text()) as Trace;
  const session = await Session.create(bundles);
  const compared = await session.compare(trace.sequence);
  const show = (name: string, outcome: Outcome) => {
    console.log(`\n${name}: ${outcome.sends.length} pushes`);
    for (const send of outcome.sends)
      console.log(
        `  +${((send.t - trace.sequence.events[0]!.t) / 60000).toFixed(1)}m ${send.rider} ${send.phase} notice ${send.notice} rev ${send.rev} ${send.target} -> ${send.status}`,
      );
  };
  show("base", compared.base);
  show("head", compared.head);
  console.log(JSON.stringify(compared.measures?.[trace.metric] ?? compared.error, null, 2));
}
declare const Bun: { file(path: string): { text(): Promise<string> } };

async function run(
  options: Options,
  names: string[],
  sides: { base: { sha: string }; head: { sha: string } },
  bundles: Record<string, string>,
  started: number,
  warnings: string[],
): Promise<void> {
  // Hand-written scenarios change without the harness digest changing, so never cache them.
  const useCache = options.cache && options.scenarios.length === 0;
  const cached = new Map<string, Outcome[] | undefined>();
  for (const name of names)
    cached.set(
      name,
      useCache ? readBase(sides.base.sha, name, options.seed, options.sequences) : undefined,
    );
  const hits = [...cached.values()].filter(Boolean).length;
  log(
    `${names.length} profiles x ${options.sequences} sequences, seed ${options.seed}, ${hits} cached main halves`,
  );

  const totals = new Map<string, ProfileTotals>(names.map((name) => [name, {}]));
  const done = new Map<string, number>(names.map((name) => [name, 0]));
  const errors: string[] = [];
  const baseOutcomes = new Map<string, Outcome[]>(names.map((name) => [name, []]));
  const candidates = new Map<string, { profile: string; index: number }[]>();

  const CHUNK = 4;
  const queue: Extract<WorkerRequest, { type: "chunk" }>[] = [];
  for (const name of names) {
    const hit = cached.get(name);
    for (let start = 0; start < options.sequences; start += CHUNK) {
      const indexes = Array.from(
        { length: Math.min(CHUNK, options.sequences - start) },
        (_, i) => start + i,
      );
      queue.push({
        type: "chunk",
        profile: name,
        seed: options.seed,
        indexes,
        base: indexes.map((index) => hit?.[index] ?? null),
      });
    }
  }
  const total = names.length * options.sequences;
  let finished = 0;
  let lastLine = 0;
  const progress = (force = false) => {
    const now = Date.now();
    const gap = process.stderr.isTTY ? 500 : 15_000;
    if (!force && now - lastLine < gap) return;
    lastLine = now;
    const rate = finished / Math.max(1, (now - started) / 1000);
    const eta = rate > 0 ? Math.round((total - finished) / rate) : 0;
    const line = `${finished}/${total} sequences  ${rate.toFixed(1)}/s  eta ${eta}s`;
    if (process.stderr.isTTY) process.stderr.write(`\r[replay] ${line}   `);
    else log(line);
  };

  const workerCount = Math.max(1, Math.min(options.workers, queue.length));
  const warm = ["head", ...(queue.some((job) => job.base.includes(null)) ? ["base"] : [])];
  const workers: Worker[] = [];
  const spawn = async () => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url));
    workers.push(worker);
    await new Promise<void>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("message", () => resolve());
      worker.postMessage({
        type: "init",
        bundles,
        warm,
        scenarioFiles: options.scenarios,
      } satisfies WorkerRequest);
    });
    return worker;
  };
  // One at a time: loading the same large modules in several threads at once is flaky in Bun.
  const ready: Worker[] = [];
  for (let i = 0; i < workerCount; i++) ready.push(await spawn());

  const exchange = (worker: Worker, request: WorkerRequest) =>
    new Promise<WorkerReply>((resolve, reject) => {
      const onMessage = (reply: WorkerReply) => {
        worker.off("error", reject);
        resolve(reply);
      };
      worker.once("error", reject);
      worker.once("message", onMessage);
      worker.postMessage(request);
    });

  await Promise.all(
    ready.map(async (worker) => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const reply = (await exchange(worker, job)) as Extract<WorkerReply, { type: "chunk" }>;
        for (const result of reply.results) {
          finished++;
          done.set(reply.profile, done.get(reply.profile)! + 1);
          if (result.error) {
            errors.push(`${reply.profile}#${result.index}: ${result.error}`);
            continue;
          }
          const profileTotals = totals.get(reply.profile)!;
          for (const [metric, measures] of Object.entries(result.measures!)) {
            profileTotals[metric] ??= {};
            combine(profileTotals[metric]!, measures);
          }
          for (const flag of result.flags)
            candidates.set(flag, [
              ...(candidates.get(flag) ?? []),
              { profile: reply.profile, index: result.index },
            ]);
          if (result.base) baseOutcomes.get(reply.profile)![result.index] = result.base;
        }
        // A profile's main half is saved as soon as it is whole, so a crash keeps it.
        if (
          useCache &&
          !cached.get(reply.profile) &&
          done.get(reply.profile) === options.sequences
        ) {
          const outcomes = baseOutcomes.get(reply.profile)!;
          if (outcomes.length === options.sequences && outcomes.every(Boolean))
            writeBase(sides.base.sha, reply.profile, options.seed, outcomes);
          baseOutcomes.set(reply.profile, []);
        }
        progress();
      }
    }),
  );
  progress(true);
  if (process.stderr.isTTY) process.stderr.write("\n");

  const traces: Trace[] = [];
  if (options.counterexamples && candidates.size > 0) {
    const jobs = [...candidates.entries()].flatMap(([flag, found]) => {
      const [metric, key] = flag.split(":") as [string, string];
      return found.slice(0, options.maxTraces).map((where) => ({ metric, key, ...where }));
    });
    log(`shrinking ${jobs.length} counterexamples`);
    await Promise.all(
      ready.map(async (worker) => {
        for (let job = jobs.shift(); job; job = jobs.shift()) {
          const reply = (await exchange(worker, {
            type: "shrink",
            profile: job.profile,
            seed: options.seed,
            index: job.index,
            metric: job.metric,
            key: job.key,
          })) as Extract<WorkerReply, { type: "shrunk" }>;
          traces.push(reply.trace as Trace);
        }
      }),
    );
    mkdirSync(options.counterexamples, { recursive: true });
    const per = new Map<string, number>();
    for (const trace of traces.sort(
      (a, b) => a.profile.localeCompare(b.profile) || a.index - b.index,
    )) {
      const label = `${trace.metric}.${trace.key}`;
      const n = (per.get(label) ?? 0) + 1;
      per.set(label, n);
      writeFileSync(join(options.counterexamples, `${label}-${n}.json`), JSON.stringify(trace));
    }
    log(`wrote ${traces.length} traces to ${options.counterexamples}`);
  }
  await Promise.all(workers.map((worker) => worker.terminate()));

  const results = Object.fromEntries(names.map((name) => [name, finish(totals.get(name)!)]));
  const counts = Object.fromEntries(names.map((name) => [name, done.get(name)!]));
  console.log(
    `\nmain ${options.base} (${sides.base.sha.slice(0, 9)}) against head ${options.head} (${sides.head.sha.slice(0, 9)}), seed ${options.seed}`,
  );
  console.log(renderTables(results, counts));
  const diffs = differences(results);
  const seconds = (Date.now() - started) / 1000;
  console.log(
    `\ndifferences per profile: ${Object.entries(diffs)
      .map(([name, n]) => `${name} ${n}`)
      .join(", ")}`,
  );
  if (errors.length > 0) {
    console.log(`\n${errors.length} sequences could not run; first few:`);
    for (const message of errors.slice(0, 3)) console.log(`  ${message.split("\n")[0]}`);
  }
  const usage = process.cpuUsage();
  const cpuSeconds = (usage.user + usage.system) / 1e6;
  for (const warning of warnings) console.log(`\nWARNING: ${warning}`);
  console.log(
    `\nfinished in ${seconds.toFixed(1)} s on ${workerCount} workers (${cpuSeconds.toFixed(0)} CPU-seconds)`,
  );
  if (options.json)
    writeFileSync(
      options.json,
      JSON.stringify(
        {
          base: { ref: options.base, sha: sides.base.sha },
          head: { ref: options.head, sha: sides.head.sha },
          seed: options.seed,
          sequencesPerProfile: options.sequences,
          harness: harnessDigest(),
          seconds,
          cpuSeconds,
          workers: workerCount,
          errors: errors.length,
          warnings,
          differences: diffs,
          profiles: Object.fromEntries(
            names.map((name) => [name, { sequences: counts[name], metrics: results[name] }]),
          ),
        },
        null,
        2,
      ),
    );
}

main().catch((error: unknown) => {
  console.error(`replay failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
