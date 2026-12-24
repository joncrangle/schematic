#!/usr/bin/env bun
/**
 * Fails when the built Worker spends too much CPU evaluating its modules.
 *
 * Usage:
 *   bun run build && bun run check:worker-startup
 *
 * Cloudflare rejects a deploy with error 10021 once the Worker's module
 * evaluation passes its startup CPU limit (1 second), and a rejected deploy
 * leaves production on the previous version. This check profiles startup with
 * `wrangler check startup` and fails above half the limit, so a regression
 * surfaces here before Cloudflare rejects it. The profile runs locally and
 * offline against `dist/worker`, so the figure differs from Cloudflare's CPU
 * but tracks it closely enough to catch growth. Heavy work belongs behind a
 * first-use initializer, never at module scope.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

/** Cloudflare's startup CPU limit for a Worker. */
export const STARTUP_LIMIT_MS = 1000;
/** Half the limit: headroom for slower Cloudflare CPUs and the next PRs' module-level growth. */
export const STARTUP_BUDGET_MS = STARTUP_LIMIT_MS / 2;
/** Profiling takes about 5 s; three minutes covers a cold wrangler install on a slow runner. */
const PROFILE_TIMEOUT_MS = 180_000;
const BUILT_WORKER = "dist/worker/index.js";
/**
 * The first attempt within budget passes. A busy machine can push four in ten
 * profiles over it, so three attempts were not enough to rule load out.
 */
const MAX_ATTEMPTS = 10;

interface CpuProfile {
  readonly nodes: readonly {
    readonly id: number;
    readonly callFrame: { readonly functionName: string };
  }[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}

/** CPU time of a startup profile in milliseconds: every sample that is not the idle frame. */
export function activeStartupMs(profile: CpuProfile): number {
  const idle = new Set(
    profile.nodes.filter((node) => node.callFrame.functionName === "(idle)").map((node) => node.id),
  );
  let microseconds = 0;
  for (const [index, nodeId] of profile.samples.entries()) {
    if (!idle.has(nodeId)) microseconds += profile.timeDeltas[index] ?? 0;
  }
  return microseconds / 1000;
}

/** The fastest attempt decides: background load slows a profile but never speeds it up. */
export function checkStartupBudget(
  attemptsMs: readonly number[],
  budgetMs: number = STARTUP_BUDGET_MS,
): {
  readonly bestMs: number;
  readonly ok: boolean;
} {
  const bestMs = Math.min(...attemptsMs);
  return { bestMs, ok: bestMs <= budgetMs };
}

/**
 * CI sets WORKER_STARTUP_BUDGET_MS to match what its runner measures (about
 * 60 ms), which keeps its budget tighter than the deploy default. Keep it below
 * the limit.
 */
function budgetFromEnv(): number {
  const override = Number(process.env.WORKER_STARTUP_BUDGET_MS);
  return Number.isFinite(override) && override > 0 && override < STARTUP_LIMIT_MS
    ? override
    : STARTUP_BUDGET_MS;
}

function profileStartup(outfile: string): number {
  const result = spawnSync("bun", ["x", "wrangler", "check", "startup", "--outfile", outfile], {
    encoding: "utf8",
    // A hung wrangler must fail the check instead of stalling a deploy or CI.
    timeout: PROFILE_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    throw new Error(
      `wrangler check startup failed (run bun run build first):\n${result.error?.message ?? ""}${result.stdout}${result.stderr}`,
    );
  }
  const activeMs = activeStartupMs(JSON.parse(readFileSync(outfile, "utf8")) as CpuProfile);
  // A profile that sampled nothing would pass any budget without measuring.
  if (activeMs <= 0) throw new Error("the startup profile recorded no CPU time");
  return activeMs;
}

export function runStartupCheck(env: NodeJS.ProcessEnv = process.env): number {
  // For hosts too slow for wrangler's fixed profiling timeout; Cloudflare still checks at upload.
  if (env.SKIP_WORKER_STARTUP_CHECK === "true") {
    console.log("check:worker-startup: skipped; SKIP_WORKER_STARTUP_CHECK is set.");
    return 0;
  }
  if (!existsSync(BUILT_WORKER)) {
    console.error(`check:worker-startup: ${BUILT_WORKER} is missing; run bun run build first.`);
    return 1;
  }
  const budgetMs = budgetFromEnv();
  const dir = mkdtempSync(join(tmpdir(), "worker-startup-"));
  try {
    const attempts: number[] = [];
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      attempts.push(profileStartup(join(dir, `startup-${attempt}.cpuprofile`)));
      if (checkStartupBudget(attempts, budgetMs).ok) break;
    }
    const { bestMs, ok } = checkStartupBudget(attempts, budgetMs);
    const summary = `${bestMs.toFixed(0)} ms of ${STARTUP_LIMIT_MS} ms (budget ${budgetMs} ms)`;
    if (!ok) {
      console.error(
        `check:worker-startup: Worker startup CPU is ${summary}, the best of ${attempts.length} attempts.\n` +
          `Move module-scope work (schema decoding, large tables, regex or catalog construction) behind a first-use initializer.\n` +
          `Profile it with: bunx wrangler check startup`,
      );
      return 1;
    }
    console.log(`check:worker-startup: Worker startup CPU is ${summary}.`);
    return 0;
  } catch (error) {
    console.error(`check:worker-startup: ${error instanceof Error ? error.message : error}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exitCode = runStartupCheck();
}
