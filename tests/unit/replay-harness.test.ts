/**
 * @vitest-environment node
 *
 * Smoke tests for the notification replay harness (scripts/replay). The harness itself
 * is a developer tool and never runs in CI; these cover its determinism, its judging
 * and one end-to-end pass of main against itself.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SideFacts } from "../../scripts/replay/analysis";
import { SequenceBuilder } from "../../scripts/replay/builder";
import { generate, profiles } from "../../scripts/replay/generate";
import { measureAll } from "../../scripts/replay/metrics";
import {
  EPOCH,
  MINUTE,
  emptyOutcome,
  type Outcome,
  type Send,
  type Sequence,
} from "../../scripts/replay/model";
import "../../scripts/replay/profiles";
import { STANDARD_PROFILES } from "../../scripts/replay/profiles";
import { Rng } from "../../scripts/replay/rng";

const push = (over: Partial<Send>): Send => ({
  t: EPOCH,
  rider: "a",
  agencyId: "alpha",
  phase: "active",
  notice: 1,
  rev: 1,
  alertId: "N1",
  target: "line:L1",
  tag: "transit-alert-alpha-key",
  status: 201,
  ...over,
});

/** One severe notice on L1 from minute 5 to 10, one rider, a read every minute. */
function scenario(): Sequence {
  const b = new SequenceBuilder("t:1:0", "t", 1, 0);
  b.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
  b.notice({ agency: "alpha", from: 5, to: 10, lines: ["L1"] });
  return b.ticks(15).build();
}

function outcome(sends: Send[], reads: Outcome["reads"] = []): Outcome {
  return { ...emptyOutcome(), sends, reads };
}

const reads = (from: number, to: number): Outcome["reads"] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    t: EPOCH + (from + i) * MINUTE,
    agencyId: "alpha",
    locale: "en-CA" as const,
    mode: "complete",
  }));

describe("replay sequences", () => {
  it("draw the same sequence for the same seed and a different one for another seed", () => {
    const first = JSON.stringify(generate("mixed", 7, 3));
    expect(JSON.stringify(generate("mixed", 7, 3))).toBe(first);
    expect(JSON.stringify(generate("mixed", 8, 3))).not.toBe(first);
    expect(new Rng(1, "x").next()).toBe(new Rng(1, "x").next());
  });

  it.each(STANDARD_PROFILES)("%s yields ordered events and notices that all end", (name) => {
    expect(profiles.has(name)).toBe(true);
    const seq = generate(name, 1, 0);
    const times = seq.events.map((event) => event.t);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(seq.listings.every((listing) => listing.to <= seq.liveEnd)).toBe(true);
  });
});

describe("replay metrics", () => {
  const seq = scenario();
  const score = (base: Outcome, head: Outcome) =>
    measureAll(seq, new SideFacts(seq, base), new SideFacts(seq, head));
  const at = (minute: number) => EPOCH + minute * MINUTE;

  it("count no differences when both sides pushed the same", () => {
    const sends = [push({ t: at(5) }), push({ t: at(11), phase: "recovery", rev: -1 })];
    const result = score(outcome(sends, reads(0, 15)), outcome(sends, reads(0, 15)));
    expect(result["lost-suspensions"]).toMatchObject({ delivered: 1, lost: 0 });
    expect(result["all-clears"]).toMatchObject({ sent: 1, lost: 0, late: 0 });
  });

  it("blame a refused send for a suspension head never delivered", () => {
    const base = outcome([push({ t: at(5) })], reads(0, 15));
    const head = outcome([push({ t: at(5), status: 503 })], reads(0, 15));
    expect(score(base, head)["lost-suspensions"]).toMatchObject({ lost: 1, "lost.backoff": 1 });
  });

  it("leave a suspension with no excuse unexplained", () => {
    const base = outcome([push({ t: at(5) })], reads(0, 15));
    const head = outcome([], reads(0, 15));
    expect(score(base, head)["lost-suspensions"]).toMatchObject({
      lost: 1,
      "lost.unexplained": 1,
    });
  });

  it("flag an all-clear sent while a severe notice still reaches its line", () => {
    // The notice is listed until minute 10; an all-clear at minute 8 is false.
    const early = push({ t: at(8), phase: "recovery", rev: -1 });
    const result = score(outcome([], reads(0, 15)), outcome([early], reads(0, 15)));
    expect(result["false-all-clears"]).toMatchObject({ base: 0, head: 1, headOnly: 1 });
  });

  it("count a row left open on head only as stranded", () => {
    const head = {
      ...outcome([], reads(0, 15)),
      openRows: [
        {
          rider: "a",
          agencyId: "alpha",
          alertId: "N1",
          notice: 1,
          status: "active_sent",
          target: "line:L1",
        },
      ],
    };
    expect(score(outcome([], reads(0, 15)), head)["stranded-rows"]).toMatchObject({
      head: 1,
      headOnly: 1,
    });
  });
});

const hasBun = spawnSync("bun", ["--version"]).status === 0;
const hasGit = spawnSync("git", ["rev-parse", "--verify", "HEAD"]).status === 0;

describe.skipIf(!hasBun || !hasGit)("replay end to end", () => {
  it("shows no differences between a commit and itself", () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-smoke-"));
    try {
      const out = join(dir, "out.json");
      const run = spawnSync(
        "bun",
        [
          "scripts/replay/replay.ts",
          "--base",
          "HEAD",
          "--head",
          "HEAD",
          "--profile",
          "clean",
          "--sequences",
          "2",
          "--workers",
          "1",
          "--no-cache",
          "--json",
          out,
        ],
        { encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
      const report = JSON.parse(readFileSync(out, "utf8")) as {
        errors: number;
        differences: Record<string, number>;
      };
      expect(report.errors).toBe(0);
      expect(report.differences).toEqual({ clean: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
