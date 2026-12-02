/**
 * @vitest-environment node
 *
 * Tests for the notification replay harness (scripts/replay). The harness itself is a
 * developer tool and never runs in CI; these cover its determinism, its judging and every
 * cause class. The last case spawns Bun over in-memory SQLite to replay HEAD against itself,
 * the one exception to keeping unit tests database-free; it skips without bun or git.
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
import { describePush } from "../../scripts/replay/push";
import {
  DAY,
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

const run = (over: Partial<Outcome["runs"][number]>): Outcome["runs"][number] => ({
  t: EPOCH,
  cron: "fast",
  durationMs: 2 * MINUTE,
  skipped: false,
  failed: false,
  ...over,
});
const at = (minute: number) => EPOCH + minute * MINUTE;
const score = (seq: Sequence, base: Outcome, head: Outcome) =>
  measureAll(seq, new SideFacts(seq, base), new SideFacts(seq, head));
const full = reads(0, 15);

describe("replay metrics", () => {
  const seq = scenario();

  it("count no differences when both sides pushed the same", () => {
    const sends = [push({ t: at(5) }), push({ t: at(11), phase: "recovery", rev: -1 })];
    const result = score(seq, outcome(sends, full), outcome(sends, full));
    expect(result["lost-suspensions"]).toMatchObject({ delivered: 1, lost: 0 });
    expect(result["all-clears"]).toMatchObject({ sent: 1, lost: 0, late: 0 });
  });

  /** Main pushes N1 at minute 5; the cases below are what head did instead. */
  const lostSuspension: [string, Partial<Outcome>, string][] = [
    ["backoff", { sends: [push({ t: at(5), status: 503 })] }, "backoff"],
    ["rateLimit", { sends: [push({ t: at(5), status: 429 })] }, "rateLimit"],
    [
      "budget",
      { budgetCuts: [at(6)], runs: [run({ t: at(5), durationMs: 3 * MINUTE })] },
      "budget",
    ],
    ["skipped", { runs: [run({ t: at(6), skipped: true })] }, "skipped"],
    ["left", { reads: reads(0, 3) }, "left"],
    ["sameKey", { sends: [push({ t: at(6), notice: 2 })] }, "sameKey"],
    ["unexplained", {}, "unexplained"],
  ];
  it.each(lostSuspension)(
    "files a suspension lost to %s under that cause",
    (_name, head, cause) => {
      const base = outcome([push({ t: at(5) })], full);
      const result = score(seq, base, { ...outcome([], full), ...head })["lost-suspensions"]!;
      expect(result).toMatchObject({ lost: 1, [`lost.${cause}`]: 1 });
    },
  );

  it("excuses an older wording only by a newer push in the same stretch", () => {
    const revised = new SequenceBuilder("t:1:1", "t", 1, 1);
    revised.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    revised.notice({ agency: "alpha", from: 5, to: 10, lines: ["L1"], reviseAt: [7] });
    const wording = revised.ticks(15).build();
    const base = outcome([push({ t: at(5) }), push({ t: at(7), rev: 2, tag: "other" })], full);
    const head = outcome([push({ t: at(7), rev: 2, tag: "other" })], full);
    expect(score(wording, base, head)["lost-suspensions"]).toMatchObject({
      lost: 1,
      "lost.wording": 1,
    });
  });

  it("leaves a recurrence unexplained when head only pushed the first stretch", () => {
    const twice = new SequenceBuilder("t:1:2", "t", 1, 2);
    twice.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    twice.notice({ agency: "alpha", from: 5, to: 10, lines: ["L1"] });
    const sequence = twice.ticks(30).build();
    const first = sequence.listings[0]!;
    sequence.listings.push({ ...first, from: at(20), to: at(25) });
    const both = [push({ t: at(5) }), push({ t: at(20) })];
    const result = score(
      sequence,
      outcome(both, reads(0, 30)),
      outcome(both.slice(0, 1), reads(0, 30)),
    );
    expect(result["lost-suspensions"]).toMatchObject({ lost: 1, "lost.unexplained": 1 });
    expect(result["lost-suspensions"]).not.toHaveProperty("lost.wording");
    expect(result["lost-suspensions"]).not.toHaveProperty("lost.sameKey");
  });

  /** A long stretch: main pushes at +5 and head's trouble comes later, once it could have pushed. */
  const longStretch = () => {
    const b = new SequenceBuilder("t:1:7", "t", 1, 7);
    b.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    b.notice({ agency: "alpha", from: 5, to: 60, lines: ["L1"], reviseAt: [10] });
    return b.ticks(70).build();
  };
  it.each([
    ["a skipped tick at +40", { runs: [run({ t: at(40), skipped: true })] }],
    [
      "a budget cut at +40",
      { budgetCuts: [at(40)], runs: [run({ t: at(39), durationMs: 3 * MINUTE })] },
    ],
    ["a refusal at +18", { sends: [push({ t: at(18), status: 503, notice: 2 })] }],
    ["a 429 at +18", { sends: [push({ t: at(18), status: 429, notice: 2 })] }],
  ])("does not excuse a loss at +5 with %s", (_name, head) => {
    const sequence = longStretch();
    const base = outcome([push({ t: at(5) })], reads(0, 70));
    const result = score(sequence, base, { ...outcome([], reads(0, 70)), ...head });
    expect(result["lost-suspensions"]).toMatchObject({ lost: 1, "lost.unexplained": 1 });
  });

  it("does not file a lost newer wording under the same notice's older push", () => {
    const sequence = longStretch();
    const base = outcome([push({ t: at(5) }), push({ t: at(10), rev: 2 })], reads(0, 70));
    const head = outcome([push({ t: at(5) })], reads(0, 70));
    const result = score(sequence, base, head)["lost-suspensions"];
    expect(result).toMatchObject({ lost: 1, "lost.unexplained": 1 });
    expect(result).not.toHaveProperty("lost.sameKey");
  });

  /** Main's all-clear for N1 at minute 11 on L1; a second severe notice runs 12 to 20. */
  const lostAllClear: [string, Partial<Outcome>, string][] = [
    [
      "backoff",
      { sends: [push({ t: at(11), phase: "recovery", rev: -1, status: 503 })] },
      "backoff",
    ],
    [
      "sameKey",
      { sends: [push({ t: at(11), phase: "recovery", rev: -1, target: "route:R10" })] },
      "sameKey",
    ],
    ["unexplained", {}, "unexplained"],
  ];
  it.each(lostAllClear)("files an all-clear lost to %s under that cause", (_name, head, cause) => {
    const held = new SequenceBuilder("t:1:3", "t", 1, 3);
    held.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    held.notice({ agency: "alpha", from: 5, to: 10, lines: ["L1"] });
    const sequence = held.ticks(40).build();
    const clear = push({ t: at(11), phase: "recovery", rev: -1 });
    const result = score(sequence, outcome([clear], reads(0, 40)), {
      ...outcome([], reads(0, 40)),
      ...head,
    })["all-clears"]!;
    expect(result).toMatchObject({ lost: 1, [`lost.${cause}`]: 1 });
  });

  it("files an all-clear head waited out behind another severe notice as a hold", () => {
    const held = new SequenceBuilder("t:1:4", "t", 1, 4);
    held.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    held.notice({ agency: "alpha", from: 5, to: 10, lines: ["L1"] });
    held.notice({ agency: "alpha", from: 12, to: 20, lines: ["L1"] });
    const sequence = held.ticks(40).build();
    const clear = push({ t: at(11), phase: "recovery", rev: -1 });
    const result = score(sequence, outcome([clear], reads(0, 40)), outcome([], reads(0, 40)));
    expect(result["all-clears"]).toMatchObject({ lost: 1, "lost.hold": 1 });
  });

  it("flag an all-clear sent while a severe notice still reaches its line", () => {
    const early = push({ t: at(8), phase: "recovery", rev: -1 });
    const result = score(seq, outcome([], full), outcome([early], full));
    expect(result["false-all-clears"]).toMatchObject({ base: 0, head: 1, headOnly: 1 });
  });

  it.each([
    ["a line", { lines: ["L1"] }],
    ["the whole network", {}],
  ])("flag a line all-clear sent while a severe notice on %s is current", (_name, target) => {
    const b = new SequenceBuilder("t:1:5", "t", 1, 5);
    b.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    b.notice({ agency: "alpha", from: 20, to: 30, ...target });
    const sequence = b.ticks(40).build();
    const early = push({ t: at(25), phase: "recovery", rev: -1 });
    const result = score(sequence, outcome([], reads(0, 40)), outcome([early], reads(0, 40)));
    expect(result["false-all-clears"]).toMatchObject({ head: 1, headOnly: 1 });
  });

  it("count a row left open on head only as stranded", () => {
    const head = {
      ...outcome([], full),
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
    expect(score(seq, outcome([], full), head)["stranded-rows"]).toMatchObject({
      head: 1,
      headOnly: 1,
    });
  });
});

describe("replay push classification", () => {
  const seq = scenario();
  const late = { title: "🚨 Line L1: Transit Alert", body: "Transit service alert" };
  const data = { agencyId: "alpha", alertId: "N1", lineId: "L1", url: "/?line=L1" };

  it.each([
    [
      "a resumed push",
      { title: "✅ Service Resumed: Line L1", body: "Line L1 is running" },
      "recovery",
    ],
    [
      "a service update",
      { title: "⚠️ Service Update: Line L1", body: "Delays may remain" },
      "recovery",
    ],
    ["a late push naming only its target", late, "active"],
    [
      "a push carrying the notice text",
      { title: "🚨 Line L1: N1 delays", body: "N1 rev1" },
      "active",
    ],
  ])("files %s as %s", (_name, text, phase) => {
    expect(describePush({ ...text, data }, seq, at(8)).phase).toBe(phase);
  });

  it("reads a late push's wording from what the feed listed under its ID", () => {
    expect(describePush({ ...late, data }, seq, at(8))).toMatchObject({ notice: 1, rev: 1 });
  });
});

describe("replay unfollowed targets", () => {
  it("does not judge an all-clear for a line the rider no longer follows", () => {
    const b = new SequenceBuilder("t:1:8", "t", 1, 8);
    b.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    b.notice({ agency: "alpha", from: 20, to: 30, lines: ["L1"] });
    b.riderChange(14, "a", { lines: [] });
    const sequence = b.ticks(40).build();
    const clear = push({ t: at(25), phase: "recovery", rev: -1 });
    const result = score(sequence, outcome([], reads(0, 40)), outcome([clear], reads(0, 40)));
    expect(result["false-all-clears"]).toMatchObject({ head: 0, headOnly: 0, unfollowed: 1 });
  });
});

describe("replay drain", () => {
  it("ticks inside a rider's commute window on the days after the notices end", () => {
    const b = new SequenceBuilder("t:1:6", "t", 1, 6);
    b.agency("alpha").rider("a", {
      lines: [{ agencyId: "alpha", lineId: "L1" }],
      schedules: [{ days: [1, 2, 3, 4, 5], start: "07:13", end: "07:41" }],
    });
    const sequence = b.ticks(30).build();
    const midnight = Date.UTC(2026, 9, 5);
    const inWindow = sequence.events.filter((event) => {
      const minute = ((event.t - midnight) / MINUTE) % 1440;
      return event.t > midnight + DAY && minute >= 7 * 60 + 13 && minute <= 7 * 60 + 41;
    });
    expect(inWindow.length).toBeGreaterThan(3);
  });
});

describe("replay network notices", () => {
  it("appear in the network and mixed profiles", () => {
    for (const name of ["network", "mixed"])
      expect(
        Array.from({ length: 60 }, (_, i) => generate(name, 1, i)).some((seq) =>
          seq.listings.some((listing) => listing.scope === "network"),
        ),
      ).toBe(true);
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
