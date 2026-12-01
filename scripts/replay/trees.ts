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

export function resolveSha(ref: string): string {
  return git(["rev-parse", "--verify", `${ref}^{commit}`])
    .toString()
    .trim();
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
  const bundleDir = join(REPLAY_TMP, "bundles");
  const bundle = join(bundleDir, `${sha.slice(0, 12)}-${harnessDigest(BUNDLE_INPUTS)}.js`);
  if (existsSync(bundle)) return { ref, sha, bundle };

  log(`bundling ${ref} (${sha.slice(0, 9)})`);
  mkdirSync(bundleDir, { recursive: true });
  const work = mkdtempSync(join(REPLAY_TMP, "tree-"));
  try {
    const tar = git([
      "archive",
      "--format=tar",
      sha,
      "src",
      "tsconfig.json",
      "package.json",
      "bun.lock",
    ]);
    const extract = spawnSync("tar", ["-x", "-C", work], { input: tar });
    if (extract.status !== 0) throw new Error("could not extract the source tree");

    // The tree needs its dependencies to bundle. Share this checkout's when the lockfile
    // matches; otherwise install that ref's own (copy-on-write, so cheap).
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
      throw new Error(`Bundling ${ref} failed:\n${detail}`);
    }
    renameSync(join(out, "bundle.js"), bundle);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { ref, sha, bundle };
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
