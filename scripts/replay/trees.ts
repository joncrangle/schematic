import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bun } from "./bun";
import { replayPlugin } from "./bundlePlugin";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(here, "..", "..");
/** Everything the harness writes lives here, never in the repository. */
export const REPLAY_TMP = join(tmpdir(), "schematic-replay");

export interface Side {
  ref: string;
  sha: string;
  bundle: string;
}

function git(args: string[], input?: Buffer): Buffer {
  const result = spawnSync("git", ["-C", REPO_ROOT, ...args], {
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${String(result.stderr).split("\n")[0]}`);
  }
  return result.stdout;
}

/** The ref that means this checkout's files as they are now, committed or not. */
export const WORKTREE = "WORKTREE";
const TREE_INPUTS = ["src", "tsconfig.json", "package.json", "bun.lock"];

function worktreeFiles(): string[] {
  return git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...TREE_INPUTS])
    .toString()
    .split("\0")
    .filter((file) => file && existsSync(join(REPO_ROOT, file)));
}

/** A commit's SHA, or `wt-` and a digest of the working tree's files. */
export function resolveSha(ref: string): string {
  if (ref === WORKTREE) {
    const hash = createHash("sha256");
    for (const file of worktreeFiles().sort())
      hash.update(file).update(readFileSync(join(REPO_ROOT, file)));
    return `wt-${hash.digest("hex").slice(0, 38)}`;
  }
  return git(["rev-parse", "--verify", `${ref}^{commit}`])
    .toString()
    .trim();
}

/** Uncommitted changes to the files a replay builds from, when `ref` is the checked-out commit. */
export function uncommittedChanges(ref: string): string[] {
  if (ref === WORKTREE || resolveSha(ref) !== resolveSha("HEAD")) return [];
  return git(["status", "--porcelain", "--", ...TREE_INPUTS])
    .toString()
    .split("\n")
    .filter(Boolean);
}

function exportTree(sha: string, ref: string, into: string): void {
  if (ref === WORKTREE) {
    for (const file of worktreeFiles()) {
      mkdirSync(dirname(join(into, file)), { recursive: true });
      cpSync(join(REPO_ROOT, file), join(into, file));
    }
    return;
  }
  const tar = git(["archive", "--format=tar", sha, ...TREE_INPUTS]);
  const extract = spawnSync("tar", ["-x", "-C", into], { input: tar });
  if (extract.status !== 0) throw new Error("could not extract the source tree");
}

/** Digest of the harness sources, so a changed harness never reuses stale results. */
export function harnessDigest(files: readonly string[] | "all" = "all"): string {
  const names =
    files === "all"
      ? readdirSync(here).filter((name) => name.endsWith(".ts"))
      : files.map((name) => name);
  const hash = createHash("sha256");
  for (const name of names.sort()) hash.update(name).update(readFileSync(join(here, name)));
  return hash.digest("hex").slice(0, 12);
}

const BUNDLE_INPUTS = ["sideEntry.ts", "bundlePlugin.ts"];

/** Bundles one ref's scheduler and evaluator into a single file, cached by commit. */
export async function buildSide(ref: string, log: (message: string) => void): Promise<Side> {
  const sha = resolveSha(ref);
  const label = ref === WORKTREE ? "the working tree" : ref;
  const bundleDir = join(REPLAY_TMP, "bundles");
  const bundle = join(bundleDir, `${sha.slice(0, 12)}-${harnessDigest(BUNDLE_INPUTS)}.js`);
  if (existsSync(bundle)) {
    utimesSync(bundle, new Date(), new Date());
    return { ref, sha, bundle };
  }

  log(`bundling ${label} (${sha.slice(0, 9)})`);
  mkdirSync(bundleDir, { recursive: true });
  const work = mkdtempSync(join(REPLAY_TMP, "tree-"));
  try {
    exportTree(sha, ref, work);

    // The tree needs its dependencies to bundle. Share this checkout's when the lockfile
    // matches; otherwise install that ref's own with `bun install --frozen-lockfile`, which
    // needs the network unless Bun's package cache already holds it.
    const sameLock =
      readFileSync(join(work, "bun.lock"), "utf8") ===
      readFileSync(join(REPO_ROOT, "bun.lock"), "utf8");
    if (sameLock && existsSync(join(REPO_ROOT, "node_modules"))) {
      symlinkSync(join(REPO_ROOT, "node_modules"), join(work, "node_modules"));
    } else {
      const install = spawnSync("bun", ["install", "--frozen-lockfile"], { cwd: work });
      if (install.status !== 0) throw new Error("bun install failed for this ref");
    }

    cpSync(join(here, "sideEntry.ts"), join(work, "__replay_entry.ts"));
    const out = join(work, "out");
    const result = await bun.build({
      entrypoints: [join(work, "__replay_entry.ts")],
      outdir: out,
      naming: "bundle.js",
      target: "bun",
      sourcemap: "none",
      plugins: [replayPlugin((path) => bun.file(path).text())],
    });
    if (!result.success) {
      const detail = result.logs
        .map((entry) => String((entry as { message?: string }).message ?? entry))
        .join("\n");
      throw new Error(`Bundling ${label} failed:\n${detail}`);
    }
    renameSync(join(out, "bundle.js"), bundle);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { ref, sha, bundle };
}

/** Keeps the shared cache and bundle store under a size cap, dropping the least recently used. */
export function trimStore(maxBytes = 150 * 1024 * 1024): void {
  const files = ["bundles", "cache"].flatMap((name) => {
    const dir = join(REPLAY_TMP, name);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((file) => {
      const stat = statSync(join(dir, file));
      return { path: join(dir, file), size: stat.size, used: stat.mtimeMs };
    });
  });
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files.sort((a, b) => a.used - b.used)) {
    if (total <= maxBytes) break;
    rmSync(file.path, { force: true });
    total -= file.size;
  }
}

/** Removes scratch directories a crashed or killed run left behind. */
export function pruneStale(): void {
  const cutoff = Date.now() - 3_600_000;
  for (const name of readdirSync(REPLAY_TMP)) {
    if (!/^(run|tree)-/.test(name)) continue;
    const path = join(REPLAY_TMP, name);
    if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
  }
}

/** Removes this process's scratch tree; cached bundles and results stay for the next run. */
export function cleanRun(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
