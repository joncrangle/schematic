# Running an agency wave

One orchestrator session coordinates; delegated sessions implement. The
orchestrator writes briefs, reviews results, seeds production, and keeps the
ledger. It doesn't implement.

## Models and lanes

- **Haiku:** an agency with standard GTFS and GTFS-RT and no new parser, or a
  bug with a known cause.
- **Sonnet:** everything else, including new parsers or adapters, auth, station
  mapping, notifications, and bugs with an unknown cause.
- Run two lanes at once only when both are Haiku, unless the owner says
  otherwise.

## Per agency

1. The implementer follows [add an agency](../add-an-agency.md) in its own
   worktree and opens a PR.
2. A fresh Sonnet session reviews the PR. Fix what it finds, then squash-merge
   with `--subject`.
3. Deploy from fresh `main`.
4. The orchestrator seeds production, then checks production
   [snapshot and departures](../add-an-agency.md#8-verify-in-production).
5. Add a line to the seed ledger.

## Production seeds

- Run them only from the orchestrator, never from a worker:
  `bun scripts/seed.ts --agency=<id> --db=remote`.
- First check `npx wrangler d1 info transit-status-db`. Seed only if
  `rows_written_24h` plus about three times the agency's row count stays under
  80,000.
- Revert format-only changes the seed makes to generated files.

## Brief essentials

Keep briefs short: the issue number, the model, and anything the issue doesn't
say. Every brief carries these rules:

- Never print, commit, or log keys or tokens; presence-check them only.
- Fetch with GET, except the read-only POST in the
  [admission criteria](../add-an-agency.md#admission-criteria). Never sign in,
  contact an operator, or get past a bot challenge. Don't save operator pages or
  screenshots.
- Keep scratch files outside the repo. Check `git status` before each commit.
- Push only to `git@github.com:joncrangle/schematic.git`. Plain `git push
origin` also pushes to the Forgejo mirror.
- Stop dev servers by PID, never `pkill -f`. Name every `git stash`.

## Owner rules

- Over-alerting is acceptable. A false all-clear, under-reporting, or a lost
  push is a blocking bug.
- Schedules without live data don't meet admission.
- Don't start work the session can't finish.
