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

  it("flag an all-clear sent while a severe notice still reaches its line", () => {
    const early = push({ t: at(8), phase: "recovery", rev: -1 });
    const result = score(seq, outcome([], full), outcome([early], full));
    expect(result["false-all-clears"]).toMatchObject({ base: 0, head: 1, headOnly: 1 });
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
