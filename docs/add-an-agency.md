# Adding a transit agency

An agency is one directory, `src/agencies/<scope>/<region>/<id>/`, holding
`manifest.json` and `schematic.json`, plus one entry in
`src/agencies/agencyCatalog.ts`. No TypeScript goes in the module. If an agency
needs new runtime behaviour, build it as a generic Core option or adapter in the
same change, proven against that agency's live source.

Reference pages, opened as each step needs them:
[core contract](agency-reference/core-contract.md),
[manifest](agency-reference/manifest.md),
[topology and seeding](agency-reference/topology.md),
[realtime feeds](agency-reference/realtime-feeds.md),
[alert sources](agency-reference/alert-sources.md),
[schematic](agency-reference/schematic.md),
[interchanges](agency-reference/interchanges.md).

## Admission criteria

Apply these without asking. Go back to the owner only when a candidate fails a
hard requirement.

**Hard requirements.** Defer with dated evidence when either fails.

- Live departure predictions arrive from a source Schematic can reach. Vehicle
  positions are optional. A working static feed alone is never enough.
- The operator does not explicitly refuse reuse.

**Accuracy.** Imperfect predictions don't block an agency. Compare a sample with
when buses reached the stop, and with the timetable:

- Generally at least as useful as the timetable: add it, and note known weak
  spots in the PR.
- Some times badly wrong, such as one route or estimates far ahead: add it, but
  don't mark those times live. Still show the bus; never hide it.
- Hold it only when nothing is really live (no vehicles, or estimates that
  repeat the timetable or the clock), or when it can't be shown without
  misleading riders. Record the figures on its issue.

**Not blockers.**

- An unconfirmed licence: attribute best-effort.
- Website or app terms that don't name the data feeds. We process the data and
  display it in another form, so limits on copying, mirroring or commercially
  using a site don't reach a feed the operator publishes separately. Use the
  feed and leave the site's own text, logos and maps alone. A refusal counts
  when it names the data or feed itself. Ask the owner about any agreement that
  must be accepted or that puts a duty on them, such as an indemnity.
- A public key: a key the operator publishes or its rider page sends in the
  clear. Agents may read it from that page and use it. Keep it only in a
  deployment secret and in the gitignored local `.env` and `.dev.vars`, named
  in the manifest's feed auth. Never put it in the repo, a commit, a PR, an
  issue or comment, or command output; check only that it is present. Getting a
  key by signing in, registering or solving a challenge is not a public key.
- HTTP-only official endpoints, fetched server-side. Never disable TLS checks.
- Read-only POST that the public rider page sends for anonymous visitors, such
  as stop estimates. Hold any page-issued cookie or token in memory only. Never
  sign in, change anything, or get past a CAPTCHA, WAF, or bot challenge; if one
  appears, defer.
- An operator's officially published static download behind bot detection: fetch
  it with the
  [browser page-load profile](agency-reference/topology.md#static-topology-options).
  Still never sign in or solve a CAPTCHA or interactive challenge.
- A missing generic Core adapter: build it in the agency's PR.

**Scope.** Match what a rider sees in the operator's own tools: system map,
real-time app, advisories page. Show departures for every route those tools
predict, including on-demand routes. Keep alert scope as published.

**Launch shape.** `experimental` status, a small schematic of the primary
network, bounds that don't take hubs from existing agencies, and every
interchange with an already registered agency.

**Alerts never show a false all-clear.** If the operator publishes advisories,
decode them, including from a web page. If a channel can't be read completely,
mark the source `coverage: "partial"` so it never reports all-clear. With no
advisory channel at all, omit `alerts`.

## Steps

1. **Re-verify sources live.** Fetch static GTFS, trip updates, vehicles and
   every alert channel. Check that predictions are in the future, that realtime
   trip and stop IDs match the static feed, and that alerts have current
   `active_period`s. Read the advisories page too.
2. **Write the manifest.** Start from the [manifest reference](agency-reference/manifest.md).
   Declare feed quirks (`stopSequenceZero`, `skippedOriginIsPlaceholder`,
   `scheduleOnlyPredictions`, `stopIdRewrite`, `accept`) only after a live capture
   shows the problem.
3. **Seed locally.** `bun scripts/seed.ts --agency=<id> --db=sqlite`. There is
   no `--db=local`. Check `routes.txt` before choosing `routeIdField`.
4. **Wire alerts.** Decode a live capture through the parser, then check the
   rendered status: a complete read is `live`, a failed or partial read is
   `stale`, no channel is `unavailable`. Set `defaultEffect` and route-id
   aliases deliberately.
5. **Draw the schematic** from the operator's map, 5 to 8 lines. Follow the
   [schematic rules](agency-reference/schematic.md) and look at it in a browser
   at desktop and mobile sizes.
6. **Interchanges.** In a worktree, copy the main checkout's `data/transit.db`
   first, then run `bun run seed:interchanges` until a second run changes
   nothing.

### 7. Register and check

Add the JSON imports and one entry to `src/agencies/agencyCatalog.ts`. A missing
entry fails silently; only `agency:check` catches it. A new region also needs
its name in `src/i18n/en.ts`, `src/i18n/fr.ts`, and `src/i18n/jurisdictions.ts`.

```sh
bun run agency:check -- <id>
bun run attribution:generate
bun run typecheck && bun run lint && bun format && bun run test
bun run deploy:check
```

`deploy:check` enforces the Workers Free budget of 50 subrequests per refresh.

### 8. Verify in production

After deploy and the remote seed, GET
`/api/snapshot/<id>` and `/api/departures/<id>/<busy station>` on
`https://schematic.joncrangle.com`. The agency is done only when live arrivals
show there.

## Lessons from past waves

- **Local checks miss production failures.** Agencies that passed everything
  locally were stale in production because of a 406 from a strict `Accept`
  header, the 50-subrequest limit, and an origin refusing Cloudflare egress
  (HTTP 521). Step 8 exists for this.
- **The alert-feed daemon relays alerts only.** A live feed that refuses
  Cloudflare works on the self-hosted runtime; record the Workers limitation
  in the agency's issue. Never cache-bust URLs to dodge a refusal.
- **Mirror feeds drift.** A third-party static mirror may not share trip IDs
  with the operator's realtime feed. Prefer the operator's own GTFS.
- **Non-empty is not live.** Alert feeds can hold only expired entities, and
  some operators leave a GTFS-RT alerts feed empty while their news page lists
  current alerts. Compare against the rider page.
- **Prefer existing options to new code.** Most quirks already have a manifest
  setting; search the reference pages before adding Core code.
- **Interchange files need the full local database.** `seed:interchanges` in a
  fresh worktree silently skips partners it can't see.

## Out of scope

Agency-local interchange declarations (they live in regional files) and agency
picker UX. If a step needs Core code for one agency only, stop and file an
issue.
