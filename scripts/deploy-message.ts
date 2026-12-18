#!/usr/bin/env bun
/**
 * Prints the message `bun run deploy` records on its deployment: the checked-out
 * commit, marked dirty when the build can hold code that commit does not. The
 * nightly asset job deploys only on top of the commit recorded here.
 */
import { spawnSync } from "node:child_process";

export function deployMessage(cwd: string): string {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const head = git("rev-parse", "HEAD");
  if (!head) return "";
  const modified = git("status", "--porcelain", "--untracked-files=no");
  // Untracked files elsewhere never reach the bundle.
  const added = git("ls-files", "--others", "--exclude-standard", "--", "src", "public", "scripts");
  return modified === "" && added === "" ? head : `${head}-dirty`;
}

if (import.meta.main) console.log(deployMessage(process.cwd()));
