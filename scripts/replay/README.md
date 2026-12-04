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

`--head WORKTREE` replays this checkout's files as they are, committed or not. With
`--head HEAD` the harness warns when `src/` has uncommitted changes, because it replays
only what is committed.

Options: `--base`, `--head` (any ref, or `WORKTREE`), `--profile a,b|all`, `--sequences N` (per profile),
`--seed S`, `--workers N` (default CPU count minus 2), `--json file`,
`--counterexamples dir`, `--max-traces N` (at most 20 per metric), `--scenarios file`,
`--trace file`, `--no-cache`.

## How it works

- **Two trees, one process.** Each ref is exported with `git archive` into a temporary
  directory outside the repository, bundled into a single file with `Bun.build`, and the
  directory is deleted. The bundle is cached by commit under the system temp directory
  (`schematic-replay/bundles`). It shares this checkout's `node_modules` when the lockfiles
  match and runs `bun install --frozen-lockfile` for that ref otherwise, which needs the
  network unless Bun's package cache already holds it.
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
  `schematic-replay/cache` (gzip, a few KB per sequence), each profile as soon as it
  finishes, so a crash keeps the profiles already done. Bundles and cache together are
  trimmed to 150 MB, least recently used first. A cached count of at least N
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
| `empty-source` | a standing-alert feed that reads empty for stretches beside a source read in full                      |
| `budget`       | 8-49 queries per Workers run, and the production 50; some crowded sequences                            |
| `language`     | riders switch language mid-sequence                                                                    |
| `multi-agency` | two or three agencies sharing a run's budget                                                           |
| `overlap`      | slow feeds and hung sends so runs outlast the minute; both crons at quarter hours; one or two isolates |
| `self-hosted`  | one process: no lease, no budget                                                                       |
| `retarget`     | notices re-sent under another route or line, with or without a new ID                                  |
| `stations`     | station favourites and station notices, including routes mapped to lines                               |
| `title-dated`  | copies of a notice with a date in each title                                                           |
| `network`      | network-wide notices, which reach every line, route and station                                        |
| `mixed`        | every trait at a moderate rate                                                                         |

`--profile all` runs all of them, one table row each.

## Metrics

Per profile, as tables and JSON (`--json`):

- **False all-clears.** An all-clear sent while a record in the read it came from (for an
  `empty-source` read, any record published at that time) is severe, active and reaches
  the cleared target: by line or route, by a station placed on it (through boarding routes
  and the manifest's route-to-line map), or because the notice is network-wide, which
  reaches every target. A line or route notice also reaches a target-less all-clear of a
  rider following a station it serves. An all-clear for a line or route the rider follows
  neither directly nor through such a station is not judged, because the hold speaks only
  for what they follow; it is counted under its own heading. Reported for main, head, and
  head only.
- **Suspensions lost on head.** Main delivered a wording of a notice to a rider during a
  severe stretch and head never did. Each is filed under the first cause that fits. A
  cause counts only if it is head's own, for that rider and agency, and falls in the span
  in which head could have pushed: from five minutes before main's push to head's next
  read of the agency (plus five minutes for the run). A skipped tick, budget cut or
  refusal later in a long stretch never excuses it:
  `wording` (head pushed a newer wording in the stretch), `backoff` (a refused send to the
  rider in the hour before that span), `rateLimit` (a 429), `budget` (a run polling the
  agency spent its query budget), `skipped` (a tick polling the agency lost the lease),
  `left` (head read the agency not once in the stretch), `sameKey` (another notice already
  held the incident key) and `unexplained`. **`unexplained` is the figure that matters.**
  A recurrence of the notice is never excused by an earlier push.
- **All-clears lost or late** (more than 5 minutes), with the same causes plus `hold`
  (a severe notice reached the target while head waited); for a late one the span runs to
  head's all-clear. Main's own false all-clears are not counted as lost.
- **Extra pushes and all-clears** on head.
- **Stranded rows.** Rows still `active_sent` or `push_owed` after the drain. The drain
  ticks inside each rider's commute window on the days after the last notice, so a held
  all-clear gets its chance, then past eight days. Only a row that survives both is
  stranded.
- **Load.** Rows written per simulated day (extrapolated from the live phase), queries per
  run (the invocation budget's count on Workers), and the longest run in simulated time.

A row of `differences` per profile is the sum of what head changes. Main against main
must print zero everywhere.

## Counterexamples

`--counterexamples dir` shrinks up to `--max-traces` sequences per metric (those with a
non-zero head-only false all-clear, unexplained loss, or head-only stranded row) by
dropping riders, notices, faults and ticks while the metric still shows it. Each file is
JSON with the minimal `sequence`; replay one with `--trace file`, or paste the sequence
into a test as data.

## Adding a metric

```ts
// scripts/replay/metrics.ts
defineMetric({
  id: "double-pushes",
  title: "Riders pushed twice for one notice",
  columns: [["head", "head"]],
  focus: ["head"], // non-zero makes the sequence a counterexample
  delta: (t) => t.head ?? 0,
  measure: ({ head }) => {
    const seen = new Set<string>();
    let doubled = 0;
    for (const s of head.active) {
      const key = `${s.rider}|${s.notice}|${s.rev}`;
      if (seen.has(key)) doubled++;
      seen.add(key);
    }
    return { head: doubled };
  },
});
```

`measure` gets `seq` (the script), and `base` and `head` (`SideFacts`: accepted pushes,
refusals, reads, budget cuts, skipped runs). Keys are summed across sequences, or maxed
when they contain `max.`; `derive` adds ratios.

## Adding a scenario

A new random profile is trait overrides on the shared generator (`Traits` in
`generate.ts`):

```ts
defineProfile("flappy-feed", { description: "...", traits: { churn: 0.9, refuse: 0.05 } });
```

A targeted adversarial scenario is written by hand with the builder, in any file, and
loaded with `--scenarios` (`scratch` skips the random content; minutes count from 06:50 UTC
on a Monday):

```ts
import { defineProfile } from "./scripts/replay/generate";

defineProfile("eased-then-retargeted", {
  description: "A suspension eases, then is re-sent under another line while a send is refused.",
  scratch: true,
  build: (b) => {
    b.agency("alpha").rider("a", { lines: [{ agencyId: "alpha", lineId: "L1" }] });
    b.notice({
      agency: "alpha",
      from: 5,
      to: 30,
      lines: ["L1"],
      easeAt: 15,
      retarget: { at: 20, lines: ["L2"], newId: true },
    });
    b.netFault("a", 4, 8, "503");
    b.ticks(40); // a tick a minute, then the drain
  },
});
```

```sh
bun run replay -- --scenarios my-case.ts --profile eased-then-retargeted --sequences 1
```

Builder calls: `host`, `agency`, `rider`, `notice` (ease, revise, churn, retarget, copies,
title dates, merged IDs; no target makes it network-wide), `netFault` (`503`, `429`,
`429-after`, `hang`, `410`), `readFault` (`partial`, `coverage-partial`, `empty-source`),
`slowFeed`, `riderChange`, `tick`, `ticks`. Runs that load `--scenarios` files never use
the cache.

## Limits

- The interpretation layer (feed decoding, severity rules per manifest) is outside the
  seam, except that each side's Core flags an `empty-source` read. Use the snapshot-level scripts here for evaluator and scheduler changes, and the
  existing agency tests for interpretation.
- Trip-only and equipment notices are not modelled; network, line, route and station
  notices are.
- Push content is read at the transport: a title starting with a check or warning mark is a
  recovery, any other is an alert (including a late push that only names its target), and
  each push is attributed to the harness notice named in it or its alert ID.
- `backoff` and `rateLimit` look at any refusal to the rider, whatever the agency, because
  retry state belongs to the rider. `budget` and `skipped` match on a run that polls the
  agency's cadence, not on the exact run.
- Judging a false all-clear uses the latest read of that agency and language at or before
  the send, so with overlapping runs it can pair a send with a neighbouring read.
- Bun may crash when many worker threads load the same large module concurrently. The
  harness starts workers one at a time; if a run still ends in a Bun crash, run it again.
