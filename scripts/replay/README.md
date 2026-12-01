# Notification replay harness

Replays the same random notification sequences through two commits, each with its own
real `ProductionScheduler`, evaluator, repository and schema, and compares what riders
would have been pushed. Use it to review any change to the alert evaluator, the
scheduler or the subscription repository, instead of building a one-off harness.

It is a developer tool. It is not part of CI or the unit suite.

```sh
bun run replay -- --base main --head HEAD                        # every profile, 100 sequences each
bun run replay -- --base <ref> --head <ref> --profile refused,overlap --sequences 500 --seed 7
bun run replay -- --base main --head HEAD --json out.json --counterexamples ./traces
bun run replay -- --list                                          # profiles
```

Options: `--base`, `--head` (any ref), `--profile a,b|all`, `--sequences N` (per profile),
`--seed S`, `--workers N` (default CPU count minus 2), `--json file`,
`--counterexamples dir`, `--max-traces N` (at most 20 per metric), `--scenarios file`,
`--trace file`, `--no-cache`.

## How it works

- **Two trees, one process.** Each ref is exported with `git archive` into a temporary
  directory outside the repository, bundled into a single file with `Bun.build`, and the
  directory is deleted. The bundle is cached by commit under the system temp directory
  (`schematic-replay/bundles`). It shares this checkout's `node_modules` when the lockfiles
  match and runs `bun install --frozen-lockfile` for that ref otherwise.
- **Real code, in-memory storage.** The bundle's scheduler runs over `bun:sqlite` in memory,
  using that ref's own schema bootstrap and migrations. Only these seams are replaced: the
  agency catalog is empty (fictional agencies are registered per sequence), the logger is
  silent, and WebCrypto is stubbed so sends are synchronous. `bundlePlugin.ts` lists every
  edit; two small hooks let the harness reset the elected storage binding and count
  queries on the invocation budget.
- **Virtual time.** `Date`, `setTimeout`, `performance.now` and `fetch` run on a simulated
  clock (`runtime.ts`), so lease waits, 10 s push timeouts and slow feeds cost no
  wall-clock time. Runs overlap exactly as scripted.
- **Feeds in memory.** Each fictional agency's snapshot port returns the alerts a scripted
  timeline lists at the moment of the read. The interpretation layer is not exercised; the
  seam under test is the evaluator and scheduler.
- **Isolates.** Each worker thread loads each side's bundle twice with a different query
  string, which gives two separate module graphs. A sequence that sets `separateIsolates`
  runs the slow cron in the second one.
- **Deterministic.** A sequence is a pure function of `(profile, seed, index)`. All faults
  (refused sends, partial reads, slow feeds) are explicit windows in the sequence, so both
  sides face identical conditions. Workers take sequences in chunks; results do not depend
  on which worker ran which.
- **Cache.** Base outcomes are cached by `(base sha, profile, seed, N, harness digest)` in
  `schematic-replay/cache` (gzip, a few KB per sequence). A cached count of at least N
  serves a smaller N. Changing any file in this directory changes the digest, so stale
  results are never reused. `--no-cache` skips reads and writes.
- **Output.** Metrics are summed as sequences finish; no per-event logs are kept. The only
  disk use is the cache and bundles; the run's scratch directory is removed on exit.

## Profiles

| Profile        | What it adds to the clean default                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| `clean`        | nothing fails                                                                                          |
| `refused`      | 503 for 3% of rider-minutes                                                                            |
| `rate-limited` | 429, half with `Retry-After`                                                                           |
| `unanswered`   | a quarter of endpoints never answer (10 s timeouts)                                                    |
| `partial`      | partial and coverage-partial reads                                                                     |
| `budget`       | 8-49 queries per Workers run, and the production 50; some crowded sequences                            |
| `language`     | riders switch language mid-sequence                                                                    |
| `multi-agency` | two or three agencies sharing a run's budget                                                           |
| `overlap`      | slow feeds and hung sends so runs outlast the minute; both crons at quarter hours; one or two isolates |
| `self-hosted`  | one process: no lease, no budget                                                                       |
| `retarget`     | notices re-sent under another route or line, with or without a new ID                                  |
| `stations`     | station favourites and station notices, including routes mapped to lines                               |
| `title-dated`  | copies of a notice with a date in each title                                                           |
| `mixed`        | every trait at a moderate rate                                                                         |

`--profile all` runs all of them, one table row each.

## Metrics

Per profile, as tables and JSON (`--json`):

- **False all-clears.** An all-clear sent while a record in the read it came from is
  severe, active and reaches the cleared target, by line, route, or a station placed on it
  (through boarding routes and the manifest's route-to-line map). Reported for main, head,
  and head only.
- **Suspensions lost on head.** Main delivered a suspension to a rider for a severe
  stretch of a notice and head never did, split by the first cause that fits, in this
  order: `wording` (head sent the rider newer or identical wording), `backoff` (a refused
  send to that rider shortly before or during it), `rateLimit` (a 429), `budget` (a run
  spent its query budget during it), `skipped` (a tick lost the lease), `left` (head read
  nothing during the stretch), `sameKey` (head already pushed that incident key), and
  `unexplained`. **`unexplained` is the figure that matters.**
- **All-clears lost or late** (more than 5 minutes), with the same causes plus `hold`
  (a severe notice reached the target while head waited). Main's own false all-clears are
  not counted as lost.
- **Extra pushes and all-clears** on head.
- **Stranded rows.** Rows still `active_sent` or `push_owed` after the drain. Every
  sequence ends with ticks more than eight days after its last notice left, so any open
  row is stranded.
- **Load.** Rows written per simulated day, queries per run (the invocation budget's
  count on Workers), and the longest run in simulated time.

A row of `differences` per profile is the sum of what head changes. Main against main
must print zero everywhere.

## Counterexamples

`--counterexamples dir` shrinks up to `--max-traces` sequences per metric (those with a
non-zero head-only false all-clear, unexplained loss, or head-only stranded row) by
dropping riders, notices, faults and ticks while the metric still shows it. Each file is
JSON with the minimal `sequence`; replay one with `--trace file`, or paste the sequence
into a test as data.

## Adding a metric (about 15 lines)

```ts
// scripts/replay/metrics.ts
defineMetric({
  id: "double-pushes",
  title: "Riders pushed twice for one notice",
  columns: [["head", "head"]],
  focus: ["head"], // a non-zero value makes the sequence a counterexample
  delta: (t) => t.head ?? 0,
  measure: ({ head }) => {
    const seen = new Set<string>();
    let doubled = 0;
    for (const send of head.active) {
      const key = `${send.rider}|${send.notice}|${send.rev}`;
      if (seen.has(key)) doubled++;
      seen.add(key);
    }
    return { head: doubled };
  },
});
```

`measure` gets `seq` (the scripted world), `base` and `head` (`SideFacts`: accepted pushes,
refusals, reads, budget cuts, skipped runs) and returns numbers; keys are summed across
sequences (keys containing `max.` take the maximum). `derive` adds ratios from the sums.

## Adding a scenario

A profile is trait overrides on the shared generator (`generate.ts`, `Traits`). A new random
profile is one call:

```ts
// scripts/replay/profiles.ts
defineProfile("flappy-feed", {
  description: "Notices that churn IDs every few minutes while pushes are refused.",
  traits: { churn: 0.9, refuse: 0.05, copies: 0.4 },
});
```

### A targeted adversarial scenario

For one specific case, write the world by hand with the builder. Put it in any file and load
it with `--scenarios`; `scratch: true` skips the random content. Times are minutes after the
start (06:50 UTC on a Monday):

```ts
// my-case.ts
import { defineProfile } from "./scripts/replay/generate";

defineProfile("suspension-then-delay-then-retarget", {
  description:
    "A line suspension eases, then is re-sent under another line while a send is refused.",
  scratch: true,
  build: (b) => {
    b.agency("alpha", "fast");
    b.rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    b.rider("b", { stations: [{ agencyId: "alpha", stationName: "Alpha" }] });
    b.notice({
      agency: "alpha",
      from: 5,
      to: 30,
      lines: ["L1"],
      easeAt: 15,
      retarget: { at: 20, lines: ["L2"], newId: true },
    });
    b.netFault("a", 4, 8, "503");
    b.readFault("alpha", 12, 14, "partial");
    b.ticks(40); // one tick a minute, then the drain
  },
});
```

```sh
bun run replay -- --scenarios my-case.ts --profile suspension-then-delay-then-retarget \
  --base main --head HEAD --sequences 1
```

Builder calls: `host`, `agency`, `rider`, `notice` (ease, revise, churn, retarget, copies,
title dates, merged IDs), `netFault` (`503`, `429`, `429-after`, `hang`, `410`), `readFault`
(`partial`, `coverage-partial`), `slowFeed`, `riderChange`, `tick`, `ticks`. A sequence needs
`ticks(...)`. Runs that load `--scenarios` files never use the cache.

## Limits

- The interpretation layer (feed decoding, severity rules per manifest) is outside the
  seam. Use the snapshot-level scripts here for evaluator and scheduler changes, and the
  existing agency tests for interpretation.
- Push content is read at the transport: active versus all-clear is inferred from the text
  and target, and each push is attributed to the harness notice named in it.
- Judging a false all-clear uses the latest read of that agency and language at or before
  the send, so with overlapping runs it can pair a send with a neighbouring read.
- Bun may crash when many worker threads load the same large module concurrently. The
  harness starts workers one at a time; if a run still ends in a Bun crash, run it again.
