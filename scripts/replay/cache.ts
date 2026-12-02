import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Outcome } from "./model";
import { REPLAY_TMP, harnessDigest } from "./trees";

/**
 * Base results are cached by (commit, profile, seed, count), plus a digest of the harness
 * so a changed generator or runner never reuses them. A larger cached count serves a
 * smaller request: sequence N is the same whatever the total.
 */
const dir = join(REPLAY_TMP, "cache");

const name = (sha: string, profile: string, seed: number, count: number, digest: string) =>
  `${sha.slice(0, 12)}.${digest}.${profile}.${seed}.${count}.json.gz`;

export function readBase(sha: string, profile: string, seed: number, count: number) {
  if (!existsSync(dir)) return undefined;
  const digest = harnessDigest();
  const prefix = name(sha, profile, seed, 0, digest).replace(/\.0\.json\.gz$/, ".");
  const best = readdirSync(dir)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".json.gz"))
    .map((file) => ({ file, count: Number(file.slice(prefix.length).split(".")[0]) }))
    .filter((entry) => entry.count >= count)
    .sort((a, b) => a.count - b.count)[0];
  if (!best) return undefined;
  utimesSync(join(dir, best.file), new Date(), new Date());
  const outcomes = JSON.parse(
    gunzipSync(readFileSync(join(dir, best.file))).toString(),
  ) as Outcome[];
  return outcomes.slice(0, count);
}

export function writeBase(sha: string, profile: string, seed: number, outcomes: Outcome[]): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name(sha, profile, seed, outcomes.length, harnessDigest()));
  writeFileSync(file, gzipSync(JSON.stringify(outcomes)));
}
